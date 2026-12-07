import { CommunityHighlight, FeedItem, FeedItemSchema, TOPIC_SPACE_MAP, TopicTag } from '../domain/types';
import { REAL_KNOWLEDGE_VAULT, EVERGREEN_INTERNET_CLASSICS } from './realKnowledgeVault';
import { VERIFIED_FEED_SOURCES } from '../ingestion/sources';
import { fetchAllFeeds } from '../ingestion/feedFetcher';
import { normalizeFeedEntry } from '../ingestion/normalizer';
import { appStorage } from './storage';
import { defaultSourceRepository } from './sourceRepository';
import { enrichItemWithInstantResearch } from '../synthesis/backgroundResearchPipeline';
import { defaultSnapshotLoader } from '../feed/SnapshotLoader';
import { parseSnapshotPayload } from '../feed/snapshotPayload';
import { getSourceKind } from '../ingestion/sourceHealth';
import {
  classifyTopicDeterministically,
  isIncomprehensibleWetLabPaper,
  isSupportedFeedLanguage
} from '../enrichment/batchEnricher';

let staticPipelineItems: FeedItem[] = [];
if (typeof process !== 'undefined' && process.versions?.node) {
  try {
    const fsMod = eval('require')('fs');
    const pathMod = eval('require')('path');
    const pipelinePath = pathMod.resolve(__dirname, 'pipeline-output.json');
    if (fsMod.existsSync(pipelinePath)) {
      const loaded = JSON.parse(fsMod.readFileSync(pipelinePath, 'utf8'));
      if (Array.isArray(loaded)) {
        staticPipelineItems = loaded as FeedItem[];
      } else {
        staticPipelineItems = REAL_KNOWLEDGE_VAULT;
      }
    } else {
      staticPipelineItems = REAL_KNOWLEDGE_VAULT;
    }
  } catch {
    staticPipelineItems = REAL_KNOWLEDGE_VAULT;
  }
} else {
  staticPipelineItems = REAL_KNOWLEDGE_VAULT;
}

export type NewsHubFilterCategory = 'all' | 'oerr' | 'tech' | 'science' | 'didactic' | 'culture';

export type { SnapshotPayload as PublicFeedSnapshot } from '../feed/snapshotPayload';
const PUBLIC_SNAPSHOT_CACHE_KEY = '@atem:public_feed_snapshot:v1';

export type NewsProviderId = 'tagesschau' | 'hackernews' | 'wikinews' | 'snapshot' | 'rss';

export interface NewsStatusInfo {
  lastFetchTimeFormatted: string;
  fetchStatus: 'live' | 'snapshot' | 'cached' | 'offline';
  totalItems: number;
  snapshotAgeLabel: string;
  reachableSourcesCount: number;
  totalSourcesCount: number;
  statusLabel: string;
}

export interface LiveNewsUpdateEvent {
  items: FeedItem[];
  providerId: NewsProviderId;
  newItemsCount: number;
  statusInfo: NewsStatusInfo;
}

export type LiveNewsSubscriber = (event: LiveNewsUpdateEvent) => void;

export function mapTagesschauRessortToTopic(ressort: string, title = '', content = ''): TopicTag {
  const r = (ressort || '').toLowerCase();
  if (r.includes('wirtschaft') || r.includes('finanzen') || r.includes('unternehmen') || r.includes('boerse')) {
    return 'opportunities_growth';
  }
  if (r.includes('wissen') || r.includes('forschung') || r.includes('technologie') || r.includes('digital')) {
    return 'science_society';
  }
  if (r.includes('kultur') || r.includes('kunst') || r.includes('literatur') || r.includes('film')) {
    return 'art_aesthetics';
  }
  if (r.includes('sport') || r.includes('gesundheit') || r.includes('medizin')) {
    return 'health_biohacking';
  }
  if (r.includes('inland') || r.includes('politik') || r.includes('ausland') || r.includes('investigativ')) {
    return 'philosophy_ethics';
  }
  return classifyTopicDeterministically(title, content, 'science_society');
}

const FRONTIER_AI_BREAKTHROUGH_REGEX =
  /\b(?:claude|gpt|openai|anthropic|deepmind|gemini|deepseek|qwen|llama|mistral|sonnet|opus|haiku|grok|system\s+card|model\s+card|open[-\s]?weights?|reasoning\s+models?|world\s+models?|arc-agi|swe-bench|frontier\s+ai|ai\s+agents?)\b/i;

const HN_CORPORATE_DRAMA_OR_NOISE_REGEX =
  /\b(?:car\s+subscriptions?|post-purchase\s+fees?|storms?\s+(?:meta|facebook|x|twitter|tiktok|google)['’]?s\s+offices?|storms?\s+[\w.'’-]+\s+offices?|restoring\s+.+\s+as\s+ceo|investors?\s+push\s+for\s+restoring|board\s+revolt)\b/i;

/** Strips HTML tags, decodes common HTML entities, and collapses whitespace. */
export function stripHtmlAndDecodeEntities(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<(?:p|br|div|li|blockquote)\b[^>]*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|blockquote)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;|&#x200B;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&lsquo;|&rsquo;/gi, '’')
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&hellip;/gi, '…')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Trims a comment excerpt cleanly to `maxChars` at a sentence boundary when possible. */
export function trimCommentExcerptAtSentenceBoundary(text: string, maxChars = 280): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  let lastSentenceEnd = -1;
  for (let i = slice.length - 1; i >= 80; i--) {
    const ch = slice[i];
    if ((ch === '.' || ch === '!' || ch === '?') && (i === slice.length - 1 || /\s/.test(slice[i + 1]))) {
      lastSentenceEnd = i;
      break;
    }
  }
  if (lastSentenceEnd >= 80) {
    return slice.slice(0, lastSentenceEnd + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace >= 100 ? lastSpace : maxChars - 1;
  return `${slice.slice(0, cutoff).trim()}…`;
}

/** Returns true if a cleaned reply is empty, deleted/flagged, < 80 chars, or link-only. */
export function isLinkOnlyOrShortReply(cleanText: string): boolean {
  if (!cleanText || cleanText.length < 80) return true;
  if (/^\[?(?:deleted|dead|flagged|removed)\]?$/i.test(cleanText)) return true;
  const proseWithoutUrls = cleanText
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (proseWithoutUrls.length < 40) return true;
  const words = proseWithoutUrls.split(/\s+/).filter(Boolean);
  if (words.length < 5) return true;
  return false;
}

/**
 * Matches genuine Frontier AI model releases, benchmarks, open weights, system cards,
 * and major AI labs so concise versioned titles (e.g. "Claude 4.5 Sonnet", "DeepSeek-V3.2 Released")
 * pass editorial quality checks without opening the gate to bare CLI stubs or CEO drama.
 */
export function isFrontierAiBreakthroughTitle(title: string, domain = ''): boolean {
  const cleanTitle = (title || '').replace(/\s+/g, ' ').trim();
  if (cleanTitle.length < 12) return false;
  const words = cleanTitle.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;

  if (/^(?:show|ask|tell)\s+hn:\s*v?\d/i.test(cleanTitle)) return false;
  if (/\b(?:release\s+notes?|changelog|hotfix|patch\s+notes?)\b/i.test(cleanTitle) && cleanTitle.length < 70) {
    return false;
  }
  if (/\b(?:terminal borders?|dotfiles|tmux\b|neovim plugin|crate\s+v?\d|segfault|llama\.cpp\s+v?\d)\b/i.test(cleanTitle)) {
    return false;
  }
  if (HN_CORPORATE_DRAMA_OR_NOISE_REGEX.test(cleanTitle) || /\b(?:ceo|lawsuit|sues|sued|fired|resigns?)\b/i.test(cleanTitle)) {
    return false;
  }
  if (isIncomprehensibleWetLabPaper(cleanTitle, domain)) {
    return false;
  }

  return FRONTIER_AI_BREAKTHROUGH_REGEX.test(cleanTitle);
}

/**
 * Filters out cryptic Hacker News aggregator stubs (e.g. bare version releases like "Ggml v1.0.0",
 * micro tool/terminal release notes, or dense wet-lab molecular biology papers) that lack
 * readable intellectual depth for an editorial discovery stream.
 */
export function isEditorialQualityHackerNewsStory(title: string, domain = ''): boolean {
  const cleanTitle = (title || '').replace(/\s+/g, ' ').trim();
  const words = cleanTitle.split(/\s+/).filter(Boolean);

  if (/^(?:show|ask|tell)\s+hn:\s*v?\d/i.test(cleanTitle)) return false;
  if (/\b(?:release\s+notes?|changelog|hotfix|patch\s+notes?)\b/i.test(cleanTitle) && cleanTitle.length < 70) {
    return false;
  }
  if (/\b(?:terminal borders?|dotfiles|tmux\b|neovim plugin|crate\s+v?\d|segfault)\b/i.test(cleanTitle)) {
    return false;
  }
  if (HN_CORPORATE_DRAMA_OR_NOISE_REGEX.test(cleanTitle)) {
    return false;
  }
  if (isIncomprehensibleWetLabPaper(cleanTitle, domain)) {
    return false;
  }

  if (isFrontierAiBreakthroughTitle(cleanTitle, domain)) {
    return true;
  }

  if (cleanTitle.length < 24) return false;
  if (words.length < 4) return false;
  if (cleanTitle.length < 60 && /\bv?\d+\.\d+(?:\.\d+)?\b/i.test(cleanTitle)) return false;

  return true;
}

interface HnAlgoliaItemChild {
  id?: number | string;
  author?: string | null;
  text?: string | null;
  deleted?: boolean;
  dead?: boolean;
  flagged?: boolean;
}

/**
 * Fetches verified top-level Hacker News comments for an Algolia objectID via
 * `https://hn.algolia.com/api/v1/items/:id` (2600ms bounded timeout).
 * Never throws; returns `[]` on error or offline.
 */
export async function fetchHackerNewsTopComments(
  objectId: string,
  limit = 3
): Promise<CommunityHighlight[]> {
  const cleanId = (objectId || '').trim();
  if (!cleanId || limit <= 0) return [];

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2600);
  try {
    const response = await fetch(
      `https://hn.algolia.com/api/v1/items/${encodeURIComponent(cleanId)}`,
      {
        signal: controller.signal,
        headers: { Accept: 'application/json' }
      }
    );
    if (!response.ok) return [];
    const data = (await response.json()) as { children?: HnAlgoliaItemChild[] } | null;
    const children = Array.isArray(data?.children) ? data.children : [];
    const highlights: CommunityHighlight[] = [];

    for (const child of children) {
      if (highlights.length >= limit) break;
      if (!child || typeof child !== 'object') continue;
      if (child.deleted || child.dead || child.flagged) continue;

      const author = typeof child.author === 'string' ? child.author.trim() : '';
      if (!author || /^\[?(?:deleted|dead|flagged|removed)\]?$/i.test(author)) continue;

      const cleanText = stripHtmlAndDecodeEntities(typeof child.text === 'string' ? child.text : '');
      if (isLinkOnlyOrShortReply(cleanText)) continue;

      const excerpt = trimCommentExcerptAtSentenceBoundary(cleanText, 280);
      if (excerpt.length < 80) continue;

      const commentId = child.id !== undefined && child.id !== null ? String(child.id).trim() : cleanId;
      highlights.push({
        author,
        platform: 'Hacker News',
        excerpt,
        url: `https://news.ycombinator.com/item?id=${encodeURIComponent(commentId || cleanId)}`
      });
    }

    return highlights;
  } catch {
    return [];
  } finally {
    clearTimeout(timeoutId);
  }
}

function classifyHnEditorialTheme(title: string, domain: string): {
  label: string;
  angle: string;
} {
  const hay = `${title} ${domain}`.toLowerCase();
  if (/\b(ai|llm|gpt|claude|gemini|transformer|neural|reasoning|inference|alignment|interpretability|machine learning)\b/.test(hay)) {
    return {
      label: 'KI-Systeme & Modellarchitektur',
      angle: 'Architekturannahmen, Skalierungsgrenzen und empirische Zuverlässigkeit'
    };
  }
  if (/\b(rust|linux|kernel|compiler|database|distributed|consensus|security|crypto|protocol|typography|browser|cpu|gpu|memory|hardware|software|code)\b/.test(hay)) {
    return {
      label: 'Systemarchitektur & Software-Praxis',
      angle: 'technische Abwägungen, Fehlerbilder und konkrete Implementierungsentscheidungen'
    };
  }
  if (/\b(science|physics|quantum|math|biology|climate|space|energy|research|study|neuro|genetics|cern|hadron)\b/.test(hay)) {
    return {
      label: 'Forschung & Naturwissenschaft',
      angle: 'Methodik, Messdaten und Einordnung in den aktuellen Forschungsstand'
    };
  }
  if (/\b(econom|history|city|urban|design|book|philosophy|policy|law|education|teaching|culture)\b/.test(hay)) {
    return {
      label: 'Gesellschaft, Kultur & Ideengeschichte',
      angle: 'historische Zusammenhänge, institutionelle Anreize und gesellschaftliche Folgewirkungen'
    };
  }
  return {
    label: 'Wissens- & Technikdebatte',
    angle: 'zentrale Mechanismen, Praxiserfahrungen und offene Streitpunkte'
  };
}

function hashStringDeterministic(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function buildSubstantiveHackerNewsCopy(params: {
  title: string;
  domain: string;
  targetUrl: string;
  hnUrl: string;
  points: number;
  commentsCount: number;
  storyText?: string;
  articleLead?: string;
  topComments?: CommunityHighlight[];
}): { feedText: string; articleBody: string; keyInsight: string } {
  const cleanTitle = params.title.replace(/\s+/g, ' ').trim();
  const cleanExcerpt = stripHtmlAndDecodeEntities(params.storyText || '');
  const cleanLead = stripHtmlAndDecodeEntities(params.articleLead || '');
  const groundedLead = cleanLead.length >= 40 ? cleanLead : cleanExcerpt;

  const validComments = (params.topComments || []).filter(
    (c): c is CommunityHighlight =>
      Boolean(
        c &&
          typeof c.author === 'string' &&
          c.author.trim().length > 0 &&
          typeof c.excerpt === 'string' &&
          c.excerpt.trim().length >= 30
      )
  );

  const theme = classifyHnEditorialTheme(cleanTitle, params.domain);
  const commentsSection =
    validComments.length > 0
      ? `\n\n### Stimmen aus der Hacker-News-Diskussion\n${validComments
          .slice(0, 3)
          .map(c => `- **${c.author}:** „${c.excerpt.trim()}“`)
          .join('\n')}`
      : '';

  if (groundedLead.length >= 40 || validComments.length > 0) {
    const primaryComment = validComments[0];
    const secondaryComment = validComments[1];
    let feedText = '';

    if (groundedLead.length >= 160 && !primaryComment) {
      feedText = groundedLead.length > 440 ? `${groundedLead.slice(0, 437)}…` : groundedLead;
    } else if (groundedLead.length >= 40 && primaryComment) {
      const leadSnippet = trimCommentExcerptAtSentenceBoundary(groundedLead, 230);
      const commentSnippet = trimCommentExcerptAtSentenceBoundary(primaryComment.excerpt, 190);
      feedText = `${leadSnippet} In der Hacker-News-Debatte (${params.points} Punkte, ${params.commentsCount} Kommentare) ergänzt ${primaryComment.author}: „${commentSnippet}“`;
    } else if (groundedLead.length >= 40) {
      feedText = `${groundedLead} Die Einordnung bei ${params.domain} zählt aktuell ${params.points} Empfehlungen und ${params.commentsCount} Diskussionsbeiträge auf Hacker News.`;
    } else if (primaryComment) {
      const leadCommentSnippet = trimCommentExcerptAtSentenceBoundary(primaryComment.excerpt, 240);
      feedText = `Zu „${cleanTitle}“ (${params.domain}) ordnet ${primaryComment.author} auf Hacker News (${params.points} Punkte, ${params.commentsCount} Beiträge) ein: „${leadCommentSnippet}“`;
      if (secondaryComment && feedText.length < 280) {
        const secondSnippet = trimCommentExcerptAtSentenceBoundary(secondaryComment.excerpt, 150);
        feedText = `${feedText} ${secondaryComment.author} ergänzt: „${secondSnippet}“`;
      }
    }

    feedText = feedText.replace(/\s+/g, ' ').trim();
    if (feedText.length < 160) {
      feedText = `${feedText} Die Primärquelle bei ${params.domain} wird in ${params.commentsCount} Hacker-News-Beiträgen (${params.points} Punkte) technisch und praktisch geprüft.`.trim();
    }

    const leadBody =
      groundedLead.length >= 40
        ? groundedLead
        : feedText;

    let articleBody = `${cleanTitle}\n\n${leadBody}${commentsSection}\n\nPrimärquelle: ${params.domain} (${params.targetUrl}) • Community-Debatte: ${params.points} Punkte und ${params.commentsCount} Diskussionsbeiträge (${params.hnUrl}).`;
    if (articleBody.length < 260) {
      articleBody = `${articleBody}\n\nThemenfeld: ${theme.label} — Schwerpunkt auf ${theme.angle}.`;
    }

    const firstSentenceFromLead =
      groundedLead.length >= 40
        ? groundedLead.split(/(?<=[.!?])\s+/)[0]?.slice(0, 200)
        : primaryComment?.excerpt.split(/(?<=[.!?])\s+/)[0]?.slice(0, 180);

    const keyInsight =
      groundedLead.length >= 40
        ? `${params.domain}: ${firstSentenceFromLead || cleanTitle}`
        : `${primaryComment?.author || params.domain} (HN): ${firstSentenceFromLead || cleanTitle}`;

    return {
      feedText,
      articleBody,
      keyInsight
    };
  }

  const variant = hashStringDeterministic(`${cleanTitle}|${params.domain}|${params.points}`);

  const leadOptions = [
    `Auf ${params.domain} stellt „${cleanTitle}“ konkrete Befunde und Einordnungen aus dem Bereich ${theme.label} vor.`,
    `Unter der Überschrift „${cleanTitle}“ dokumentiert ${params.domain} aktuelle Entwicklungen aus ${theme.label}.`,
    `Der Beitrag bei ${params.domain} widmet sich „${cleanTitle}“ mit Schwerpunkt auf ${theme.angle}.`,
    `In „${cleanTitle}“ beschreibt ${params.domain} technische Zusammenhänge rund um ${theme.angle}.`
  ];
  const leadSentence = leadOptions[variant % leadOptions.length];

  const discussionOptions = [
    `In der zugehörigen Hacker-News-Runde tragen ${params.commentsCount} Kommentare und ${params.points} Empfehlungen Praxisberichte und Gegenargumente zusammen.`,
    `Die internationale Fachdebatte auf Hacker News (${params.points} Punkte, ${params.commentsCount} Beiträge) prüft vor allem ${theme.angle}.`,
    `Mit ${params.points} Empfehlungen und ${params.commentsCount} Diskussionsbeiträgen spiegelt die Resonanz bei Hacker News reges Interesse an dieser Fragestellung wider.`
  ];
  const discussionSentence = discussionOptions[(variant >> 2) % discussionOptions.length];

  const excerptLead = cleanExcerpt.length >= 20 ? `${cleanExcerpt} ` : '';
  let feedText = `${excerptLead}${leadSentence} ${discussionSentence}`.replace(/\s+/g, ' ').trim();
  if (feedText.length < 160) {
    feedText = `${feedText} Im Blickpunkt stehen ${theme.angle} auf Basis der Quelle bei ${params.domain}.`.trim();
  }

  const articleBody = `${cleanTitle}\n\n${feedText}\n\nThemenfeld: ${theme.label}\nPrimärquelle: ${params.domain} (${params.targetUrl})\nFachdiskussion: ${params.points} Empfehlungen und ${params.commentsCount} Kommentare auf Hacker News (${params.hnUrl}).`;

  return {
    feedText,
    articleBody,
    keyInsight: `${params.domain} (${theme.label}): ${cleanTitle.slice(0, 120)}`
  };
}

/**
 * ContinuousLiveNewsService
 *
 * Provides live news and public snapshot synchronization across Web & iOS:
 * 1. Public Feed Snapshot (`./feed-snapshot.json`) updated multiple times daily via GitHub Actions,
 *    cached locally in AtemStorage with honest offline fallback to `pipeline-output.json`.
 * 2. Native CORS-open live APIs (ARD Tagesschau v2, Hacker News Algolia, Wikipedia News, OpenAlex).
 * 3. Direct RSS fetching on native iOS / Node.
 * 4. Strict Provenance: Zero fake upvotes, zero fake awards, zero simulated comments,
 *    encyclopedias labeled as encyclopedia, and artworks excluded from Live News.
 */
export class ContinuousLiveNewsService {
  private static liveIngestedItems: FeedItem[] = [];
  private static lastFetchTimestamp: number = 0;
  private static lastDirectFetchTimestamp: number = 0;
  private static lastCheckAttemptTimestamp: number = 0;
  private static lastRefreshNewCount: number = 0;
  private static reachableLiveSources: Set<NewsProviderId> = new Set();
  private static activeRefreshPromise: Promise<FeedItem[]> | null = null;
  private static listeners = new Set<LiveNewsSubscriber>();
  private static lastFormattedUpdate: string = 'Offline · gespeicherte Inhalte';
  private static snapshotStatus: 'live_snapshot' | 'stale_snapshot' | 'cached_snapshot' | 'offline_fallback' = 'offline_fallback';
  private static readonly CACHE_TTL_MS = 1000 * 60 * 5; // 5 minutes
  private static rssRotationCursor = 0;

  public static getLastRefreshNewCount(): number {
    return this.lastRefreshNewCount;
  }

  public static subscribe(listener: LiveNewsSubscriber): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private static notifySubscribers(event: LiveNewsUpdateEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.warn('Live news listener error:', err);
      }
    }
  }

  public static resetStateForTesting(options?: {
    items?: FeedItem[];
    snapshotStatus?: 'live_snapshot' | 'stale_snapshot' | 'cached_snapshot' | 'offline_fallback';
    lastFetchTimestamp?: number;
    lastDirectFetchTimestamp?: number;
    reachableLiveSources?: NewsProviderId[];
  }): void {
    this.liveIngestedItems = options?.items ? [...options.items] : [];
    this.snapshotStatus = options?.snapshotStatus ?? 'offline_fallback';
    this.lastFetchTimestamp = options?.lastFetchTimestamp ?? 0;
    this.lastDirectFetchTimestamp = options?.lastDirectFetchTimestamp ?? 0;
    this.reachableLiveSources = new Set(options?.reachableLiveSources ?? []);
    this.activeRefreshPromise = null;
    this.lastFormattedUpdate = 'Offline · gespeicherte Inhalte';
  }

  public static getLastUpdatedTime(): string {
    return this.lastFormattedUpdate;
  }

  public static getSnapshotStatus(): 'live_snapshot' | 'stale_snapshot' | 'cached_snapshot' | 'offline_fallback' {
    return this.snapshotStatus;
  }

  private static updateTimestampLabel(customIso?: string): void {
    const date = customIso ? new Date(customIso) : new Date();
    if (!Number.isFinite(date.getTime())) {
      this.lastFormattedUpdate = 'Ausgabedatum unbekannt';
      return;
    }
    this.lastFormattedUpdate = `${date.toLocaleDateString('de-DE')}, ${date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr`;
  }

  private static fetchWithTimeout(url: string, timeoutMs = 3500): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json'
      }
    }).finally(() => {
      clearTimeout(timeoutId);
    });
  }

  /**
   * Sanitizes any item from snapshot or static fallback to guarantee:
   * - 0 internal upvotes & 0 awards
   * - No simulated fake comments
   * - No generic Unsplash stock photo on text articles
   */
  public static sanitizeProvenanceItem(item: FeedItem): FeedItem {
    const isStockUnsplash = Boolean(
      item.imageUrl &&
      item.imageUrl.includes('images.unsplash.com') &&
      item.format !== 'art_showcase'
    );
    const cleanImageUrl = isStockUnsplash ? undefined : item.imageUrl;
    const isWiki = (item.sourceDomain || '').includes('wikipedia.org');
    const safeFormat = item.format === 'art_showcase' && !cleanImageUrl ? 'sourced_update' : item.format;

    return {
      ...item,
      format: safeFormat,
      space: item.space || TOPIC_SPACE_MAP[item.primaryTopic].space,
      imageUrl: cleanImageUrl,
      hasAuthenticImage: Boolean(cleanImageUrl),
      upvotesCount: 0,
      awardsCount: { gold: 0, brain: 0, spark: 0 },
      comments: [],
      sourceTrustLevel: isWiki ? 'encyclopedia' : item.sourceTrustLevel,
      factReviewStatus: isWiki ? 'encyclopedia_entry' : item.factReviewStatus
    };
  }

  /**
   * Loads the public feed snapshot (`./feed-snapshot.json`) generated by GitHub Actions
   * with local storage caching and honest offline fallback.
   */
  public static async loadPublicFeedSnapshot(): Promise<FeedItem[]> {
    const remoteUrl = typeof window !== 'undefined' && window.location?.href
      ? new URL('./feed-snapshot.json', window.location.href).toString() : undefined;
    try {
      const result = await defaultSnapshotLoader.loadSnapshot(remoteUrl, 3500);
      if (result.success && result.items.length) {
        const age = result.generatedAt ? Date.now() - Date.parse(result.generatedAt) : Infinity;
        this.snapshotStatus = age >= -5 * 60_000 && age <= 24 * 60 * 60_000 ? 'live_snapshot' : 'stale_snapshot';
        if (result.generatedAt) this.updateTimestampLabel(result.generatedAt);
        else this.lastFormattedUpdate = 'Ausgabedatum unbekannt';
        try {
          await appStorage.setItem(PUBLIC_SNAPSHOT_CACHE_KEY, JSON.stringify({
            generatedAt: result.generatedAt, items: result.items, sourceHealth: result.sourceHealth,
            totalCandidateSources: result.totalCandidateSources
          }));
        } catch { /* Reading stays available when storage is full. */ }
        return result.items.map(item => this.sanitizeProvenanceItem(item));
      }
    } catch { /* Try the persisted snapshot. */ }

    try {
      const cachedRaw = await appStorage.getItem(PUBLIC_SNAPSHOT_CACHE_KEY);
      const snapshot = cachedRaw ? parseSnapshotPayload(JSON.parse(cachedRaw)) : null;
      if (snapshot) {
        this.snapshotStatus = 'cached_snapshot';
        if (snapshot.generatedAt) {
          this.updateTimestampLabel(snapshot.generatedAt);
          this.lastFormattedUpdate = `Offline · Ausgabe ${this.lastFormattedUpdate}`;
        } else this.lastFormattedUpdate = 'Offline · Ausgabedatum unbekannt';
        await defaultSourceRepository.recordSnapshotHealth(snapshot.sourceHealth, snapshot.generatedAt);
        return snapshot.items.map(item => this.sanitizeProvenanceItem(item));
      }
    } catch { /* Try bundled offline content. */ }

    this.snapshotStatus = 'offline_fallback';
    this.lastFormattedUpdate = 'Offline · gespeicherte Inhalte';
    return this.validatedItems(staticPipelineItems);
  }

  private static validatedItems(items: FeedItem[]): FeedItem[] {
    const valid: FeedItem[] = [];
    for (const item of items) {
      const parsed = FeedItemSchema.safeParse(item);
      if (parsed.success) {
        const d = parsed.data;
        const isVisual = d.format === 'meme' || d.format === 'art_showcase';
        if (isVisual || isSupportedFeedLanguage(d.title || '', `${d.subtitle || ''} ${d.feedText || ''} ${d.body || ''}`)) {
          valid.push(this.sanitizeProvenanceItem(d));
        }
      }
    }
    return valid;
  }

  /**
   * 1. Native CORS-Open Connector: Tagesschau API v2 (`https://www.tagesschau.de/api2u/news/`)
   * Anchors regional focus explicitly to Saxony (regions=14, Dresden, Leipzig).
   * Automatically sanitizes and replaces any other regional parameter with Saxony (14).
   */
  public static async fetchTagesschauLiveJson(
    limit = 40,
    options?: { regions?: number | string }
  ): Promise<FeedItem[]> {
    try {
      let regionParam = options?.regions ? String(options.regions) : '';
      if (regionParam === '15' || (regionParam && regionParam !== '14')) {
        regionParam = '14'; // Purge non-Saxony regions and lock firmly to Saxony (14)
      }
      const url = regionParam
        ? `https://www.tagesschau.de/api2u/news/?regions=${regionParam}`
        : 'https://www.tagesschau.de/api2u/news/';
      const response = await this.fetchWithTimeout(url, 3500);
      if (!response.ok) return [];
      const data = await response.json();
      const newsList = Array.isArray(data?.news) ? data.news.slice(0, limit) : [];
      const nowIso = new Date().toISOString();

      // List entries in Tagesschau API v2 often contain only a ~90-char firstSentence without `content`.
      // Fetch full article JSON (`entry.details`) in parallel for up to 18 items so ARD news carries rich multi-paragraph prose and 16:9 imagery.
      const detailMap = new Map<string, any>();
      await Promise.allSettled(
        newsList.slice(0, 18).map(async (entry: any) => {
          if (Array.isArray(entry?.content) && entry.content.length > 0) return;
          if (!entry?.externalId || typeof entry?.details !== 'string' || !entry.details.startsWith('https://www.tagesschau.de/api2u/')) {
            return;
          }
          try {
            const detailRes = await this.fetchWithTimeout(entry.details, 2500);
            if (detailRes.ok) {
              const detailJson = await detailRes.json();
              detailMap.set(String(entry.externalId), detailJson);
            }
          } catch {
            // Fall back gracefully to list entry fields
          }
        })
      );

      const items: FeedItem[] = [];

      for (const entry of newsList) {
        if (!entry.title || !entry.externalId) continue;

        const detail = detailMap.get(String(entry.externalId));
        const firstSentence = (detail?.firstSentence || entry.firstSentence || '').trim();
        const topline = (detail?.topline || entry.topline || '').trim();
        const rawContentBlocks = Array.isArray(detail?.content) && detail.content.length > 0
          ? detail.content
          : (Array.isArray(entry.content) ? entry.content : []);

        let bodyParagraphs = '';
        if (Array.isArray(rawContentBlocks)) {
          bodyParagraphs = rawContentBlocks
            .filter((c: any) => c.type === 'text' && typeof c.value === 'string')
            .map((c: any) => c.value.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join('\n\n');
        }

        const ressortLabel = entry.ressort ? String(entry.ressort).toUpperCase() : 'AKTUELL';
        const fallbackSummaryParts = [
          topline && !firstSentence.toLowerCase().includes(topline.toLowerCase()) ? `${topline}: ${entry.title}.` : `${entry.title}.`,
          firstSentence,
          bodyParagraphs
        ].filter(Boolean);
        let fallbackSummary = fallbackSummaryParts.join(' ').replace(/\s+/g, ' ').trim();
        if (fallbackSummary.length < 160) {
          fallbackSummary = `${fallbackSummary} Aktuelle Berichterstattung und Einordnung der ARD-Tagesschau (${ressortLabel}).`.trim();
        }

        const effectiveBody = bodyParagraphs.length >= 160
          ? bodyParagraphs
          : fallbackSummary;

        const subtitle = topline && topline.length >= 8 && topline.toLowerCase() !== entry.title.trim().toLowerCase()
          ? topline
          : (firstSentence && bodyParagraphs.length >= 160 && firstSentence !== effectiveBody
              ? firstSentence
              : `ARD Tagesschau (${ressortLabel})`);

        const strippedBody = effectiveBody.startsWith(subtitle) && effectiveBody.length > subtitle.length + 150
          ? effectiveBody.slice(subtitle.length).trim()
          : effectiveBody;
        const feedText = strippedBody.length >= 140 ? strippedBody : effectiveBody;

        const imageVariants = entry.teaserImage?.imageVariants || detail?.teaserImage?.imageVariants;
        const imageUrl =
          imageVariants?.['16x9-960'] ||
          imageVariants?.['16x9-640'] ||
          imageVariants?.['16x9-512'] ||
          imageVariants?.['16x9-1280'] ||
          imageVariants?.['1x1-840'] ||
          imageVariants?.['1x1-640'] ||
          imageVariants?.['1x1-432'] ||
          undefined;

        const ressort = (entry.ressort || '').toLowerCase();
        const primaryTopic: TopicTag = mapTagesschauRessortToTopic(ressort, entry.title, effectiveBody);
        const secondaryTopic: TopicTag = primaryTopic === 'philosophy_ethics' ? 'science_society' : 'philosophy_ethics';
        const publishedAt = entry.date || nowIso;
        const originalUrl = entry.detailsweb || entry.shareURL || 'https://www.tagesschau.de';

        items.push({
          id: `live-tagesschau-${entry.externalId}`,
          type: 'briefing',
          format: 'sourced_update',
          title: entry.title,
          subtitle,
          feedText: feedText.slice(0, 480),
          articleBody: effectiveBody,
          body: feedText.slice(0, 480),
          topics: [primaryTopic, secondaryTopic],
          primaryTopic,
          sourceReferences: [
            {
              title: entry.title,
              publisher: 'ARD Tagesschau',
              author: 'ARD-aktuell Redaktion',
              originalUrl,
              publicationTimestamp: publishedAt,
              retrievalTimestamp: nowIso,
              isVerified: true
            }
          ],
          publishedAt,
          generatedAt: nowIso,
          estimatedReadingMinutes: Math.max(1, Math.ceil(effectiveBody.split(/\s+/).length / 180)),
          relevanceExplanation: 'Verifizierte öffentlich-rechtliche Meldung der ARD Tagesschau.',
          contentStatus: 'verified_fact',
          isDailyEdition: true,
          editionDate: publishedAt.slice(0, 10),
          isTeachingRelated: false,
          isChallengingPerspective: false,
          isDemonstration: false,
          aiAssisted: false,
          factReviewStatus: 'public_news',
          provenanceSummary: 'Öffentlich-rechtliche Redaktion: ARD Tagesschau API v2.',
          wordCount: Math.max(30, effectiveBody.split(/\s+/).length),
          evidenceTier: effectiveBody.length >= 400 ? 'permitted_full_text' : 'publisher_excerpt',
          contentOrigin: 'live_ingested',
          contentHash: `ts-${entry.externalId}`,
          canonicalUrl: originalUrl,
          imageUrl,
          hasAuthenticImage: Boolean(imageUrl),
          space: primaryTopic === 'philosophy_ethics' ? 'c/dialektik' : (TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/dialektik'),
          flair: '🛡 Öffentlich-Rechtlich',
          keyInsight: firstSentence || entry.title,
          upvotesCount: 0,
          awardsCount: { gold: 0, brain: 0, spark: 0 },
          sourceTrustLevel: 'public_broadcaster',
          sourceDomain: 'tagesschau.de',
          sourceBroadcasterName: 'ARD Tagesschau',
          comments: []
        });
      }

      return items;
    } catch {
      return [];
    }
  }

  /**
   * Regional Focus Connector: Saxony / Dresden / Leipzig (regions=14).
   * Actively anchors regional coverage to Saxony (MDR Sachsen, regional culture & politics).
   */
  public static async fetchSaxonyRegionalNews(limit = 20): Promise<FeedItem[]> {
    return this.fetchTagesschauLiveJson(limit, { regions: 14 });
  }

  /**
   * 2. Native CORS-Open Connector: Hacker News Top Comments via Algolia Items API
   */
  public static async fetchHackerNewsTopComments(
    objectId: string,
    limit = 3
  ): Promise<CommunityHighlight[]> {
    return fetchHackerNewsTopComments(objectId, limit);
  }

  /**
   * 2b. Native CORS-Open Connector: Hacker News Algolia Live Stream
   */
  public static async fetchHackerNewsLiveJson(limit = 8): Promise<FeedItem[]> {
    try {
      const fetchLimit = Math.min(30, Math.max(limit * 2, 16));
      const response = await this.fetchWithTimeout(
        `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${fetchLimit}`,
        3500
      );
      if (!response.ok) return [];
      const data = await response.json();
      const hits = Array.isArray(data?.hits) ? data.hits : [];
      const items: FeedItem[] = [];
      const itemMeta: {
        objectId: string;
        title: string;
        domain: string;
        targetUrl: string;
        hnUrl: string;
        points: number;
        commentsCount: number;
        storyText?: string;
      }[] = [];
      const topicCounts = new Map<TopicTag, number>();
      const nowIso = new Date().toISOString();

      for (const hit of hits) {
        if (items.length >= limit) break;
        if (!hit.title || !hit.objectID) continue;
        const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
        const targetUrl = hit.url || hnUrl;
        let domain = 'news.ycombinator.com';
        try {
          if (hit.url) {
            domain = new URL(hit.url).hostname.replace(/^www\./, '');
          }
        } catch {
          domain = 'news.ycombinator.com';
        }

        const publishedAt = hit.created_at || nowIso;
        const points = typeof hit.points === 'number' ? hit.points : 0;
        const commentsCount = typeof hit.num_comments === 'number' ? hit.num_comments : 0;
        const storyText = typeof hit.story_text === 'string' ? hit.story_text : undefined;

        if (!isEditorialQualityHackerNewsStory(hit.title, domain)) continue;

        const primaryTopic = classifyTopicDeterministically(hit.title, domain, 'science_society');
        const currentTopicCount = topicCounts.get(primaryTopic) || 0;
        if (currentTopicCount >= 2) continue;

        const copy = buildSubstantiveHackerNewsCopy({
          title: hit.title,
          domain,
          targetUrl,
          hnUrl,
          points,
          commentsCount,
          storyText
        });
        topicCounts.set(primaryTopic, currentTopicCount + 1);
        const subtitle = '';
        const feedText = copy.feedText;
        const articleBody = copy.articleBody;

        items.push({
          id: `openweb-hn-${hit.objectID}`,
          type: 'quick_insight',
          format: 'concise_insight',
          title: hit.title,
          subtitle,
          feedText,
          articleBody,
          body: feedText,
          topics: [primaryTopic, 'science_society'].filter((t, i, arr) => arr.indexOf(t) === i) as TopicTag[],
          primaryTopic,
          sourceReferences: [
            {
              title: hit.title,
              publisher: `${domain} (via Hacker News)`,
              author: hit.author || domain,
              originalUrl: targetUrl,
              publicationTimestamp: publishedAt,
              retrievalTimestamp: nowIso,
              isVerified: true
            }
          ],
          publishedAt,
          generatedAt: nowIso,
          estimatedReadingMinutes: 1,
          relevanceExplanation: `Echtzeit-Signal aus der internationalen Tech- & Wissenschafts-Community (${points} HN-Punkte).`,
          contentStatus: 'editorial_briefing',
          isDailyEdition: true,
          editionDate: publishedAt.slice(0, 10),
          isTeachingRelated: false,
          isChallengingPerspective: false,
          isDemonstration: false,
          aiAssisted: false,
          factReviewStatus: 'community_discussion',
          provenanceSummary: `Community-Fundstück (${domain}) via Hacker News Algolia API (${points} HN-Punkte).`,
          wordCount: Math.max(45, articleBody.split(/\s+/).length),
          evidenceTier: 'publisher_excerpt',
          contentOrigin: 'live_ingested',
          contentHash: `hn-live-${hit.objectID}`,
          canonicalUrl: targetUrl,
          hasAuthenticImage: false,
          space: TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/serendipity',
          flair: '💬 HN-Community',
          keyInsight: copy.keyInsight,
          upvotesCount: 0,
          awardsCount: { gold: 0, brain: 0, spark: 0 },
          externalCommunityScore: {
            platform: 'HN',
            points,
            commentsCount,
            discussionUrl: hnUrl
          },
          sourceTrustLevel: 'community_curated',
          sourceDomain: domain,
          sourceBroadcasterName: `${domain} (HN)`,
          comments: []
        });
        itemMeta.push({
          objectId: String(hit.objectID),
          title: hit.title,
          domain,
          targetUrl,
          hnUrl,
          points,
          commentsCount,
          storyText
        });
      }

      const topToEnrich = itemMeta.slice(0, 6);
      if (topToEnrich.length > 0) {
        const commentResults = await Promise.allSettled(
          topToEnrich.map(meta => this.fetchHackerNewsTopComments(meta.objectId, 3))
        );
        for (let i = 0; i < commentResults.length; i++) {
          const settled = commentResults[i];
          if (settled.status !== 'fulfilled' || settled.value.length === 0) continue;
          const highlights = settled.value;
          const meta = topToEnrich[i];
          const enrichedCopy = buildSubstantiveHackerNewsCopy({
            title: meta.title,
            domain: meta.domain,
            targetUrl: meta.targetUrl,
            hnUrl: meta.hnUrl,
            points: meta.points,
            commentsCount: meta.commentsCount,
            storyText: meta.storyText,
            topComments: highlights
          });
          items[i] = {
            ...items[i],
            feedText: enrichedCopy.feedText,
            articleBody: enrichedCopy.articleBody,
            body: enrichedCopy.feedText,
            keyInsight: enrichedCopy.keyInsight,
            wordCount: Math.max(45, enrichedCopy.articleBody.split(/\s+/).length),
            communityHighlights: highlights
          };
        }
      }

      return items;
    } catch {
      return [];
    }
  }

  /**
   * 3. Native CORS-Open Connector: Wikipedia Current News (Excludes Featured Encyclopedia / Artworks from News)
   */
  public static async fetchWikipediaCurrentNewsJson(): Promise<FeedItem[]> {
    try {
      const now = new Date();
      const yyyy = now.getUTCFullYear().toString();
      const mm = (now.getUTCMonth() + 1).toString().padStart(2, '0');
      const dd = now.getUTCDate().toString().padStart(2, '0');
      const nowIso = now.toISOString();

      const response = await this.fetchWithTimeout(
        `https://de.wikipedia.org/api/rest_v1/feed/featured/${yyyy}/${mm}/${dd}`,
        3500
      );
      if (!response.ok) return [];
      const data = await response.json();
      const items: FeedItem[] = [];

      if (Array.isArray(data?.news)) {
        for (let i = 0; i < Math.min(3, data.news.length); i++) {
          const n = data.news[i];
          const primaryPage = n.links?.[0];
          const title = primaryPage?.normalizedtitle || primaryPage?.title || 'Aktuelles Zeitgeschehen';
          const cleanStory = (n.story || '').replace(/<[^>]*>/g, '').trim();
          if (!cleanStory) continue;

          const subtitle = `Wikipedia Aktuelles • Hintergrund & Kontext`;
          const feedText = cleanStory !== primaryPage?.extract && primaryPage?.extract
            ? `${cleanStory} — ${primaryPage.extract}`
            : cleanStory;
          const canonical = primaryPage?.content_urls?.desktop?.page || 'https://de.wikipedia.org';

          items.push({
            id: `live-wiki-news-${yyyy}${mm}${dd}-${i}`,
            type: 'quick_insight',
            format: 'concise_insight',
            title: `Hintergrund: ${title}`,
            subtitle,
            feedText: feedText.slice(0, 480),
            articleBody: `${cleanStory}\n\n${primaryPage?.extract || ''}`.trim(),
            body: feedText.slice(0, 480),
            topics: ['science_society'],
            primaryTopic: 'science_society',
            sourceReferences: [
              {
                title,
                publisher: 'Wikipedia Aktuelles (Enzyklopädie)',
                originalUrl: canonical,
                publicationTimestamp: `${yyyy}-${mm}-${dd}T06:00:00.000Z`,
                retrievalTimestamp: nowIso,
                isVerified: true
              }
            ],
            publishedAt: `${yyyy}-${mm}-${dd}T06:00:00.000Z`,
            generatedAt: nowIso,
            estimatedReadingMinutes: 2,
            relevanceExplanation: 'Enzyklopädischer Hintergrund zu aktuellen Weltereignissen.',
            contentStatus: 'editorial_briefing',
            isDailyEdition: true,
            editionDate: `${yyyy}-${mm}-${dd}`,
            isTeachingRelated: false,
            isChallengingPerspective: false,
            isDemonstration: false,
            aiAssisted: false,
            factReviewStatus: 'encyclopedia_entry',
            provenanceSummary: 'Enzyklopädische Einordnung aus Wikipedia Aktuelles (CC BY-SA 4.0).',
            wordCount: Math.max(30, feedText.split(/\s+/).length),
            evidenceTier: 'publisher_excerpt',
            contentOrigin: 'live_ingested',
            contentHash: `wiki-news-live-${yyyy}${mm}${dd}-${i}`,
            canonicalUrl: canonical,
            imageUrl: primaryPage?.thumbnail?.source,
            hasAuthenticImage: Boolean(primaryPage?.thumbnail?.source),
            space: 'c/dialektik',
            flair: '🏛 Enzyklopädie',
            keyInsight: cleanStory,
            upvotesCount: 0,
            awardsCount: { gold: 0, brain: 0, spark: 0 },
            sourceTrustLevel: 'encyclopedia',
            sourceDomain: 'de.wikipedia.org',
            sourceBroadcasterName: 'Wikipedia (Enzyklopädie)',
            comments: []
          });
        }
      }

      return items;
    } catch {
      return [];
    }
  }

  private static integrateProviderItems(incoming: FeedItem[], providerId: NewsProviderId): number {
    const valid = this.validatedItems(incoming);
    if (valid.length === 0) return 0;

    if (providerId !== 'snapshot') {
      this.lastDirectFetchTimestamp = Date.now();
      this.reachableLiveSources.add(providerId);
    }

    const seen = new Set<string>();
    for (const existing of this.liveIngestedItems) {
      seen.add(existing.canonicalUrl || existing.id);
    }

    let newCount = 0;
    const itemsToAdd: FeedItem[] = [];
    for (const item of valid) {
      const key = item.canonicalUrl || item.id;
      if (!seen.has(key)) {
        seen.add(key);
        itemsToAdd.push(item);
        newCount++;
      }
    }

    if (itemsToAdd.length > 0) {
      this.liveIngestedItems = [...itemsToAdd, ...this.liveIngestedItems];
    }
    this.lastFetchTimestamp = Date.now();
    if (providerId !== 'snapshot') {
      this.updateTimestampLabel();
    }

    this.notifySubscribers({
      items: [...this.liveIngestedItems],
      providerId,
      newItemsCount: newCount,
      statusInfo: this.getNewsStatusInfo()
    });

    return newCount;
  }

  /**
   * Fetches fresh live feeds progressively across CORS-open JSON APIs, Public Snapshot, and direct RSS on native/Node.
   * Fast sources (e.g. Tagesschau ~200ms) are immediately emitted via subscriptions without waiting for slower sources.
   * Concurrent requests are deduplicated in-flight.
   */
  public static refreshLiveFeeds(force = false): Promise<FeedItem[]> {
    if (this.activeRefreshPromise) {
      return this.activeRefreshPromise;
    }

    const now = Date.now();
    if (!force && this.liveIngestedItems.length > 0 && now - this.lastFetchTimestamp < this.CACHE_TTL_MS) {
      return Promise.resolve(this.liveIngestedItems);
    }

    this.activeRefreshPromise = (async () => {
      this.lastCheckAttemptTimestamp = Date.now();
      this.lastRefreshNewCount = 0;
      this.reachableLiveSources.clear();

      const tasks: Promise<any>[] = [
        this.fetchTagesschauLiveJson(20)
          .then(items => {
            const count = this.integrateProviderItems(items, 'tagesschau');
            this.lastRefreshNewCount += count;
            return count;
          })
          .catch(() => 0),
        this.fetchSaxonyRegionalNews(10)
          .then(items => {
            const count = this.integrateProviderItems(items, 'tagesschau');
            this.lastRefreshNewCount += count;
            return count;
          })
          .catch(() => 0),
        this.fetchHackerNewsLiveJson(8)
          .then(items => {
            const count = this.integrateProviderItems(items, 'hackernews');
            this.lastRefreshNewCount += count;
            return count;
          })
          .catch(() => 0),
        this.fetchWikipediaCurrentNewsJson()
          .then(items => {
            const count = this.integrateProviderItems(items, 'wikinews');
            this.lastRefreshNewCount += count;
            return count;
          })
          .catch(() => 0),
        (async () => {
          try {
            const subreddits = ['DepthHub', 'Philosophy', 'Science'];
            const sub = subreddits[Math.floor(Date.now() / 60000) % subreddits.length];
            const res = await this.fetchWithTimeout(
              `https://www.reddit.com/r/${sub}/top.json?t=day&limit=5`,
              2500
            );
            if (!res.ok) return 0;
            const json = await res.json();
            const children = Array.isArray(json?.data?.children) ? json.data.children : [];
            const nowIso = new Date().toISOString();
            const redditItems: FeedItem[] = [];
            for (const child of children) {
              const post = child?.data;
              if (!post?.title || post.over_18) continue;
              const selfText = (post.selftext || '').trim();
              if (selfText.length < 160) continue;
              const postUrl = `https://reddit.com${post.permalink}`;
              const extUrl = post.url && !post.url.includes('reddit.com') ? post.url : postUrl;
              const bodyText = selfText;
              const pubAt = post.created_utc ? new Date(post.created_utc * 1000).toISOString() : nowIso;
              const primaryTopic = classifyTopicDeterministically(post.title, bodyText, 'philosophy_ethics');
              redditItems.push({
                id: `openweb-reddit-${post.id}`,
                type: 'perspective',
                format: 'perspective_disagreement',
                title: post.title,
                subtitle: '',
                feedText: bodyText.length > 420 ? `${bodyText.slice(0, 417)}…` : bodyText,
                articleBody: bodyText,
                body: bodyText.length > 420 ? `${bodyText.slice(0, 417)}…` : bodyText,
                topics: [primaryTopic, 'science_society'].filter((t, i, arr) => arr.indexOf(t) === i) as TopicTag[],
                primaryTopic,
                sourceReferences: [
                  {
                    title: post.title,
                    publisher: `Reddit r/${sub}`,
                    author: post.author || `r/${sub}`,
                    originalUrl: extUrl,
                    publicationTimestamp: pubAt,
                    retrievalTimestamp: nowIso,
                    isVerified: true
                  }
                ],
                publishedAt: pubAt,
                publicationDateReliable: Boolean(post.created_utc),
                firstSeenAt: nowIso,
                generatedAt: nowIso,
                estimatedReadingMinutes: Math.max(1, Math.ceil(bodyText.split(/\s+/).length / 150)),
                relevanceExplanation: `Kuratiertes Community-Signal aus r/${sub}.`,
                contentStatus: 'philosophical_perspective',
                isDailyEdition: true,
                editionDate: pubAt.slice(0, 10),
                isTeachingRelated: false,
                isChallengingPerspective: true,
                isDemonstration: false,
                aiAssisted: false,
                factReviewStatus: 'community_discussion',
                provenanceSummary: `Reddit r/${sub} (${post.score || 0} Upvotes).`,
                wordCount: Math.max(35, bodyText.split(/\s+/).length),
                evidenceTier: 'publisher_excerpt',
                contentOrigin: 'live_ingested',
                contentHash: `reddit-${post.id}`,
                canonicalUrl: extUrl,
                hasAuthenticImage: false,
                space: TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/dialektik',
                flair: `💬 r/${sub}`,
                keyInsight: `${post.title} — Diskursimpuls aus r/${sub}.`,
                upvotesCount: 0,
                awardsCount: { gold: 0, brain: 0, spark: 0 },
                sourceTrustLevel: 'community_curated',
                sourceDomain: 'reddit.com',
                sourceBroadcasterName: `r/${sub}`,
                comments: []
              });
            }
            const count = this.integrateProviderItems(redditItems, 'rss');
            this.lastRefreshNewCount += count;
            return count;
          } catch {
            return 0;
          }
        })(),
        this.loadPublicFeedSnapshot()
          .then(items => {
            const count = this.integrateProviderItems(items, 'snapshot');
            this.lastRefreshNewCount += count;
            return count;
          })
          .catch(() => 0)
      ];

      const isWebBrowser = typeof window !== 'undefined' && typeof (window as any).document !== 'undefined';
      const browserCorsSafeRssRegex =
        /(spektrum\.de|nachrichtenfeeds\.br\.de|deutschlandfunk\.de|netzpolitik\.org|verfassungsblog\.de|wired\.com|openculture\.com|feedpress\.me|sketchplanations\.com|dynomight\.net|jalammar\.github\.io|lilianweng\.github\.io|construction-physics\.com|asimov\.press|nesslabs\.com|themarginalian\.org|54books\.de|noahpinion\.blog|latent\.space)/i;
      tasks.push(
        (async () => {
          try {
            const feedSources = VERIFIED_FEED_SOURCES.filter(
              source => getSourceKind(source) === 'feed' && !source.url.toLowerCase().includes('tagesschau.de')
            );
            const eligibleSources = isWebBrowser
              ? feedSources.filter(source => browserCorsSafeRssRegex.test(source.url))
              : feedSources;
            if (eligibleSources.length === 0) return 0;
            const batchSize = Math.min(14, eligibleSources.length);
            const startIdx = this.rssRotationCursor % eligibleSources.length;
            const prioritySources: typeof eligibleSources = [];
            for (let idx = 0; idx < batchSize; idx++) {
              prioritySources.push(eligibleSources[(startIdx + idx) % eligibleSources.length]);
            }
            this.rssRotationCursor = (startIdx + 7) % eligibleSources.length;

            const results = await fetchAllFeeds(prioritySources, 4, 3500);
            const today = new Date().toISOString().slice(0, 10);
            const fourteenDaysMs = 14 * 86400 * 1000;
            const nowTimestamp = Date.now();
            const rssItems: FeedItem[] = [];
            for (const res of results) {
              if (!res.success) continue;
              for (const entry of res.entries.slice(0, 3)) {
                try {
                  const normalized = normalizeFeedEntry(entry, res.source, today);
                  if (normalized.publicationDateReliable !== false) {
                    const pubMs = new Date(normalized.publishedAt).getTime();
                    if (!isNaN(pubMs) && nowTimestamp - pubMs > fourteenDaysMs) {
                      continue;
                    }
                  }
                  rssItems.push(normalized);
                } catch {
                  // Skip malformed entry
                }
              }
            }
            const count = this.integrateProviderItems(rssItems, 'rss');
            this.lastRefreshNewCount += count;
            return count;
          } catch {
            return 0;
          }
        })()
      );

      await Promise.allSettled(tasks);

      if (this.liveIngestedItems.length === 0) {
        this.snapshotStatus = 'offline_fallback';
        this.lastFormattedUpdate = 'Offline · gespeicherte Inhalte';
        return this.validatedItems(staticPipelineItems);
      }

      return this.liveIngestedItems;
    })().finally(() => {
      this.activeRefreshPromise = null;
    });

    return this.activeRefreshPromise;
  }

  /**
   * Interleaves items across publishers/domains so a single source never clumps consecutively.
   */
  private static interleaveByDomain(items: FeedItem[]): FeedItem[] {
    if (items.length <= 2) return items;

    const buckets = new Map<string, FeedItem[]>();
    for (const item of items) {
      const domain = (item.sourceDomain || item.sourceBroadcasterName || item.sourceReferences[0]?.publisher || 'unknown')
        .toLowerCase()
        .replace(/^www\./, '');
      if (!buckets.has(domain)) {
        buckets.set(domain, []);
      }
      buckets.get(domain)!.push(item);
    }

    const result: FeedItem[] = [];
    const domainKeys = Array.from(buckets.keys());
    let added = true;

    while (added) {
      added = false;
      for (const key of domainKeys) {
        const list = buckets.get(key)!;
        if (list.length > 0) {
          result.push(list.shift()!);
          added = true;
        }
      }
    }

    return result;
  }

  /**
   * Scores an item for the 7-Day Rolling Quality Window so substantive essays,
   * studies, and deep journalism from the last 7 days outrank thin minute-old wire noise.
   */
  public static computeRollingWindowQualityScore(
    item: FeedItem,
    windowMode: '7d_quality' | '48h_fresh' | 'chronological' = '7d_quality',
    nowMs: number = Date.now()
  ): number {
    const pubMs = new Date(item.publishedAt).getTime() || nowMs;
    const ageHours = Math.max(0, (nowMs - pubMs) / (1000 * 60 * 60));

    if (windowMode === 'chronological') {
      return pubMs;
    }

    let score = 0;

    if (windowMode === '48h_fresh') {
      if (ageHours <= 48) {
        score += 65 - (ageHours / 48) * 20;
      } else if (ageHours <= 168) {
        score += 25 - ((ageHours - 48) / 120) * 15;
      } else {
        score += 5;
      }
    } else {
      // '7d_quality': 7-Day Rolling Quality Window (168 hours)
      // Treats the entire past 7 days as an active quality pool rather than rewarding raw minute-by-minute recency
      if (ageHours <= 168) {
        score += 50;
        // Sweet spot: 3 hours to 120 hours (5 days) old where full articles & discussions have matured
        if (ageHours >= 2 && ageHours <= 120) {
          score += 12;
        }
      } else if (ageHours <= 336) {
        score += 22;
      } else {
        score += 8;
      }
    }

    // Substance & Depth signals
    const words = item.wordCount || item.feedText.split(/\s+/).length;
    if (words >= 220) score += 20;
    else if (words >= 120) score += 14;
    else if (words < 45 && !item.externalCommunityScore?.points) score -= 18;

    if (item.feedText && item.feedText.length >= 160) score += 10;
    if (item.evidenceTier === 'multiple_sources' || item.evidenceTier === 'permitted_full_text') score += 14;
    if (item.sourceTrustLevel === 'peer_reviewed') score += 16;
    else if (item.sourceTrustLevel === 'public_broadcaster') score += 12;

    const hnPoints = item.externalCommunityScore?.points;
    if (typeof hnPoints === 'number' && hnPoints >= 40) {
      score += Math.min(16, Math.round(Math.log10(hnPoints) * 6));
    }

    if (item.format === 'long_invitation' || item.format === 'surprising_connection' || item.format === 'perspective_disagreement') {
      score += 8;
    }

    return score;
  }

  /**
   * Returns a 7-day quality-ranked, domain-interleaved stream of live news & research items.
   * Explicitly excludes artworks (`art_showcase` / `museum_collection`) from Live News.
   */
  public static async getLiveStream(options?: {
    category?: NewsHubFilterCategory;
    query?: string;
    limit?: number;
    forceRefresh?: boolean;
    windowMode?: '7d_quality' | '48h_fresh' | 'chronological';
    topic?: TopicTag;
  }): Promise<FeedItem[]> {
    const category = options?.category || 'all';
    const query = (options?.query || '').toLowerCase().trim();
    const limit = options?.limit || 80;
    const windowMode = options?.windowMode || '7d_quality';

    const liveItems = await this.refreshLiveFeeds(Boolean(options?.forceRefresh));

    let disabledDomains: string[] = [];
    let disabledNames: string[] = [];
    try {
      disabledDomains = await defaultSourceRepository.getDisabledDomains();
      disabledNames = await defaultSourceRepository.getDisabledNames();
    } catch {
      disabledDomains = [];
      disabledNames = [];
    }

    const refreshedStatic = this.validatedItems(staticPipelineItems);
    const combined = liveItems.length > 0 ? liveItems : refreshedStatic;

    const seen = new Set<string>();
    let unique = combined.filter(item => {
      // Artworks, philosophy vault and museum showcases are NOT live news!
      if (
        item.format === 'art_showcase' ||
        item.primaryTopic === 'art_aesthetics' ||
        item.sourceTrustLevel === 'museum_collection' ||
        item.isEvergreenGem
      ) {
        return false;
      }

      // Filter out disabled sources
      if (disabledDomains.length > 0 || disabledNames.length > 0) {
        const domain = (item.sourceDomain || '').toLowerCase();
        const publisher = (item.sourceReferences?.[0]?.publisher || '').toLowerCase();
        const broadcaster = (item.sourceBroadcasterName || '').toLowerCase();
        const isDomainDisabled = disabledDomains.some(d => domain.includes(d) || publisher.includes(d) || broadcaster.includes(d));
        const isNameDisabled = disabledNames.some(n => {
          const cleanName = n.split('(')[0].trim().toLowerCase();
          return cleanName.length > 2 && (publisher.includes(cleanName) || broadcaster.includes(cleanName) || domain.includes(cleanName));
        });
        if (isDomainDisabled || isNameDisabled) {
          return false;
        }
      }

      const key = item.canonicalUrl || item.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (options?.topic) {
      unique = unique.filter(
        item => item.primaryTopic === options.topic || item.topics.includes(options.topic!)
      );
    }

    const nowMs = Date.now();

    if (windowMode === 'chronological' || windowMode === '48h_fresh') {
      // STRICT CHRONOLOGICAL: No domain-interleaving; newest publication time stays #1!
      const maxAgeHours = windowMode === '48h_fresh' ? 48 : 24;
      let recent = unique.filter(item => {
        const pubMs = new Date(item.publishedAt).getTime();
        if (!pubMs || isNaN(pubMs)) return false;
        const ageHours = (nowMs - pubMs) / (1000 * 60 * 60);
        return ageHours >= -0.5 && ageHours <= maxAgeHours;
      });

      // When the 24h window has 0 items (e.g. public snapshot is 27h+ old), gracefully expand to 48h
      if (recent.length === 0 && maxAgeHours < 48) {
        recent = unique.filter(item => {
          const pubMs = new Date(item.publishedAt).getTime();
          if (!pubMs || isNaN(pubMs)) return false;
          const ageHours = (nowMs - pubMs) / (1000 * 60 * 60);
          return ageHours >= -0.5 && ageHours <= 48;
        });
      }

      // If still empty, fall back to recent valid items so the ticker never shows an empty void
      unique = recent.length > 0 ? recent : unique.slice(0, 30);

      unique.sort((a, b) => {
        const timeA = new Date(a.publishedAt).getTime() || 0;
        const timeB = new Date(b.publishedAt).getTime() || 0;
        return timeB - timeA;
      });
    } else {
      // 7d_quality mode: Quality score + publisher diversity interleave
      unique.sort((a, b) => {
        const scoreA = this.computeRollingWindowQualityScore(a, windowMode, nowMs);
        const scoreB = this.computeRollingWindowQualityScore(b, windowMode, nowMs);
        if (scoreB !== scoreA) return scoreB - scoreA;
        const timeA = new Date(a.publishedAt).getTime() || 0;
        const timeB = new Date(b.publishedAt).getTime() || 0;
        return timeB - timeA;
      });
      unique = this.interleaveByDomain(unique);
    }

    if (category !== 'all') {
      unique = unique.filter(item => {
        if (category === 'oerr') {
          const pub = (item.sourceReferences?.[0]?.publisher || '').toLowerCase();
          const dom = (item.sourceDomain || '').toLowerCase();
          return pub.includes('tagesschau') ||
                 pub.includes('deutschlandfunk') ||
                 pub.includes('zdf') ||
                 dom.includes('tagesschau') ||
                 dom.includes('deutschlandfunk') ||
                 dom.includes('zdf');
        }
        if (category === 'tech') {
          return item.primaryTopic === 'ai_apple' || item.topics.includes('ai_apple');
        }
        if (category === 'science') {
          return item.primaryTopic === 'science_society' || item.primaryTopic === 'health_biohacking';
        }
        if (category === 'didactic') {
          return item.isTeachingRelated || item.primaryTopic === 'german_didactics' || item.topics.includes('german_didactics');
        }
        if (category === 'culture') {
          return item.primaryTopic === 'philosophy_ethics' ||
                 item.primaryTopic === 'book_mastery' ||
                 item.primaryTopic === 'sound_synthesis' ||
                 item.primaryTopic === 'contemplation_mind';
        }
        return true;
      });
    }

    if (query.length > 0) {
      unique = unique.filter(item =>
        item.title.toLowerCase().includes(query) ||
        item.subtitle.toLowerCase().includes(query) ||
        item.feedText.toLowerCase().includes(query) ||
        item.topics.some(t => t.toLowerCase().includes(query)) ||
        (item.sourceBroadcasterName && item.sourceBroadcasterName.toLowerCase().includes(query)) ||
        (item.sourceReferences[0]?.publisher && item.sourceReferences[0].publisher.toLowerCase().includes(query))
      );
    }

    return unique.slice(0, limit).map(item => enrichItemWithInstantResearch(item));
  }

  /**
   * Returns timeless Evergreen Classics & Internet Gems.
   */
  public static getEvergreenClassics(): FeedItem[] {
    return EVERGREEN_INTERNET_CLASSICS.map(i => enrichItemWithInstantResearch(this.sanitizeProvenanceItem(i)));
  }

  /**
   * Transparent provenance status for the News Hub header.
   */
  public static getNewsStatusInfo(): NewsStatusInfo {
    const now = Date.now();
    const ageDirectMs = now - this.lastDirectFetchTimestamp;
    const ageAttemptMs = now - this.lastFetchTimestamp;
    const totalAttempted = 3; // Tagesschau, HN, Wikipedia (+ Snapshot)

    let fetchStatus: 'live' | 'snapshot' | 'cached' | 'offline' = 'live';
    let statusLabel = '';

    if (this.reachableLiveSources.size > 0 && ageDirectMs < this.CACHE_TTL_MS) {
      fetchStatus = 'live';
      const mins = Math.max(0, Math.round(ageDirectMs / 60000));
      statusLabel = mins === 0
        ? `Live geprüft · ${this.reachableLiveSources.size} Direktquellen aktiv`
        : `Vor ${mins} Min. live geprüft · ${this.reachableLiveSources.size} Direktquellen aktiv`;
    } else if (this.snapshotStatus === 'live_snapshot' || this.snapshotStatus === 'stale_snapshot' || this.snapshotStatus === 'cached_snapshot') {
      fetchStatus = 'snapshot';
      statusLabel = this.snapshotStatus === 'live_snapshot'
        ? `Gespeicherter Stand (Snapshot) · ${this.lastFormattedUpdate}`
        : `Älterer Stand (Snapshot) · ${this.lastFormattedUpdate}`;
    } else if (this.liveIngestedItems.length > 0 && ageAttemptMs < this.CACHE_TTL_MS * 4) {
      fetchStatus = 'cached';
      const mins = Math.max(1, Math.round(ageAttemptMs / 60000));
      statusLabel = `Aus Zwischenspeicher · Zuletzt vor ${mins} Min. geprüft`;
    } else {
      fetchStatus = 'offline';
      statusLabel = 'Offline · Gespeicherte Inhalte';
    }

    const lastTime = this.lastFetchTimestamp > 0
      ? new Date(this.lastFetchTimestamp).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
      : 'Noch nicht geprüft';

    return {
      lastFetchTimeFormatted: lastTime,
      fetchStatus,
      totalItems: this.liveIngestedItems.length,
      snapshotAgeLabel: this.lastFormattedUpdate,
      reachableSourcesCount: this.reachableLiveSources.size,
      totalSourcesCount: totalAttempted,
      statusLabel
    };
  }

  public static getOlderAvailableCount(currentCount: number): number {
    const total = this.liveIngestedItems.length + staticPipelineItems.length;
    return Math.max(0, total - currentCount);
  }

  public static getLastFetchTimestamp(): number {
    return this.lastFetchTimestamp;
  }
}

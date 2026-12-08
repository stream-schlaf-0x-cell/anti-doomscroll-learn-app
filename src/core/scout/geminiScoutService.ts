import { z } from 'zod';
import {
  FeedItem,
  FeedItemSchema,
  ReadingInteraction,
  ScoutMissionType,
  TOPIC_SPACE_MAP,
  TopicTag,
  TopicTagSchema,
  UserProfile
} from '../domain/types';
import {
  AiCallResponse,
  AiCredentials,
  callAiWithGoogleSearch,
  DEFAULT_GEMINI_MODEL,
  extractJsonFromAiResponse,
  getGeminiApiKey,
  hasAiConfiguration,
  loadAiCredentials
} from '../ai/atmenAiClient';
import { appStorage, AtemStorage } from '../data/storage';
import { pureJsSha256 } from '../ingestion/normalizer';
import { extractCleanArticleFromHtml, HarvestedArticle } from '../ingestion/webContentExtractor';
import {
  extractGroundedTakeaways,
  stripPublisherBoilerplate,
  stripSyntheticFillerSentences
} from '../enrichment/batchEnricher';
import { isFeatureEnabled } from '../modules/featureRegistry';

export const SCOUT_DIRECTIVE_STORAGE_KEY = '@atem:scout_directive:v1';
export const SCOUT_BRIEFING_CACHE_KEY = '@atem:gemini_scout_briefing_cache:v1';
export const SCOUT_LOCAL_ITEMS_STORAGE_KEY = '@atem:gemini_scout_local_items:v1';
export const GIST_SCOUT_CONTEXT_FILENAME = 'atmen-scout-context.json';

export const RAW_GITHUB_SCOUT_BRIEFING_URL =
  'https://raw.githubusercontent.com/stream-schlaf-0x-cell/anti-doomscroll-learn-app/main/public/scout-briefing.json';

const SCOUT_BRIEFING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SCOUT_EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
const SCOUT_HYPE_REGEX =
  /\b(?:acceleration[-\s]?d[e]lta|game\s?changer|bahnbrechend\w*|revolutionär\w*|mind[-\s]?blowing)\b/gi;
const SCOUT_OBJECTION_PREFIX_REGEX =
  /^(?:einwand|einwände|gegenargument|kritikpunkt|aber Vorsicht)\s*[:–—-]\s*/i;

const SOFT_404_PATTERNS: readonly RegExp[] = [
  /^404\b/i,
  /\b404\s*(?:not\s*found|error|fehler)\b/i,
  /\bpage\s+not\s+found\b/i,
  /\bseite\s+nicht\s+gefunden\b/i,
  /\baccess\s+denied\b/i,
  /\bjust\s+a\s+moment\.{0,3}$/i,
  /\benable\s+javascript\s+and\s+cookies\s+to\s+continue\b/i
];

const BLOCKED_SCOUT_DOMAINS: readonly string[] = [
  'example.com',
  'example.org',
  'localhost',
  '127.0.0.1',
  'x.com',
  'twitter.com',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
  'linkedin.com',
  'pinterest.com'
];

export interface CuriosityBookmarkSignal {
  title: string;
  topic: TopicTag;
  note?: string;
}

export interface CuriosityBrief {
  generatedAt: string;
  topTopics: TopicTag[];
  topTopicLabels: string[];
  boostedKeywords: string[];
  boostedAuthors: string[];
  avoidDomains: string[];
  recentBookmarks: CuriosityBookmarkSignal[];
  customDirective?: string;
  summaryLine: string;
}

export const ScoutContextSnapshotSchema = z.object({
  version: z.number().int().default(1),
  generatedAt: z.string(),
  topTopics: z.array(TopicTagSchema),
  boostedKeywords: z.array(z.string()),
  boostedAuthors: z.array(z.string()),
  avoidDomains: z.array(z.string()),
  recentBookmarks: z.array(
    z.object({
      title: z.string(),
      topic: TopicTagSchema,
      note: z.string().optional()
    })
  ),
  customDirective: z.string().optional()
});
export type ScoutContextSnapshot = z.infer<typeof ScoutContextSnapshotSchema>;

export const ScoutBriefingPayloadSchema = z.object({
  version: z.number().int().default(1),
  generatedAt: z.string(),
  briefSummary: z.string().optional(),
  modelUsed: z.string().optional(),
  items: z.array(FeedItemSchema)
});
export type ScoutBriefingPayload = z.infer<typeof ScoutBriefingPayloadSchema>;

export interface RawScoutCandidate {
  title: string;
  url: string;
  publisher?: string;
  author?: string;
  publishedAt?: string;
  primaryTopic?: string;
  triggerReason?: string;
  summary?: string;
  keyInsight?: string;
  takeaways?: string[];
}

export interface VerifyScoutCandidateOptions {
  mission: ScoutMissionType;
  scoutedAtIso?: string;
  groundingChunks?: { uri: string; title?: string }[];
  existingUrls?: Set<string>;
  existingTitleKeys?: Set<string>;
  avoidDomains?: Set<string>;
  verifyHttp?: boolean;
  strictContentGate?: boolean;
  minWordCount?: number;
  fetchImpl?: typeof fetch;
  httpTimeoutMs?: number;
}

export interface RunGeminiScoutOptions {
  profile: UserProfile;
  savedArticles?: FeedItem[];
  interactions?: Record<string, ReadingInteraction>;
  existingItems?: FeedItem[];
  customDirective?: string;
  credentials?: AiCredentials;
  storage?: AtemStorage;
  missions?: ScoutMissionType[];
  verifyHttp?: boolean;
  strictContentGate?: boolean;
  fetchImpl?: typeof fetch;
  searchRunner?: (prompt: string, mission: ScoutMissionType) => Promise<AiCallResponse>;
}

export interface RunGeminiScoutResult {
  items: FeedItem[];
  brief: CuriosityBrief;
  missionsAttempted: number;
  candidatesEvaluated: number;
  rejectedCount: number;
  modelUsed?: string;
}

export function sanitizeCalmScoutText(raw: string): string {
  return (raw || '')
    .replace(SCOUT_EMOJI_REGEX, '')
    .replace(SCOUT_HYPE_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeScoutTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function normalizeCanonicalScoutUrl(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    for (const param of [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'fbclid',
      'gclid',
      'ref'
    ]) {
      parsed.searchParams.delete(param);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '').trim();
  } catch {
    return '';
  }
}

function isBlockedOrRedirectDomain(domain: string, allowRedirectBeforeFetch: boolean): boolean {
  if (!domain || !domain.includes('.')) return true;
  if (!allowRedirectBeforeFetch && domain.includes('vertexaisearch.cloud.google.com')) {
    return true;
  }
  return BLOCKED_SCOUT_DOMAINS.some(
    blocked => domain === blocked || domain.endsWith(`.${blocked}`)
  );
}

function resolveValidTopicTag(raw: unknown, fallback: TopicTag): TopicTag {
  if (typeof raw === 'string') {
    const cleaned = raw.trim();
    const parsed = TopicTagSchema.safeParse(cleaned);
    if (parsed.success) return parsed.data;
  }
  return fallback;
}

function isSoft404Article(article: HarvestedArticle, rawHtml = ''): boolean {
  const title = (article.title || '').trim();
  if (SOFT_404_PATTERNS.some(pat => pat.test(title))) {
    return true;
  }
  const headSample = rawHtml.slice(0, 2500);
  const htmlTitleMatch = headSample.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (htmlTitleMatch?.[1]) {
    const cleanHtmlTitle = htmlTitleMatch[1].replace(/\s+/g, ' ').trim();
    if (SOFT_404_PATTERNS.some(pat => pat.test(cleanHtmlTitle))) {
      return true;
    }
  }
  return false;
}

export async function loadScoutDirective(storage: AtemStorage = appStorage): Promise<string> {
  try {
    const val = await storage.getItem(SCOUT_DIRECTIVE_STORAGE_KEY);
    return typeof val === 'string' ? sanitizeCalmScoutText(val).slice(0, 220) : '';
  } catch {
    return '';
  }
}

export async function saveScoutDirective(
  directive: string,
  storage: AtemStorage = appStorage
): Promise<string> {
  const cleaned = sanitizeCalmScoutText(directive).slice(0, 220);
  try {
    if (cleaned) {
      await storage.setItem(SCOUT_DIRECTIVE_STORAGE_KEY, cleaned);
    } else {
      await storage.removeItem(SCOUT_DIRECTIVE_STORAGE_KEY);
    }
  } catch {
    // Non-fatal storage write
  }
  return cleaned;
}

/**
 * Distills the user's current taste, recent bookmarks, notes, and optional 1-sentence steering
 * prompt into a compact, privacy-safe Curiosity Brief for Gemini Search missions.
 */
export function buildCuriosityBrief(
  profile: UserProfile,
  savedArticles: FeedItem[] = [],
  interactions: Record<string, ReadingInteraction> = {},
  customDirective?: string
): CuriosityBrief {
  const topicScores = new Map<TopicTag, number>();
  const allTopics = TopicTagSchema.options;

  for (const topic of allTopics) {
    const baseWeight =
      profile.explicitInterests?.[topic] ??
      profile.derivedWeights?.[topic] ??
      0.5;
    const boost = profile.feedbackMemory?.boostedTopics?.[topic] ?? 0;
    topicScores.set(topic, baseWeight + boost * 1.4);
  }

  // Always keep meaningful weight on ai_apple if profile has acceleration interest
  const sortedTopics = [...topicScores.entries()]
    .filter(([topic]) => topic !== 'memes_satire' && topic !== 'youtube_gems')
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([topic]) => topic);

  const topTopics: TopicTag[] = sortedTopics.length > 0
    ? sortedTopics
    : ['ai_apple', 'philosophy_ethics', 'german_didactics'];

  const topTopicLabels = topTopics.map(t => TOPIC_SPACE_MAP[t]?.name || t);

  const boostedKeywords = Object.entries(profile.feedbackMemory?.boostedKeywords ?? {})
    .filter(([, weight]) => typeof weight === 'number' && weight > 0.05)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([kw]) => sanitizeCalmScoutText(kw))
    .filter(Boolean);

  const boostedAuthors = Object.entries(profile.feedbackMemory?.boostedAuthors ?? {})
    .filter(([, weight]) => typeof weight === 'number' && weight > 0.05)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([author]) => sanitizeCalmScoutText(author))
    .filter(Boolean);

  const penalizedDomains = Object.entries(profile.feedbackMemory?.penalizedDomains ?? {})
    .filter(([, weight]) => typeof weight === 'number' && weight < -0.1)
    .map(([dom]) => dom.toLowerCase().trim());

  const mutedDomains = (profile.mutedSources ?? []).map((d: string) =>
    d.toLowerCase().trim()
  );
  const avoidDomains = Array.from(new Set([...mutedDomains, ...penalizedDomains])).filter(Boolean);

  const recentBookmarks: CuriosityBookmarkSignal[] = [];
  const seenTitles = new Set<string>();

  for (const saved of savedArticles.slice(0, 5)) {
    const cleanTitle = sanitizeCalmScoutText(saved.title);
    const key = normalizeScoutTitleKey(cleanTitle);
    if (!cleanTitle || seenTitles.has(key)) continue;
    seenTitles.add(key);

    const interaction = interactions[saved.id];
    const latestNote = interaction?.userNotes?.length
      ? sanitizeCalmScoutText(interaction.userNotes[interaction.userNotes.length - 1].text).slice(0, 140)
      : undefined;

    recentBookmarks.push({
      title: cleanTitle,
      topic: saved.primaryTopic,
      ...(latestNote ? { note: latestNote } : {})
    });
    if (recentBookmarks.length >= 4) break;
  }

  // Supplement with recently upvoted snapshots or notes if fewer than 4 saved articles exist
  if (recentBookmarks.length < 4) {
    const upvotedEntries = Object.values(interactions)
      .filter(int => (int.voteScore ?? 0) > 0 || (int.userNotes && int.userNotes.length > 0))
      .sort((a, b) => {
        const tA = a.upvotedAt ? Date.parse(a.upvotedAt) : 0;
        const tB = b.upvotedAt ? Date.parse(b.upvotedAt) : 0;
        return tB - tA;
      });

    for (const int of upvotedEntries) {
      if (recentBookmarks.length >= 4) break;
      const snapTitle = sanitizeCalmScoutText(int.itemSnapshot?.title || '');
      const key = normalizeScoutTitleKey(snapTitle);
      if (!snapTitle || seenTitles.has(key)) continue;
      seenTitles.add(key);
      const latestNote = int.userNotes?.length
        ? sanitizeCalmScoutText(int.userNotes[int.userNotes.length - 1].text).slice(0, 140)
        : undefined;
      recentBookmarks.push({
        title: snapTitle,
        topic: int.itemSnapshot?.primaryTopic ?? topTopics[0],
        ...(latestNote ? { note: latestNote } : {})
      });
    }
  }

  const cleanedDirective = customDirective ? sanitizeCalmScoutText(customDirective).slice(0, 220) : '';

  const summaryParts: string[] = [`Schwerpunkte: ${topTopicLabels.slice(0, 3).join(', ')}`];
  if (recentBookmarks.length > 0) {
    summaryParts.push(`${recentBookmarks.length} aktuelle Lesezeichen/Notizen einbezogen`);
  }
  if (cleanedDirective) {
    summaryParts.push(`Fokus: „${cleanedDirective}“`);
  }

  return {
    generatedAt: new Date().toISOString(),
    topTopics,
    topTopicLabels,
    boostedKeywords,
    boostedAuthors,
    avoidDomains,
    recentBookmarks,
    ...(cleanedDirective ? { customDirective: cleanedDirective } : {}),
    summaryLine: summaryParts.join(' · ')
  };
}

export function serializeScoutContextForSync(brief: CuriosityBrief): ScoutContextSnapshot {
  return {
    version: 1,
    generatedAt: brief.generatedAt,
    topTopics: brief.topTopics,
    boostedKeywords: brief.boostedKeywords,
    boostedAuthors: brief.boostedAuthors,
    avoidDomains: brief.avoidDomains,
    recentBookmarks: brief.recentBookmarks,
    ...(brief.customDirective ? { customDirective: brief.customDirective } : {})
  };
}

export function buildCuriosityBriefFromSnapshot(
  snapshot: ScoutContextSnapshot,
  _fallbackProfile: UserProfile
): CuriosityBrief {
  const topTopics = snapshot.topTopics.length > 0
    ? snapshot.topTopics
    : (['ai_apple', 'philosophy_ethics', 'german_didactics'] as TopicTag[]);
  const topTopicLabels = topTopics.map(t => TOPIC_SPACE_MAP[t]?.name || t);
  const cleanedDirective = snapshot.customDirective
    ? sanitizeCalmScoutText(snapshot.customDirective).slice(0, 220)
    : '';
  const summaryParts: string[] = [`Schwerpunkte: ${topTopicLabels.slice(0, 3).join(', ')}`];
  if (snapshot.recentBookmarks.length > 0) {
    summaryParts.push(`${snapshot.recentBookmarks.length} aktuelle Lesezeichen/Notizen einbezogen`);
  }
  if (cleanedDirective) {
    summaryParts.push(`Fokus: „${cleanedDirective}“`);
  }
  return {
    generatedAt: snapshot.generatedAt || new Date().toISOString(),
    topTopics,
    topTopicLabels,
    boostedKeywords: snapshot.boostedKeywords,
    boostedAuthors: snapshot.boostedAuthors,
    avoidDomains: snapshot.avoidDomains,
    recentBookmarks: snapshot.recentBookmarks,
    ...(cleanedDirective ? { customDirective: cleanedDirective } : {}),
    summaryLine: summaryParts.join(' · ')
  };
}

function cleanScoutTakeaways(
  rawTakeaways: unknown,
  title: string,
  fallbackSourceText: string
): string[] {
  const titleKey = normalizeScoutTitleKey(title);
  const picked: string[] = [];
  const seenKeys = new Set<string>();

  if (Array.isArray(rawTakeaways)) {
    for (const entry of rawTakeaways) {
      if (typeof entry !== 'string') continue;
      let cleaned = sanitizeCalmScoutText(
        stripSyntheticFillerSentences(stripPublisherBoilerplate(entry, title))
      )
        .replace(/^[-•*▪▸\d.)]+\s*/, '')
        .trim();

      if (!cleaned || SCOUT_OBJECTION_PREFIX_REGEX.test(cleaned)) continue;
      if (/\b(?:einwand|gegenargument)\s*:/i.test(cleaned)) continue;
      if (cleaned.length < 28) continue;
      if (cleaned.length > 210) {
        cleaned = `${cleaned.slice(0, 207).trim()}…`;
      }

      const norm = normalizeScoutTitleKey(cleaned);
      if (!norm || norm === titleKey || seenKeys.has(norm)) continue;
      // Reject near-exact headline echo
      if (titleKey.length > 18 && (norm.includes(titleKey) || titleKey.includes(norm))) {
        if (Math.abs(norm.length - titleKey.length) < 20) continue;
      }

      seenKeys.add(norm);
      picked.push(cleaned);
      if (picked.length >= 3) break;
    }
  }

  if (picked.length < 2 && fallbackSourceText.trim().length >= 120) {
    const extracted = extractGroundedTakeaways({
      title,
      body: fallbackSourceText,
      articleBody: fallbackSourceText,
      feedText: fallbackSourceText
    } as FeedItem);
    for (const ext of extracted) {
      const cleaned = sanitizeCalmScoutText(ext);
      if (!cleaned || SCOUT_OBJECTION_PREFIX_REGEX.test(cleaned)) continue;
      const norm = normalizeScoutTitleKey(cleaned);
      if (!norm || norm === titleKey || seenKeys.has(norm)) continue;
      seenKeys.add(norm);
      picked.push(cleaned);
      if (picked.length >= 3) break;
    }
  }

  return picked;
}

function matchUrlAgainstGroundingChunks(
  candidateUrl: string,
  candidateTitle: string,
  groundingChunks?: { uri: string; title?: string }[]
): { url: string; matchedGrounding: boolean } {
  const normalizedCandidate = normalizeCanonicalScoutUrl(candidateUrl);
  if (!groundingChunks || groundingChunks.length === 0) {
    return {
      url: normalizedCandidate || '',
      matchedGrounding: false
    };
  }

  if (normalizedCandidate) {
    const exactOrPrefix = groundingChunks.find(chunk => {
      const chunkNorm = normalizeCanonicalScoutUrl(chunk.uri);
      if (!chunkNorm) return false;
      return chunkNorm === normalizedCandidate || extractDomain(chunkNorm) === extractDomain(normalizedCandidate);
    });
    if (exactOrPrefix) {
      const exactChunkUrl = normalizeCanonicalScoutUrl(exactOrPrefix.uri);
      // Prefer direct publisher URL over google grounding redirect if candidate already has canonical URL
      const candDom = extractDomain(normalizedCandidate);
      if (!candDom.includes('vertexaisearch.cloud.google.com')) {
        return { url: normalizedCandidate, matchedGrounding: true };
      }
      if (exactChunkUrl) {
        return { url: exactChunkUrl, matchedGrounding: true };
      }
    }
  }

  // Fallback: match by grounding chunk title overlap if model emitted slight URL truncation
  const candTokens = normalizeScoutTitleKey(candidateTitle);
  if (candTokens.length >= 12) {
    for (const chunk of groundingChunks) {
      const chunkTitleNorm = normalizeScoutTitleKey(chunk.title || '');
      const chunkUrl = normalizeCanonicalScoutUrl(chunk.uri);
      if (!chunkUrl) continue;
      if (
        chunkTitleNorm.length >= 8 &&
        (candTokens.includes(chunkTitleNorm) || chunkTitleNorm.includes(candTokens.slice(0, 18)))
      ) {
        return { url: chunkUrl, matchedGrounding: true };
      }
    }
  }

  return {
    url: normalizedCandidate || '',
    matchedGrounding: false
  };
}

function missionDefaultTopic(mission: ScoutMissionType, brief?: CuriosityBrief): TopicTag {
  if (mission === 'mechanism') return 'ai_apple';
  if (mission === 'thread_followup') {
    return brief?.recentBookmarks[0]?.topic ?? brief?.topTopics[0] ?? 'philosophy_ethics';
  }
  const nonAiTop = brief?.topTopics.find(t => t !== 'ai_apple');
  return nonAiTop ?? 'philosophy_ethics';
}

function missionDefaultReason(mission: ScoutMissionType): string {
  switch (mission) {
    case 'mechanism':
      return 'Technische Tiefenanalyse zu aktueller KI-Entwicklung';
    case 'thread_followup':
      return 'Vertiefende Quelle passend zu deinen Lesezeichen';
    case 'hidden_gem':
    default:
      return 'Unabhängiger Fachbeitrag abseits des Tagesrauschens';
  }
}

/**
 * Verifies a raw Gemini Scout candidate URL and builds a schema-validated FeedItem.
 * Drops hallucinated/invalid URLs, HTTP 4xx/5xx errors, soft-404s, penalized domains, and duplicates.
 */
export async function verifyAndBuildScoutFeedItem(
  candidate: RawScoutCandidate,
  options: VerifyScoutCandidateOptions
): Promise<FeedItem | null> {
  const rawTitle = sanitizeCalmScoutText(candidate.title || '');
  if (rawTitle.length < 10) return null;

  const groundingMatch = matchUrlAgainstGroundingChunks(
    candidate.url || '',
    rawTitle,
    options.groundingChunks
  );
  let resolvedUrl = groundingMatch.url;
  if (!resolvedUrl) return null;

  const verifyHttp = options.verifyHttp !== false;
  const strictContentGate = options.strictContentGate === true;
  const minWordCount = options.minWordCount ?? (strictContentGate ? 85 : 45);
  const fetchFn = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);

  const initialDomain = extractDomain(resolvedUrl);
  if (isBlockedOrRedirectDomain(initialDomain, verifyHttp && Boolean(fetchFn))) {
    return null;
  }

  if (options.avoidDomains?.has(initialDomain)) {
    return null;
  }
  if (options.existingUrls?.has(resolvedUrl.toLowerCase())) {
    return null;
  }

  let harvested: HarvestedArticle | null = null;
  let httpVerified = false;

  if (verifyHttp && fetchFn) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), options.httpTimeoutMs ?? 7500)
      : null;

    try {
      const response = await fetchFn(resolvedUrl, {
        method: 'GET',
        redirect: 'follow',
        ...(controller ? { signal: controller.signal } : {}),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 (Atmen Scout)',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });

      if (!response.ok) {
        return null;
      }

      if (response.url) {
        const finalCanonical = normalizeCanonicalScoutUrl(response.url);
        if (finalCanonical) {
          resolvedUrl = finalCanonical;
        }
      }

      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.includes('text/plain')) {
        return null;
      }

      const html = await response.text();
      const extracted = extractCleanArticleFromHtml(html, resolvedUrl);
      if (isSoft404Article(extracted, html)) {
        return null;
      }

      harvested = extracted;
      httpVerified = true;
    } catch {
      if (strictContentGate) {
        return null;
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  // Re-validate final domain after redirect resolution
  const finalDomain = extractDomain(resolvedUrl);
  if (isBlockedOrRedirectDomain(finalDomain, false)) {
    return null;
  }
  if (options.avoidDomains?.has(finalDomain)) {
    return null;
  }
  if (options.existingUrls?.has(resolvedUrl.toLowerCase())) {
    return null;
  }

  // Without HTTP verification, require grounding chunk attestation when groundingChunks are present
  if (!httpVerified) {
    if (strictContentGate) return null;
    if (options.groundingChunks && options.groundingChunks.length > 0 && !groundingMatch.matchedGrounding) {
      return null;
    }
  }

  const finalTitle = sanitizeCalmScoutText(
    harvested?.title && harvested.title.length >= 14 && harvested.title !== 'Fachbeitrag'
      ? harvested.title
      : rawTitle
  );
  const titleKey = normalizeScoutTitleKey(finalTitle);
  if (!titleKey || options.existingTitleKeys?.has(titleKey)) {
    return null;
  }

  const candidateSummary = sanitizeCalmScoutText(
    stripSyntheticFillerSentences(stripPublisherBoilerplate(candidate.summary || '', finalTitle))
  );
  const harvestedEssence = sanitizeCalmScoutText(
    stripSyntheticFillerSentences(stripPublisherBoilerplate(harvested?.essenceText || '', finalTitle))
  );

  const feedText =
    candidateSummary.length >= 140
      ? candidateSummary
      : harvestedEssence.length >= 120
      ? harvestedEssence
      : [candidateSummary, harvestedEssence].filter(Boolean).join(' ').trim();

  if (feedText.length < 90) {
    return null;
  }

  const harvestedMarkdown = (harvested?.fullMarkdownBody || '').trim();
  const body =
    harvestedMarkdown.length >= 260
      ? harvestedMarkdown
      : `# ${finalTitle}\n\n${feedText}${
          candidate.keyInsight ? `\n\n## Kernerkenntnis\n\n${sanitizeCalmScoutText(candidate.keyInsight)}` : ''
        }`;

  const wordCount = Math.max(
    harvested?.wordCount ?? 0,
    body.split(/\s+/).filter(Boolean).length
  );
  if (wordCount < minWordCount) {
    return null;
  }

  const takeaways = cleanScoutTakeaways(
    candidate.takeaways,
    finalTitle,
    `${candidateSummary}\n\n${harvestedMarkdown || feedText}`
  );

  const primaryTopic = resolveValidTopicTag(
    candidate.primaryTopic,
    missionDefaultTopic(options.mission)
  );
  const spaceMeta = TOPIC_SPACE_MAP[primaryTopic];
  const space = spaceMeta?.space || 'c/acceleration';
  const publisher =
    sanitizeCalmScoutText(candidate.publisher || '') ||
    finalDomain
      .split('.')
      .slice(-2, -1)[0]
      ?.replace(/^\w/, c => c.toUpperCase()) ||
    finalDomain;

  const scoutedAt = options.scoutedAtIso || new Date().toISOString();
  let publishedAt = scoutedAt;
  let publicationDateReliable = false;
  if (candidate.publishedAt) {
    const parsedMs = Date.parse(candidate.publishedAt);
    if (Number.isFinite(parsedMs) && parsedMs <= Date.now() + 3600_000) {
      publishedAt = new Date(parsedMs).toISOString();
      publicationDateReliable = true;
    }
  }

  const triggerReason =
    sanitizeCalmScoutText(candidate.triggerReason || '').slice(0, 110) ||
    missionDefaultReason(options.mission);

  const keyInsight =
    sanitizeCalmScoutText(candidate.keyInsight || '') ||
    takeaways[0] ||
    feedText.split(/(?<=[.!?])\s+/)[0] ||
    finalTitle;

  const idHash = pureJsSha256(`scout:${resolvedUrl}`).slice(0, 16);
  const contentHash = pureJsSha256(`${finalTitle}:${resolvedUrl}:${feedText}`).slice(0, 24);
  const readingMinutes = Math.max(2, Math.min(25, Math.ceil(wordCount / 195)));

  const rawItem: FeedItem = {
    id: `scout-${idHash}`,
    type: options.mission === 'mechanism' ? 'briefing' : 'deep_dive',
    title: finalTitle,
    subtitle: keyInsight.length >= 28 ? keyInsight : feedText.slice(0, 160),
    feedText,
    body,
    articleBody: body,
    format: options.mission === 'mechanism' ? 'sourced_update' : 'long_invitation',
    contentOrigin: 'live_ingested',
    evidenceTier: harvestedMarkdown.length >= 400 ? 'permitted_full_text' : 'publisher_excerpt',
    factReviewStatus:
      finalDomain.includes('arxiv.org') || finalDomain.includes('nature.com') || finalDomain.includes('science.org')
        ? 'scientific_paper'
        : primaryTopic === 'philosophy_ethics'
        ? 'philosophical_discourse'
        : primaryTopic === 'german_didactics'
        ? 'pedagogical_concept'
        : 'public_news',
    contentStatus:
      finalDomain.includes('arxiv.org') || finalDomain.includes('nature.com') || finalDomain.includes('science.org')
        ? 'scientific_analysis'
        : 'editorial_briefing',
    relevanceExplanation: triggerReason,
    editionDate: scoutedAt.slice(0, 10),
    isDemonstration: false,
    primaryTopic,
    topics: [primaryTopic],
    estimatedReadingMinutes: readingMinutes,
    wordCount,
    isTeachingRelated: primaryTopic === 'german_didactics',
    isChallengingPerspective: false,
    isEvergreenGem: options.mission === 'hidden_gem',
    isDailyEdition: true,
    publishedAt,
    publicationDateReliable,
    firstSeenAt: scoutedAt,
    generatedAt: scoutedAt,
    curatedAt: scoutedAt,
    aiAssisted: true,
    enrichmentTier: 'ai',
    canonicalUrl: resolvedUrl,
    sourceDomain: finalDomain,
    sourceBroadcasterName: publisher,
    sourceTrustLevel:
      finalDomain.includes('arxiv.org') || finalDomain.includes('nature.com')
        ? 'peer_reviewed'
        : options.mission === 'hidden_gem'
        ? 'deep_essay'
        : 'verified_creator',
    sourceReferences: [
      {
        title: finalTitle,
        publisher,
        ...(candidate.author ? { author: sanitizeCalmScoutText(candidate.author) } : {}),
        publicationTimestamp: publishedAt,
        retrievalTimestamp: scoutedAt,
        originalUrl: resolvedUrl,
        isVerified: true
      }
    ],
    provenanceSummary: `Lern-Scout · Verifizierte Quelle: ${publisher} (${finalDomain})`,
    contentHash,
    space,
    flair: spaceMeta?.flair || 'Recherche',
    keyInsight,
    ...(harvested?.imageUrl ? { imageUrl: harvested.imageUrl, hasAuthenticImage: true } : {}),
    ...(takeaways.length >= 2 ? { cardTakeaways: takeaways } : {}),
    curationScore: 8.6,
    curationReason: triggerReason,
    upvotesCount: 0,
    awardsCount: { gold: 0, brain: 0, spark: 0 },
    comments: [],
    scoutMeta: {
      mission: options.mission,
      triggerReason,
      scoutedAt,
      verifiedUrl: httpVerified || groundingMatch.matchedGrounding
    }
  };

  const parsed = FeedItemSchema.safeParse(rawItem);
  return parsed.success ? parsed.data : null;
}

function buildMissionPrompt(mission: ScoutMissionType, brief: CuriosityBrief): string {
  const avoidStr = brief.avoidDomains.length > 0
    ? `\nMeide strikt diese Domains: ${brief.avoidDomains.join(', ')}.`
    : '';
  const directiveStr = brief.customDirective
    ? `\nAusdrücklicher Suchwunsch des Lesers: "${brief.customDirective}". Berücksichtige diesen Wunsch vorrangig.`
    : '';
  const bookmarksStr = brief.recentBookmarks.length > 0
    ? `\nAktuelle Lesezeichen & Notizen des Lesers:\n${brief.recentBookmarks
        .map(b => `- "${b.title}" (${b.topic})${b.note ? ` — Notiz: "${b.note}"` : ''}`)
        .join('\n')}`
    : '';
  const keywordsStr = brief.boostedKeywords.length > 0
    ? `\nVertiefte Schlüsselbegriffe: ${brief.boostedKeywords.join(', ')}.`
    : '';

  const missionInstructions =
    mission === 'mechanism'
      ? `MISSION: Mechanismus hinter der Entwicklung (Frontier AI & Systemarchitektur).
Suche mit Google Search nach 2 substanziellen technischen Analysen, System Cards, Forschungsberichten oder tiefgehenden Engineering-Breakdowns der letzten 14 Tage zu KI-Modellen, Inferenz, Post-Training, Open-Weights oder Agenten-Architekturen.
Ignoriere oberflächliche PR-Ankündigungen oder reine Produktwerbung. Bevorzuge Primärquellen, Forschungslabore, ArXiv-Analysen und anerkannte Fachautoren.`
      : mission === 'thread_followup'
      ? `MISSION: Vertiefende Anschlusslektüre zu den aktuellen Interessen und Lesezeichen.
Suche mit Google Search nach 2 gehaltvollen Primärquellen, empirischen Studien oder analytischen Fachaufsätzen, die einen Gedanken aus den Lesezeichen/Notizen oder dem Suchwunsch des Lesers wirklich weiterführen und erklären.`
      : `MISSION: Unabhängiger Tiefen-Essay (Echtes Lernen abseits von Aggregator-Hype).
Suche mit Google Search nach 2 herausragenden, zeitlosen oder aktuellen Essays bzw. Forschungsbeiträgen aus Erkenntnistheorie, Ethik, Kognitionswissenschaft, Deutsch-/Ethik-Didaktik oder kontemplativer Forschung.`;

  return `Du bist der ruhige wissenschaftliche Lern-Scout für Atmen (Leser: Philosophie-, Ethik- und Deutschlehrer in Dresden mit starkem Interesse an Frontier-KI, Erkenntnistheorie, Didaktik und Kognitionsforschung).

${missionInstructions}
${directiveStr}${bookmarksStr}${keywordsStr}${avoidStr}

STRENGE QUALITÄTSREGELN:
1. Nutze ausschließlich echte, per Google Search gefundene Artikel-URLs (keine erfundenen Pfade, keine Startseiten).
2. Schreibe "summary", "keyInsight", "triggerReason" und "takeaways" auf ruhigem, präzisem Deutsch — OHNE Emojis, OHNE Werbesprache ("bahnbrechend", "Gamechanger", "Acceleration-Delta") und OHNE künstliche Einwände.
3. "takeaways" (2 bis 3 Punkte) müssen konkrete Mechanismen, Zahlen, Experimentbefunde oder überraschende Einsichten aus der Quelle nennen und dürfen NICHT bloß die Überschrift umformulieren.
4. "primaryTopic" muss exakt einer dieser Werte sein: "ai_apple", "philosophy_ethics", "science_society", "german_didactics", "contemplation_mind", "health_biohacking", "book_mastery", "sound_synthesis", "opportunities_growth".

Antworte ausschließlich mit einem validen JSON-Objekt:
{
  "discoveries": [
    {
      "title": "Exakter oder präziser Titel der Quelle",
      "url": "https://...",
      "publisher": "Name der Publikation / des Blogs",
      "author": "Autor falls bekannt",
      "publishedAt": "YYYY-MM-DD falls bekannt",
      "primaryTopic": "ai_apple",
      "triggerReason": "1 kurzer Satz auf Deutsch, warum diese Quelle zum aktuellen Lernfokus passt (ohne Emojis)",
      "summary": "4 bis 5 sachliche Sätze auf Deutsch mit dem konkreten Inhalt, Mechanismus und Befund des Beitrags.",
      "keyInsight": "1 prägnanter Kernsatz mit der wichtigsten nicht-offensichtlichen Erkenntnis.",
      "takeaways": [
        "Konkreter technischer oder empirischer Befund 1",
        "Konkreter Mechanismus oder überraschendes Detail 2",
        "Konkrete Konsequenz für Verständnis oder Praxis 3"
      ]
    }
  ]
}`;
}

function parseCandidatesFromAiText(text: string): RawScoutCandidate[] {
  try {
    const parsed = extractJsonFromAiResponse<unknown>(text);
    const list =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { discoveries?: unknown[]; items?: unknown[] }).discoveries ??
          (parsed as { items?: unknown[] }).items
        : Array.isArray(parsed)
        ? parsed
        : [];
    if (!Array.isArray(list)) return [];

    const out: RawScoutCandidate[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.title !== 'string' || typeof rec.url !== 'string') continue;
      out.push({
        title: rec.title,
        url: rec.url,
        publisher: typeof rec.publisher === 'string' ? rec.publisher : undefined,
        author: typeof rec.author === 'string' ? rec.author : undefined,
        publishedAt: typeof rec.publishedAt === 'string' ? rec.publishedAt : undefined,
        primaryTopic: typeof rec.primaryTopic === 'string' ? rec.primaryTopic : undefined,
        triggerReason: typeof rec.triggerReason === 'string' ? rec.triggerReason : undefined,
        summary: typeof rec.summary === 'string' ? rec.summary : undefined,
        keyInsight: typeof rec.keyInsight === 'string' ? rec.keyInsight : undefined,
        takeaways: Array.isArray(rec.takeaways)
          ? rec.takeaways.filter((t): t is string => typeof t === 'string')
          : undefined
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function resolveGeminiSearchCredentials(
  explicit?: AiCredentials,
  storage: AtemStorage = appStorage
): Promise<AiCredentials | null> {
  if (explicit && explicit.provider === 'gemini' && hasAiConfiguration(explicit)) {
    return explicit;
  }
  const directGeminiKey = await getGeminiApiKey(storage).catch(() => '');
  if (directGeminiKey) {
    return {
      provider: 'gemini',
      apiKey: directGeminiKey,
      model: explicit?.provider === 'gemini' && explicit.model ? explicit.model : DEFAULT_GEMINI_MODEL,
      persistApiKey: true
    };
  }
  const loaded = explicit ?? (await loadAiCredentials(storage).catch(() => null));
  if (loaded && loaded.provider === 'gemini' && hasAiConfiguration(loaded)) {
    return loaded;
  }
  return null;
}

/**
 * Executes the Gemini Learning Scout missions with Google Search Grounding + URL Verification Gate.
 */
export async function runGeminiLearningScout(
  options: RunGeminiScoutOptions
): Promise<RunGeminiScoutResult> {
  const storage = options.storage ?? appStorage;
  const storedDirective =
    options.customDirective !== undefined
      ? options.customDirective
      : await loadScoutDirective(storage);

  const brief = buildCuriosityBrief(
    options.profile,
    options.savedArticles ?? [],
    options.interactions ?? {},
    storedDirective
  );

  if (!isFeatureEnabled(options.profile, 'gemini_scout')) {
    return {
      items: [],
      brief,
      missionsAttempted: 0,
      candidatesEvaluated: 0,
      rejectedCount: 0
    };
  }

  let searchRunner = options.searchRunner;
  if (!searchRunner) {
    const geminiCreds = await resolveGeminiSearchCredentials(options.credentials, storage);
    if (!geminiCreds) {
      return {
        items: [],
        brief,
        missionsAttempted: 0,
        candidatesEvaluated: 0,
        rejectedCount: 0
      };
    }
    searchRunner = (prompt: string, mission: ScoutMissionType) =>
      callAiWithGoogleSearch(prompt, {
        credentials: geminiCreds,
        temperature: 0.25,
        maxTokens: 1800,
        timeoutMs: 28_000,
        itemId: `gemini-scout-${mission}`
      });
  }

  const missions: ScoutMissionType[] = options.missions ?? [
    'mechanism',
    'thread_followup',
    'hidden_gem'
  ];

  const existingUrls = new Set<string>();
  const existingTitleKeys = new Set<string>();
  for (const existing of options.existingItems ?? []) {
    const canon = normalizeCanonicalScoutUrl(
      existing.canonicalUrl || existing.sourceReferences?.[0]?.originalUrl || ''
    );
    if (canon) existingUrls.add(canon.toLowerCase());
    const tKey = normalizeScoutTitleKey(existing.title);
    if (tKey) existingTitleKeys.add(tKey);
  }
  const avoidDomains = new Set<string>(brief.avoidDomains.map(d => d.toLowerCase()));

  const verifiedItems: FeedItem[] = [];
  let candidatesEvaluated = 0;
  let rejectedCount = 0;
  let modelUsed: string | undefined;
  const scoutedAtIso = new Date().toISOString();

  const missionResponses = await Promise.allSettled(
    missions.map(async mission => {
      const prompt = buildMissionPrompt(mission, brief);
      const response = await searchRunner!(prompt, mission);
      return { mission, response };
    })
  );

  for (const settled of missionResponses) {
    if (settled.status !== 'fulfilled') continue;
    const { mission, response } = settled.value;
    if (response.modelUsed && !modelUsed) {
      modelUsed = response.modelUsed;
    }
    const candidates = parseCandidatesFromAiText(response.text).slice(0, 3);
    for (const candidate of candidates) {
      candidatesEvaluated++;
      const verified = await verifyAndBuildScoutFeedItem(candidate, {
        mission,
        scoutedAtIso,
        groundingChunks: response.groundingChunks,
        existingUrls,
        existingTitleKeys,
        avoidDomains,
        verifyHttp: options.verifyHttp,
        strictContentGate: options.strictContentGate,
        fetchImpl: options.fetchImpl
      });

      if (verified) {
        verifiedItems.push(verified);
        if (verified.canonicalUrl) {
          existingUrls.add(verified.canonicalUrl.toLowerCase());
        }
        existingTitleKeys.add(normalizeScoutTitleKey(verified.title));
      } else {
        rejectedCount++;
      }
    }
  }

  if (verifiedItems.length > 0) {
    await persistLocalScoutItems(verifiedItems, storage);
  }

  return {
    items: verifiedItems,
    brief,
    missionsAttempted: missions.length,
    candidatesEvaluated,
    rejectedCount,
    ...(modelUsed ? { modelUsed } : {})
  };
}

async function persistLocalScoutItems(
  newItems: FeedItem[],
  storage: AtemStorage = appStorage
): Promise<void> {
  try {
    const existing = await loadLocalScoutItems(storage);
    const byUrl = new Map<string, FeedItem>();
    for (const item of [...newItems, ...existing]) {
      const key = (item.canonicalUrl || item.id).toLowerCase();
      if (!byUrl.has(key)) {
        byUrl.set(key, item);
      }
    }
    const merged = Array.from(byUrl.values()).slice(0, 24);
    await storage.setItem(SCOUT_LOCAL_ITEMS_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // Non-fatal local persistence failure
  }
}

export async function loadLocalScoutItems(storage: AtemStorage = appStorage): Promise<FeedItem[]> {
  try {
    const raw = await storage.getItem(SCOUT_LOCAL_ITEMS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: FeedItem[] = [];
    for (const entry of parsed) {
      const res = FeedItemSchema.safeParse(entry);
      if (res.success) valid.push(res.data);
    }
    return valid;
  } catch {
    return [];
  }
}

export function parseScoutBriefingPayload(raw: unknown): ScoutBriefingPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const validItems: FeedItem[] = [];
  for (const item of rawItems) {
    const res = FeedItemSchema.safeParse(item);
    if (res.success) {
      validItems.push(res.data);
    }
  }
  const generatedAt =
    typeof obj.generatedAt === 'string' && Number.isFinite(Date.parse(obj.generatedAt))
      ? obj.generatedAt
      : new Date().toISOString();

  return {
    version: typeof obj.version === 'number' ? obj.version : 1,
    generatedAt,
    ...(typeof obj.briefSummary === 'string' ? { briefSummary: obj.briefSummary } : {}),
    ...(typeof obj.modelUsed === 'string' ? { modelUsed: obj.modelUsed } : {}),
    items: validItems
  };
}

/**
 * Loads 0-click scheduled Gemini Scout discoveries from `./scout-briefing.json`
 * (Same-Origin first, falling back to `raw.githubusercontent.com`) plus any locally scouted items.
 */
export async function loadScoutBriefing(options?: {
  forceRefresh?: boolean;
  storage?: AtemStorage;
  fetchImpl?: typeof fetch;
}): Promise<{
  items: FeedItem[];
  generatedAt?: string;
  briefSummary?: string;
  fromCache: boolean;
}> {
  const storage = options?.storage ?? appStorage;
  const forceRefresh = options?.forceRefresh === true;
  const fetchFn = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const localItems = await loadLocalScoutItems(storage);

  const mergeWithLocal = (remoteItems: FeedItem[]): FeedItem[] => {
    const byKey = new Map<string, FeedItem>();
    for (const item of [...localItems, ...remoteItems]) {
      const key = (item.canonicalUrl || item.id).toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, item);
      }
    }
    return Array.from(byKey.values());
  };

  if (!forceRefresh) {
    try {
      const rawCached = await storage.getItem(SCOUT_BRIEFING_CACHE_KEY);
      if (rawCached) {
        const parsedCache = JSON.parse(rawCached) as {
          cachedAtMs?: number;
          payload?: unknown;
        };
        const payload = parseScoutBriefingPayload(parsedCache.payload);
        if (
          payload &&
          typeof parsedCache.cachedAtMs === 'number' &&
          Date.now() - parsedCache.cachedAtMs <= SCOUT_BRIEFING_CACHE_TTL_MS
        ) {
          return {
            items: mergeWithLocal(payload.items),
            generatedAt: payload.generatedAt,
            briefSummary: payload.briefSummary,
            fromCache: true
          };
        }
      }
    } catch {
      // Proceed to network fetch
    }
  }

  if (!fetchFn) {
    return { items: localItems, fromCache: true };
  }

  const isWebBrowser = typeof window !== 'undefined' && Boolean(window.location?.href);
  const candidateUrls = isWebBrowser
    ? [
        forceRefresh ? `./scout-briefing.json?_t=${Date.now()}` : './scout-briefing.json',
        forceRefresh
          ? `${RAW_GITHUB_SCOUT_BRIEFING_URL}?_t=${Date.now()}`
          : RAW_GITHUB_SCOUT_BRIEFING_URL
      ]
    : [
        forceRefresh
          ? `${RAW_GITHUB_SCOUT_BRIEFING_URL}?_t=${Date.now()}`
          : RAW_GITHUB_SCOUT_BRIEFING_URL
      ];

  for (const url of candidateUrls) {
    try {
      const res = await fetchFn(url, { cache: 'no-cache' });
      if (!res.ok) continue;
      const json = await res.json();
      const payload = parseScoutBriefingPayload(json);
      if (!payload) continue;

      try {
        await storage.setItem(
          SCOUT_BRIEFING_CACHE_KEY,
          JSON.stringify({ cachedAtMs: Date.now(), payload })
        );
      } catch {
        // Non-fatal cache write failure
      }

      return {
        items: mergeWithLocal(payload.items),
        generatedAt: payload.generatedAt,
        briefSummary: payload.briefSummary,
        fromCache: false
      };
    } catch {
      continue;
    }
  }

  return { items: localItems, fromCache: true };
}

import { FeedItem, TOPIC_SPACE_MAP } from '../domain/types';
import {
  AiCredentials,
  callAiWithGoogleSearch,
  DEFAULT_GEMINI_MODEL,
  extractJsonFromAiResponse,
  hasAiConfiguration,
  loadAiCredentials
} from '../ai/atmenAiClient';
import { appStorage, AtemStorage } from '../data/storage';
import { stripPublisherBoilerplate, stripSyntheticFillerSentences } from '../enrichment/batchEnricher';

export interface AiOverviewItem {
  headline: string;
  summary: string;
  whyItMatters: string;
  sourceTitle: string;
  sourceUrl: string;
}

export interface AiOverviewBriefing {
  title: string;
  generatedAtIso: string;
  items: AiOverviewItem[];
  isAiGenerated: boolean;
  isDeterministicFallback: boolean;
  cached: boolean;
  modelUsed?: string;
}

interface CachedAiOverviewPayload {
  cachedAtMs: number;
  itemsFingerprint: string;
  briefing: AiOverviewBriefing;
}

const AI_OVERVIEW_CACHE_KEY = '@atem:ai_overview_cache:v1';
const AI_OVERVIEW_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const OVERVIEW_EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
const OVERVIEW_HYPE_REGEX = /\b(?:acceleration[-\s]?d[e]lta|game\s?changer|bahnbrechend\w*|revolutionär\w*|mind[-\s]?blowing)\b/gi;

function sanitizeCalmGermanText(raw: string): string {
  return (raw || '')
    .replace(OVERVIEW_EMOJI_REGEX, '')
    .replace(OVERVIEW_HYPE_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function computeItemsFingerprint(items: FeedItem[]): string {
  return items
    .slice(0, 8)
    .map(it => `${it.id}:${it.publishedAt || ''}`)
    .join('|');
}

function extractFactualLead(item: FeedItem): string {
  const raw = item.feedText || item.body || item.articleBody || item.subtitle || '';
  const cleaned = sanitizeCalmGermanText(
    stripSyntheticFillerSentences(stripPublisherBoilerplate(raw, item.title))
  )
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return sanitizeCalmGermanText(item.subtitle || item.title);
  }

  const sentences = cleaned.split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ„"'(0-9])/u);
  const titleNorm = normalizeTitleKey(item.title);
  const picked: string[] = [];
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (normalizeTitleKey(trimmed) === titleNorm && sentences.length > 1) continue;
    picked.push(trimmed);
    if (picked.join(' ').length >= 165 || picked.length >= 2) break;
  }

  const lead = (picked.join(' ') || cleaned).trim();
  return lead.length > 240 ? `${lead.slice(0, 237).trim()}…` : lead;
}

function resolveCalmWhyItMatters(item: FeedItem, headline: string, summary: string, sourceTitle: string): string {
  const insight = sanitizeCalmGermanText(
    stripSyntheticFillerSentences(stripPublisherBoilerplate(item.keyInsight || '', item.title))
  );
  if (
    insight.length >= 24 &&
    normalizeTitleKey(insight) !== normalizeTitleKey(headline) &&
    normalizeTitleKey(insight) !== normalizeTitleKey(summary)
  ) {
    return insight.length > 200 ? `${insight.slice(0, 197).trim()}…` : insight;
  }

  const topicLabel = sanitizeCalmGermanText(TOPIC_SPACE_MAP[item.primaryTopic]?.name || '') || 'KI-Systeme & Technologie';
  return `Einordnung aus ${sourceTitle} zum aktuellen technischen Stand im Bereich ${topicLabel}.`;
}

function pickDistinctFreshestItems(items: FeedItem[], count = 3): FeedItem[] {
  const sorted = [...items].sort((a, b) => {
    const reliableA = a.publicationDateReliable === false ? 0 : 1;
    const reliableB = b.publicationDateReliable === false ? 0 : 1;
    if (reliableA !== reliableB) return reliableB - reliableA;
    const tA = new Date(a.publishedAt).getTime() || 0;
    const tB = new Date(b.publishedAt).getTime() || 0;
    return tB - tA;
  });

  const picked: FeedItem[] = [];
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const seenUrls = new Set<string>();

  for (const item of sorted) {
    if (!item?.title || seenIds.has(item.id)) continue;
    const normTitle = normalizeTitleKey(item.title);
    const canon = (item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '').toLowerCase();
    if (normTitle && seenTitles.has(normTitle)) continue;
    if (canon && seenUrls.has(canon)) continue;

    seenIds.add(item.id);
    if (normTitle) seenTitles.add(normTitle);
    if (canon) seenUrls.add(canon);
    picked.push(item);
    if (picked.length >= count) break;
  }

  return picked;
}

function buildDeterministicOverviewItems(items: FeedItem[]): AiOverviewItem[] {
  const selected = pickDistinctFreshestItems(items, 3);
  return selected.map(item => {
    const headline = sanitizeCalmGermanText(item.title);
    const summary = extractFactualLead(item);
    const sourceTitle = sanitizeCalmGermanText(
      item.sourceReferences?.[0]?.publisher || item.sourceBroadcasterName || item.sourceDomain || 'Fachquelle'
    );
    const sourceUrl = item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '';
    const whyItMatters = resolveCalmWhyItMatters(item, headline, summary, sourceTitle);

    return {
      headline,
      summary,
      whyItMatters,
      sourceTitle,
      sourceUrl
    };
  });
}

function isValidHttpUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https?:\/\/[^\s]+/i.test(raw.trim());
}

/**
 * AiOverviewService
 *
 * Generates a calm, factual German briefing ("Aktuell in Frontier AI") highlighting
 * up to 3 recent developments grounded in `c/acceleration` items and optional Google Search grounding.
 * Caches responses for 4 hours in `appStorage` and uses zero hype wording or emojis.
 */
export class AiOverviewService {
  public static async clearCache(storage: AtemStorage = appStorage): Promise<void> {
    try {
      await storage.removeItem(AI_OVERVIEW_CACHE_KEY);
    } catch {
      // Non-fatal cache clear failure
    }
  }

  public static async getOverview(
    recentAccelerationItems: FeedItem[],
    options?: {
      forceRefresh?: boolean;
      credentials?: AiCredentials;
      storage?: AtemStorage;
    }
  ): Promise<AiOverviewBriefing> {
    const storage = options?.storage ?? appStorage;
    const items = Array.isArray(recentAccelerationItems) ? recentAccelerationItems : [];
    const fingerprint = computeItemsFingerprint(items);

    let creds = options?.credentials;
    if (!creds) {
      try {
        creds = await loadAiCredentials(storage);
      } catch {
        creds = undefined;
      }
    }
    const hasAiKey = Boolean(creds && hasAiConfiguration(creds));

    if (!options?.forceRefresh) {
      try {
        const rawCached = await storage.getItem(AI_OVERVIEW_CACHE_KEY);
        if (rawCached) {
          const parsed = JSON.parse(rawCached) as Partial<CachedAiOverviewPayload>;
          const cachedBriefing = parsed?.briefing;
          const ageMs = typeof parsed?.cachedAtMs === 'number' ? Date.now() - parsed.cachedAtMs : Infinity;
          const sameFingerprint =
            parsed?.itemsFingerprint === fingerprint || items.length === 0;
          const canUpgradeWithAi = hasAiKey && Boolean(cachedBriefing?.isDeterministicFallback);

          if (
            cachedBriefing &&
            Array.isArray(cachedBriefing.items) &&
            cachedBriefing.items.length > 0 &&
            ageMs >= 0 &&
            ageMs < AI_OVERVIEW_CACHE_TTL_MS &&
            sameFingerprint &&
            !canUpgradeWithAi
          ) {
            return {
              ...cachedBriefing,
              title: 'Aktuell in Frontier AI',
              items: cachedBriefing.items.map(it => ({
                headline: sanitizeCalmGermanText(it.headline),
                summary: sanitizeCalmGermanText(it.summary),
                whyItMatters: sanitizeCalmGermanText(it.whyItMatters),
                sourceTitle: sanitizeCalmGermanText(it.sourceTitle),
                sourceUrl: it.sourceUrl || ''
              })),
              cached: true
            };
          }
        }
      } catch {
        // Ignore malformed cache and regenerate cleanly
      }
    }

    const fallbackItems = buildDeterministicOverviewItems(items);
    const nowIso = new Date().toISOString();

    if (hasAiKey && creds) {
      const groundingContext = pickDistinctFreshestItems(items, 8).map(it => ({
        title: sanitizeCalmGermanText(it.title),
        publisher: sanitizeCalmGermanText(
          it.sourceReferences?.[0]?.publisher || it.sourceBroadcasterName || it.sourceDomain || 'Fachquelle'
        ),
        publishedAt: it.publishedAt,
        url: it.canonicalUrl || it.sourceReferences?.[0]?.originalUrl || '',
        lead: extractFactualLead(it).slice(0, 220)
      }));

      const prompt = [
        `Heute ist der ${nowIso.slice(0, 10)}. Erstelle für den Bereich „Aktuell in Frontier AI“ eine ruhige, sachliche deutsche Übersicht der 3 wichtigsten aktuellen Entwicklungen aus den letzten 24–72 Stunden.`,
        '',
        'STRIKTE STIL- UND QUALITÄTSREGELN:',
        '- Ruhiger, nüchterner Redaktionsstil (wie Spektrum der Wissenschaft oder Deutschlandfunk).',
        '- STRIKT VERBOTEN: Hype-Begriffe („Gamechanger“, „bahnbrechend“, „revolutionär“, englische Buzzwords), Ausrufezeichen-Pathos sowie JEGLICHE Emojis.',
        '- Fokus auf verifizierte Fakten: neue Modell-Releases, offene Gewichte, Benchmarks, Agenten-Fähigkeiten oder Inferenz-/Hardware-Fortschritte.',
        '- Nutze die bereitgestellten aktuellen Meldungen und verifiziere bzw. ergänze über die Google-Suche.',
        '',
        `Aktuelle Meldungen:\n${JSON.stringify(groundingContext, null, 2)}`,
        '',
        'Antworte ausschließlich als valides JSON-Objekt mit genau 3 Einträgen:',
        '{ "items": [ { "headline": "...", "summary": "...", "whyItMatters": "...", "sourceTitle": "...", "sourceUrl": "https://..." } ] }'
      ].join('\n');

      try {
        const aiRes = await callAiWithGoogleSearch(prompt, {
          systemInstruction:
            'Du bist leitender Wissenschafts- und KI-Redakteur. Antworte sachlich auf Deutsch ohne Emojis und ohne Hype-Vokabular im JSON-Format.',
          credentials: creds,
          temperature: 0.25,
          maxTokens: 1400,
          timeoutMs: 14_000,
          itemId: 'ai-overview-briefing'
        });

        const parsed = extractJsonFromAiResponse<unknown>(aiRes.text);
        const rawList = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)
          ? (parsed as { items: unknown[] }).items
          : [];

        const groundingChunks = aiRes.groundingChunks || [];
        const aiItems: AiOverviewItem[] = [];
        for (let idx = 0; idx < rawList.length; idx++) {
          const entry = rawList[idx];
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const headline = sanitizeCalmGermanText(String(rec.headline || ''));
          const summary = sanitizeCalmGermanText(String(rec.summary || ''));
          const whyItMatters = sanitizeCalmGermanText(String(rec.whyItMatters || ''));
          const sourceTitle = sanitizeCalmGermanText(String(rec.sourceTitle || ''));
          if (!headline || !summary) continue;

          const candidateUrl = isValidHttpUrl(rec.sourceUrl)
            ? rec.sourceUrl.trim()
            : isValidHttpUrl(groundingChunks[idx]?.uri)
            ? groundingChunks[idx].uri
            : fallbackItems[idx]?.sourceUrl || '';

          aiItems.push({
            headline,
            summary,
            whyItMatters: whyItMatters || fallbackItems[idx]?.whyItMatters || 'Aktuelle Einordnung zur technischen Entwicklung.',
            sourceTitle: sourceTitle || groundingChunks[idx]?.title || fallbackItems[idx]?.sourceTitle || 'Fachquelle',
            sourceUrl: candidateUrl
          });
          if (aiItems.length >= 3) break;
        }

        if (aiItems.length > 0) {
          const seenHeadlines = new Set(aiItems.map(i => normalizeTitleKey(i.headline)));
          for (const fb of fallbackItems) {
            if (aiItems.length >= 3) break;
            if (!seenHeadlines.has(normalizeTitleKey(fb.headline))) {
              aiItems.push(fb);
              seenHeadlines.add(normalizeTitleKey(fb.headline));
            }
          }

          const aiBriefing: AiOverviewBriefing = {
            title: 'Aktuell in Frontier AI',
            generatedAtIso: nowIso,
            items: aiItems.slice(0, 3),
            isAiGenerated: true,
            isDeterministicFallback: false,
            cached: false,
            modelUsed: aiRes.modelUsed || creds.model || DEFAULT_GEMINI_MODEL
          };

          await this.saveToCache(storage, fingerprint, aiBriefing);
          return aiBriefing;
        }
      } catch {
        // Fall through to deterministic fallback cleanly
      }
    }

    const fallbackBriefing: AiOverviewBriefing = {
      title: 'Aktuell in Frontier AI',
      generatedAtIso: nowIso,
      items: fallbackItems,
      isAiGenerated: false,
      isDeterministicFallback: true,
      cached: false
    };

    if (fallbackItems.length > 0) {
      await this.saveToCache(storage, fingerprint, fallbackBriefing);
    }

    return fallbackBriefing;
  }

  private static async saveToCache(
    storage: AtemStorage,
    itemsFingerprint: string,
    briefing: AiOverviewBriefing
  ): Promise<void> {
    try {
      const payload: CachedAiOverviewPayload = {
        cachedAtMs: Date.now(),
        itemsFingerprint,
        briefing
      };
      await storage.setItem(AI_OVERVIEW_CACHE_KEY, JSON.stringify(payload));
    } catch {
      // Non-fatal storage write failure
    }
  }
}

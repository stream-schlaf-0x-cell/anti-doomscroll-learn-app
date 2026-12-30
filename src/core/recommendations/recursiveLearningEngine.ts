/**
 * Recursive Learning Engine
 * 
 * Continuously adapts the user's cognitive vector and recommendation weights
 * based on reading behavior, feedback signals, and Raindrop curation.
 * 
 * The learning loop is transparent, inspectable by the Ultra Master,
 * and maintains epistemic diversity (preventing narrow algorithmic filter bubbles).
 */

import { TopicTag, UserProfile, FeedItem } from '../domain/types';
import { applyVoteFeedbackToProfile, extractConceptKeywords } from '../domain/ranking';
import { appStorage } from '../data/storage';

export interface LearningTelemetryEvent {
  timestamp: string;
  type:
    | 'upvote'
    | 'downvote'
    | 'completed_reading'
    | 'note_created'
    | 'bookmark_saved'
    | 'feedback_positive'
    | 'feedback_negative'
    | 'feedback_already_known'
    | 'feedback_more_depth'
    | 'raindrop_sync';
  topic: TopicTag;
  delta: number;
  reason: string;
}

export interface DomainAttentionStat {
  seen: number;
  engaged: number;
  updatedAt: string;
}

export interface LearningEngineState {
  events: LearningTelemetryEvent[];
  domainTrustScores: Record<string, number>; // Domain -> trust multiplier (e.g. 1.25)
  domainAttentionStats?: Record<string, DomainAttentionStat>; // Domain -> passive impression vs engagement tracking
  creatorAttentionStats?: Record<string, DomainAttentionStat>; // Creator/Channel -> passive impression vs engagement tracking
  conceptAttentionStats?: Record<string, DomainAttentionStat>; // Concept keyword -> passive impression vs engagement tracking
  processedInteractions: Record<string, string>; // Legacy compatibility: itemId -> last eventType
  appliedInteractions: Record<string, boolean>; // Composite idempotency key: `${itemId}:${eventType}` -> true
  totalLearningCycles: number;
  lastTunedAt: string;
}

const DEFAULT_DOMAIN_TRUST_SCORES: Record<string, number> = {
  'plato.stanford.edu': 1.35,
  'quantamagazine.org': 1.30,
  'tagesschau.de': 1.20,
  'spektrum.de': 1.25,
  'aeon.co': 1.25,
  'cdm.link': 1.15
};

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function decayFeedbackRecord(
  record: Record<string, number> | undefined,
  factor: number
): Record<string, number> {
  const next: Record<string, number> = {};
  if (!record) return next;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'number' || Number.isNaN(value)) continue;
    const decayed = Math.round(value * factor * 100) / 100;
    if (decayed >= 0.15) {
      next[key] = decayed;
    }
  }
  return next;
}

/**
 * Pure helper that smoothly decays stale feedbackMemory boosts/penalties
 * (half-life 28 days) and relaxes derivedWeights gently back toward explicitInterests,
 * while leaving feedMixRatio completely untouched.
 */
export function applyGentleFeedbackDecay(
  profile: UserProfile,
  nowMs = Date.now()
): UserProfile {
  const mem = profile.feedbackMemory;
  const lastDecayRaw = mem?.lastFeedbackDecayAt;
  const lastDecayMs = lastDecayRaw ? new Date(lastDecayRaw).getTime() : NaN;

  if (!lastDecayRaw || Number.isNaN(lastDecayMs)) {
    return {
      ...profile,
      feedbackMemory: {
        boostedTopics: { ...(mem?.boostedTopics || {}) },
        penalizedTopics: { ...(mem?.penalizedTopics || {}) },
        boostedAuthors: { ...(mem?.boostedAuthors || {}) },
        penalizedAuthors: { ...(mem?.penalizedAuthors || {}) },
        boostedKeywords: { ...(mem?.boostedKeywords || {}) },
        penalizedKeywords: { ...(mem?.penalizedKeywords || {}) },
        boostedDomains: { ...(mem?.boostedDomains || {}) },
        penalizedDomains: { ...(mem?.penalizedDomains || {}) },
        boostedSpaces: { ...(mem?.boostedSpaces || {}) },
        penalizedSpaces: { ...(mem?.penalizedSpaces || {}) },
        lastFeedbackDecayAt: new Date(nowMs).toISOString()
      }
    };
  }

  const elapsedMs = nowMs - lastDecayMs;
  if (elapsedMs <= ONE_DAY_MS) {
    return profile;
  }

  const daysElapsed = elapsedMs / ONE_DAY_MS;
  const factor = Math.pow(0.5, daysElapsed / 28);

  const nextDerivedWeights: Record<string, number> = {};
  for (const [topic, derivedVal] of Object.entries(profile.derivedWeights || {})) {
    if (typeof derivedVal !== 'number' || Number.isNaN(derivedVal)) continue;
    const explicitVal = profile.explicitInterests?.[topic as TopicTag];
    if (typeof explicitVal === 'number' && !Number.isNaN(explicitVal)) {
      const relaxed = derivedVal + (explicitVal - derivedVal) * (1 - factor);
      nextDerivedWeights[topic] = Math.round(relaxed * 1000) / 1000;
    } else {
      nextDerivedWeights[topic] = derivedVal;
    }
  }

  return {
    ...profile,
    derivedWeights: nextDerivedWeights,
    feedbackMemory: {
      boostedTopics: decayFeedbackRecord(mem?.boostedTopics, factor),
      penalizedTopics: decayFeedbackRecord(mem?.penalizedTopics, factor),
      boostedAuthors: decayFeedbackRecord(mem?.boostedAuthors, factor),
      penalizedAuthors: decayFeedbackRecord(mem?.penalizedAuthors, factor),
      boostedKeywords: decayFeedbackRecord(mem?.boostedKeywords, factor),
      penalizedKeywords: decayFeedbackRecord(mem?.penalizedKeywords, factor),
      boostedDomains: decayFeedbackRecord(mem?.boostedDomains, factor),
      penalizedDomains: decayFeedbackRecord(mem?.penalizedDomains, factor),
      boostedSpaces: decayFeedbackRecord(mem?.boostedSpaces, factor),
      penalizedSpaces: decayFeedbackRecord(mem?.penalizedSpaces, factor),
      lastFeedbackDecayAt: new Date(nowMs).toISOString()
    }
  };
}

function applyPositiveSignalToFeedbackMemory(profile: UserProfile, item: FeedItem): UserProfile {
  const primaryTopic = item.primaryTopic || 'philosophy_ethics';
  const domain = (item.sourceDomain || item.sourceReferences?.[0]?.publisher || '').toLowerCase().trim();
  const author = (item.sourceReferences?.[0]?.author || item.sourceReferences?.[0]?.publisher || '').trim();
  const space = item.space ? item.space.toLowerCase().trim() : '';
  const keywords = extractConceptKeywords(item).slice(0, 2);

  const mem = profile.feedbackMemory;
  const nextMemory: UserProfile['feedbackMemory'] = {
    boostedTopics: {
      ...(mem?.boostedTopics || {}),
      [primaryTopic]: (mem?.boostedTopics?.[primaryTopic] || 0) + 1
    },
    penalizedTopics: { ...(mem?.penalizedTopics || {}) },
    boostedAuthors: { ...(mem?.boostedAuthors || {}) },
    penalizedAuthors: { ...(mem?.penalizedAuthors || {}) },
    boostedKeywords: { ...(mem?.boostedKeywords || {}) },
    penalizedKeywords: { ...(mem?.penalizedKeywords || {}) },
    boostedDomains: { ...(mem?.boostedDomains || {}) },
    penalizedDomains: { ...(mem?.penalizedDomains || {}) },
    boostedSpaces: { ...(mem?.boostedSpaces || {}) },
    penalizedSpaces: { ...(mem?.penalizedSpaces || {}) },
    ...(mem?.lastFeedbackDecayAt ? { lastFeedbackDecayAt: mem.lastFeedbackDecayAt } : {})
  };

  if (domain) {
    nextMemory.boostedDomains[domain] = (nextMemory.boostedDomains[domain] || 0) + 1;
  }
  if (author) {
    nextMemory.boostedAuthors[author] = (nextMemory.boostedAuthors[author] || 0) + 1;
  }
  for (const kw of keywords) {
    nextMemory.boostedKeywords[kw] = (nextMemory.boostedKeywords[kw] || 0) + 1;
  }
  if (space) {
    nextMemory.boostedSpaces[space] = (nextMemory.boostedSpaces[space] || 0) + 1;
  }

  return {
    ...profile,
    feedbackMemory: nextMemory
  };
}

export function normalizeDomainTrustKey(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase().replace(/^www\./, '').trim();
    } catch {
      // Fallback to string cleanup below
    }
  }
  return trimmed
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .trim();
}

function extractNormalizedDomain(
  item: Pick<FeedItem, 'sourceDomain' | 'canonicalUrl' | 'sourceReferences'>
): string {
  const direct = normalizeDomainTrustKey(item.sourceDomain || '');
  if (direct) return direct;
  const rawUrl = item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '';
  if (!rawUrl) return '';
  return normalizeDomainTrustKey(rawUrl);
}

const GENERIC_CREATOR_KEYS = new Set([
  'youtube',
  'reddit',
  'unknown',
  'verifizierte quelle',
  'test publisher',
  'youtube video-essay'
]);

function extractNormalizedCreatorKey(
  item: Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta'>
): string {
  const raw =
    item.youtubeMeta?.channelTitle ||
    item.sourceReferences?.[0]?.publisher ||
    item.sourceBroadcasterName ||
    '';
  const normalized = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length < 3 || GENERIC_CREATOR_KEYS.has(normalized)) {
    return '';
  }
  return normalized;
}

function pruneAttentionStatMap(
  map: Record<string, DomainAttentionStat>,
  maxEntries = 250
): Record<string, DomainAttentionStat> {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;
  const sorted = keys.sort((a, b) => (map[b]?.updatedAt || '').localeCompare(map[a]?.updatedAt || ''));
  const pruned: Record<string, DomainAttentionStat> = {};
  for (const key of sorted.slice(0, maxEntries)) {
    pruned[key] = map[key];
  }
  return pruned;
}

export class RecursiveLearningEngine {
  private static STORAGE_KEY = '@atem:recursive_learning_state';
  private static DAMPENING_FACTOR = 0.85; // Bounded dampening to prevent abrupt swings
  private static MIN_WEIGHT = 0.10;
  private static MAX_WEIGHT = 0.98;
  private static ATTENTION_SAVE_DEBOUNCE_MS = 2000;
  private static cachedState: LearningEngineState | null = null;
  private static hasHydratedFromStorage = false;
  private static seenItemIds = new Set<string>();
  private static engagedItemIds = new Set<string>();
  private static dwellRecordedIds = new Set<string>();
  private static attentionSaveTimer: ReturnType<typeof setTimeout> | null = null;

  private static createDefaultState(): LearningEngineState {
    return {
      events: [],
      domainTrustScores: { ...DEFAULT_DOMAIN_TRUST_SCORES },
      domainAttentionStats: {},
      creatorAttentionStats: {},
      conceptAttentionStats: {},
      processedInteractions: {},
      appliedInteractions: {},
      totalLearningCycles: 0,
      lastTunedAt: new Date().toISOString()
    };
  }

  private static ensureCachedState(): LearningEngineState {
    if (!this.cachedState) {
      this.cachedState = this.createDefaultState();
    }
    if (!this.cachedState.domainAttentionStats) {
      this.cachedState.domainAttentionStats = {};
    }
    if (!this.cachedState.creatorAttentionStats) {
      this.cachedState.creatorAttentionStats = {};
    }
    if (!this.cachedState.conceptAttentionStats) {
      this.cachedState.conceptAttentionStats = {};
    }
    return this.cachedState;
  }

  private static scheduleAttentionSave(): void {
    if (this.attentionSaveTimer) {
      clearTimeout(this.attentionSaveTimer);
    }
    this.attentionSaveTimer = setTimeout(() => {
      this.attentionSaveTimer = null;
      void this.persistCachedAttentionStats();
    }, this.ATTENTION_SAVE_DEBOUNCE_MS);
    if (typeof (this.attentionSaveTimer as { unref?: () => void }).unref === 'function') {
      (this.attentionSaveTimer as { unref: () => void }).unref();
    }
  }

  private static async persistCachedAttentionStats(): Promise<void> {
    try {
      const currentStats = { ...(this.cachedState?.domainAttentionStats || {}) };
      const currentCreatorStats = { ...(this.cachedState?.creatorAttentionStats || {}) };
      const currentConceptStats = { ...(this.cachedState?.conceptAttentionStats || {}) };
      if (!this.hasHydratedFromStorage) {
        const loaded = await this.getEngineState();
        const mergeMaps = (
          baseMap: Record<string, DomainAttentionStat> | undefined,
          deltaMap: Record<string, DomainAttentionStat>
        ) => {
          const merged: Record<string, DomainAttentionStat> = { ...(baseMap || {}) };
          for (const [k, stat] of Object.entries(deltaMap)) {
            const prev = merged[k];
            merged[k] = prev
              ? {
                  seen: prev.seen + stat.seen,
                  engaged: prev.engaged + stat.engaged,
                  updatedAt: stat.updatedAt
                }
              : stat;
          }
          return pruneAttentionStatMap(merged);
        };
        loaded.domainAttentionStats = mergeMaps(loaded.domainAttentionStats, currentStats);
        loaded.creatorAttentionStats = mergeMaps(loaded.creatorAttentionStats, currentCreatorStats);
        loaded.conceptAttentionStats = mergeMaps(loaded.conceptAttentionStats, currentConceptStats);
        this.cachedState = loaded;
      }
      if (this.cachedState) {
        this.cachedState.domainAttentionStats = pruneAttentionStatMap(this.cachedState.domainAttentionStats ?? {});
        this.cachedState.creatorAttentionStats = pruneAttentionStatMap(this.cachedState.creatorAttentionStats ?? {});
        this.cachedState.conceptAttentionStats = pruneAttentionStatMap(this.cachedState.conceptAttentionStats ?? {});
        await appStorage.setItem(this.STORAGE_KEY, JSON.stringify(this.cachedState));
      }
    } catch {
      // Non-fatal background persistence error
    }
  }

  /**
   * Records passive feed impressions for items (deduplicated per session by item.id)
   * without blocking the UI thread. Persists via a 2000ms debounced background write.
   */
  public static recordPassiveImpressions(
    items: Partial<Pick<FeedItem, 'id' | 'sourceDomain' | 'canonicalUrl' | 'sourceReferences' | 'sourceBroadcasterName' | 'youtubeMeta' | 'title' | 'subtitle' | 'keyInsight' | 'feedText'>>[]
  ): void {
    if (!Array.isArray(items) || items.length === 0) return;
    const state = this.ensureCachedState();
    const statsMap = state.domainAttentionStats!;
    const creatorMap = state.creatorAttentionStats!;
    const conceptMap = state.conceptAttentionStats!;
    const nowIso = new Date().toISOString();
    let changed = false;

    for (const item of items) {
      if (!item?.id || this.seenItemIds.has(item.id)) continue;
      this.seenItemIds.add(item.id);
      const domain = extractNormalizedDomain(item as Pick<FeedItem, 'sourceDomain' | 'canonicalUrl' | 'sourceReferences'>);
      if (domain) {
        const existing = statsMap[domain];
        statsMap[domain] = {
          seen: (existing?.seen ?? 0) + 1,
          engaged: existing?.engaged ?? 0,
          updatedAt: nowIso
        };
        changed = true;
      }
      const creatorKey = extractNormalizedCreatorKey(
        item as Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta'>
      );
      if (creatorKey) {
        const prevC = creatorMap[creatorKey];
        creatorMap[creatorKey] = {
          seen: (prevC?.seen ?? 0) + 1,
          engaged: prevC?.engaged ?? 0,
          updatedAt: nowIso
        };
        changed = true;
      }
      if (item.title) {
        const keywords = extractConceptKeywords(
          item as Pick<FeedItem, 'title' | 'subtitle' | 'keyInsight' | 'feedText'>
        ).slice(0, 3);
        for (const kw of keywords) {
          const prevK = conceptMap[kw];
          conceptMap[kw] = {
            seen: (prevK?.seen ?? 0) + 1,
            engaged: prevK?.engaged ?? 0,
            updatedAt: nowIso
          };
          changed = true;
        }
      }
    }

    if (changed) {
      state.creatorAttentionStats = pruneAttentionStatMap(creatorMap);
      state.conceptAttentionStats = pruneAttentionStatMap(conceptMap);
      this.scheduleAttentionSave();
    }
  }

  /**
   * Records genuine attention engagement (opening/reading/voting/saving) for an item,
   * deduplicated per session by item.id, and schedules a 2000ms debounced save.
   */
  public static recordAttentionEngagement(
    item: Partial<Pick<FeedItem, 'id' | 'sourceDomain' | 'canonicalUrl' | 'sourceReferences' | 'sourceBroadcasterName' | 'youtubeMeta' | 'title' | 'subtitle' | 'keyInsight' | 'feedText'>>
  ): void {
    if (!item?.id || this.engagedItemIds.has(item.id)) return;
    this.engagedItemIds.add(item.id);

    const state = this.ensureCachedState();
    const nowIso = new Date().toISOString();
    let changed = false;

    const domain = extractNormalizedDomain(item as Pick<FeedItem, 'sourceDomain' | 'canonicalUrl' | 'sourceReferences'>);
    if (domain) {
      const statsMap = state.domainAttentionStats!;
      const existing = statsMap[domain];
      statsMap[domain] = {
        seen: existing?.seen ?? 0,
        engaged: (existing?.engaged ?? 0) + 1,
        updatedAt: nowIso
      };
      changed = true;
    }

    const creatorKey = extractNormalizedCreatorKey(
      item as Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta'>
    );
    if (creatorKey) {
      const creatorMap = state.creatorAttentionStats!;
      const existingC = creatorMap[creatorKey];
      creatorMap[creatorKey] = {
        seen: existingC?.seen ?? 0,
        engaged: (existingC?.engaged ?? 0) + 1,
        updatedAt: nowIso
      };
      changed = true;
    }

    if (item.title) {
      const conceptMap = state.conceptAttentionStats!;
      const keywords = extractConceptKeywords(
        item as Pick<FeedItem, 'title' | 'subtitle' | 'keyInsight' | 'feedText'>
      ).slice(0, 3);
      for (const kw of keywords) {
        const existingK = conceptMap[kw];
        conceptMap[kw] = {
          seen: existingK?.seen ?? 0,
          engaged: (existingK?.engaged ?? 0) + 1,
          updatedAt: nowIso
        };
        changed = true;
      }
    }

    if (changed) {
      this.scheduleAttentionSave();
    }
  }

  /**
   * Records deep sustained dwell (reading >= 25s or YouTube playback >= 20s)
   * as a strong positive signal for the item's domain, creator, and concept clusters.
   */
  public static recordReadingDwell(
    item: Partial<Pick<FeedItem, 'id' | 'format' | 'space' | 'sourceDomain' | 'canonicalUrl' | 'sourceReferences' | 'sourceBroadcasterName' | 'youtubeMeta' | 'title' | 'subtitle' | 'keyInsight' | 'feedText'>>,
    durationSeconds: number
  ): void {
    const isYt = item?.format === 'youtube_gem' || item?.space === 'c/youtube' || Boolean(item?.youtubeMeta);
    const minSeconds = isYt ? 20 : 25;
    if (!item?.id || !Number.isFinite(durationSeconds) || durationSeconds < minSeconds) return;
    if (this.dwellRecordedIds.has(item.id)) return;
    this.dwellRecordedIds.add(item.id);

    // A deep link may never have had a feed impression. Both calls deduplicate
    // by item ID, so opening and dwelling still count as one engaged view.
    this.recordPassiveImpressions([item]);
    this.recordAttentionEngagement(item);
    const state = this.ensureCachedState();
    const creator = extractNormalizedCreatorKey(item as Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta'>);
    const domain = extractNormalizedDomain(item as Pick<FeedItem, 'sourceDomain' | 'canonicalUrl' | 'sourceReferences'>);
    for (const key of new Set([creator, domain])) {
      if (!key) continue;
      const current = state.domainTrustScores[key] ?? 1;
      if (current <= 0.15) continue;
      const delta = key === creator ? 0.08 : 0.06;
      state.domainTrustScores[key] = Math.min(1.85, Math.round((current + delta) * 1000) / 1000);
    }
    state.lastTunedAt = new Date().toISOString();
    this.scheduleAttentionSave();
  }

  /**
   * Synchronous bounded adjustment in [-0.18, +0.18] combining creator/channel skip fatigue
   * (active from 4+ impressions) and concept-cluster engagement across the user's feed.
   */
  public static getCachedConceptAndCreatorAdjustment(
    item: Partial<Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta' | 'title' | 'subtitle' | 'keyInsight' | 'feedText'>>
  ): number {
    if (!this.cachedState) return 0;
    let creatorDelta = 0;
    const creatorStatsMap = this.cachedState.creatorAttentionStats;
    if (creatorStatsMap) {
      const creatorKey = extractNormalizedCreatorKey(
        item as Pick<FeedItem, 'sourceBroadcasterName' | 'sourceReferences' | 'youtubeMeta'>
      );
      const stats = creatorKey ? creatorStatsMap[creatorKey] : undefined;
      if (stats && stats.seen >= 4) {
        const rate = stats.engaged / stats.seen;
        if (rate >= 0.35) {
          creatorDelta = Math.min(0.10, (rate - 0.25) * 0.28);
        } else if (rate <= 0.08) {
          creatorDelta = -Math.min(0.12, (stats.seen - 3) * 0.025);
        }
      }
    }

    let conceptDelta = 0;
    const conceptStatsMap = this.cachedState.conceptAttentionStats;
    if (conceptStatsMap && item.title) {
      const keywords = extractConceptKeywords(
        item as Pick<FeedItem, 'title' | 'subtitle' | 'keyInsight' | 'feedText'>
      ).slice(0, 3);
      let activeCount = 0;
      let deltaSum = 0;
      for (const kw of keywords) {
        const stats = conceptStatsMap[kw];
        if (!stats || stats.seen < 4) continue;
        activeCount++;
        const rate = stats.engaged / stats.seen;
        if (rate >= 0.30) {
          deltaSum += Math.min(0.08, (rate - 0.22) * 0.22);
        } else if (rate <= 0.08) {
          deltaSum -= Math.min(0.10, (stats.seen - 3) * 0.02);
        }
      }
      if (activeCount > 0) {
        conceptDelta = deltaSum / activeCount;
      }
    }

    const total = Math.max(-0.18, Math.min(0.18, creatorDelta + conceptDelta));
    return Math.round(total * 1000) / 1000;
  }

  /**
   * Pure synchronous lookup returning a bounded score adjustment in [-0.14, +0.14]
   * based on skip-aware domain attention rate (active only once seen >= 5).
   */
  public static getCachedAttentionAdjustment(
    item: Pick<FeedItem, 'sourceDomain' | 'canonicalUrl' | 'sourceReferences'>
  ): number {
    const statsMap = this.cachedState?.domainAttentionStats;
    if (!statsMap) return 0;
    const domain = extractNormalizedDomain(item);
    if (!domain) return 0;
    const stats = statsMap[domain];
    if (!stats || stats.seen < 5) return 0;

    const rate = stats.engaged / stats.seen;
    if (rate >= 0.35) {
      return Math.min(0.14, (rate - 0.25) * 0.35);
    }
    if (rate <= 0.08) {
      return -Math.min(0.14, (stats.seen - 4) * 0.025);
    }
    return 0;
  }

  public static getCachedDomainTrustScores(): Readonly<Record<string, number>> {
    return this.cachedState?.domainTrustScores ?? DEFAULT_DOMAIN_TRUST_SCORES;
  }

  public static async resetState(): Promise<void> {
    if (this.attentionSaveTimer) {
      clearTimeout(this.attentionSaveTimer);
      this.attentionSaveTimer = null;
    }
    this.seenItemIds.clear();
    this.engagedItemIds.clear();
    this.dwellRecordedIds.clear();
    const fresh = this.createDefaultState();
    this.cachedState = fresh;
    this.hasHydratedFromStorage = true;
    await appStorage.setItem(this.STORAGE_KEY, JSON.stringify(fresh));
  }

  /**
   * Immediately suppresses a noisy source domain/publisher by setting its learned trust multiplier
   * to 0.1 and persisting the updated engine state via appStorage.
   */
  public static async muteSourceDomain(domain: string): Promise<void> {
    const normalizedDomain = normalizeDomainTrustKey(domain);
    if (!normalizedDomain) return;

    const state = await this.getEngineState();
    state.domainTrustScores[normalizedDomain] = 0.1;
    state.lastTunedAt = new Date().toISOString();
    this.cachedState = state;
    await appStorage.setItem(this.STORAGE_KEY, JSON.stringify(state));
  }

  /**
   * Retrieves the current telemetry and learning state.
   */
  public static async getEngineState(): Promise<LearningEngineState> {
    // Don't overwrite the two seconds of unsaved attention statistics when
    // another action (e.g. a vote) reads and writes this same storage record.
    if (this.hasHydratedFromStorage && this.cachedState && this.attentionSaveTimer) return this.cachedState;
    try {
      const raw = await appStorage.getItem(this.STORAGE_KEY);
      if (!raw) {
        const defaults = this.createDefaultState();
        this.cachedState = defaults;
        this.hasHydratedFromStorage = true;
        return defaults;
      }
      const parsed = JSON.parse(raw) as Partial<LearningEngineState>;
      const state: LearningEngineState = {
        events: Array.isArray(parsed.events) ? parsed.events : [],
        domainTrustScores:
          parsed.domainTrustScores && typeof parsed.domainTrustScores === 'object'
            ? parsed.domainTrustScores
            : { ...DEFAULT_DOMAIN_TRUST_SCORES },
        domainAttentionStats:
          parsed.domainAttentionStats && typeof parsed.domainAttentionStats === 'object'
            ? parsed.domainAttentionStats
            : {},
        creatorAttentionStats:
          parsed.creatorAttentionStats && typeof parsed.creatorAttentionStats === 'object'
            ? parsed.creatorAttentionStats
            : {},
        conceptAttentionStats:
          parsed.conceptAttentionStats && typeof parsed.conceptAttentionStats === 'object'
            ? parsed.conceptAttentionStats
            : {},
        processedInteractions: parsed.processedInteractions || {},
        appliedInteractions: parsed.appliedInteractions || {},
        totalLearningCycles: typeof parsed.totalLearningCycles === 'number' ? parsed.totalLearningCycles : 0,
        lastTunedAt: typeof parsed.lastTunedAt === 'string' ? parsed.lastTunedAt : new Date().toISOString()
      };
      if (!parsed.appliedInteractions) {
        for (const [itemId, evt] of Object.entries(state.processedInteractions)) {
          if (typeof evt === 'string') {
            state.appliedInteractions[`${itemId}:${evt}`] = true;
          }
        }
      }
      this.cachedState = state;
      this.hasHydratedFromStorage = true;
      return state;
    } catch {
      const defaults = this.createDefaultState();
      this.cachedState = defaults;
      this.hasHydratedFromStorage = true;
      return defaults;
    }
  }

  /**
   * Records a learning event and recalculates updated topic weights.
   * Enforces idempotency per itemId: repeat triggers of the same event do not multiply deltas.
   * Keeps profile.explicitInterests immutable, writing learned adaptations into profile.derivedWeights.
   */
  public static async recordInteractionEvent(
    profile: UserProfile,
    item: FeedItem,
    eventType:
      | 'upvote'
      | 'downvote'
      | 'completed_reading'
      | 'note_created'
      | 'bookmark_saved'
      | 'feedback_positive'
      | 'feedback_negative'
      | 'feedback_already_known'
      | 'feedback_more_depth'
  ): Promise<{ updatedProfile: UserProfile; event: LearningTelemetryEvent | null }> {
    const state = await this.getEngineState();
    const primaryTopic = item.primaryTopic || 'philosophy_ethics';

    // Idempotency check: composite key ensures the same event type cannot be re-applied to the same item,
    // even if interleaving interactions (e.g. upvote -> note -> upvote) occur.
    const interactionKey = `${item.id}:${eventType}`;
    if (state.appliedInteractions?.[interactionKey]) {
      return { updatedProfile: profile, event: null };
    }

    // Base weight uses previous derived weight if present, otherwise explicit interest
    const currentBase = profile.derivedWeights?.[primaryTopic] ?? profile.explicitInterests[primaryTopic] ?? 0.50;

    let delta = 0;
    let reason = '';

    switch (eventType) {
      case 'upvote':
        delta = 0.10;
        reason = `Positives Votum für „${item.title.slice(0, 30)}…“`;
        break;
      case 'downvote':
        delta = -0.14;
        reason = `Kritisches Votum für „${item.title.slice(0, 30)}…“`;
        break;
      case 'completed_reading':
        delta = 0.08;
        reason = `Vollständige Lesezeit absolviert (${item.estimatedReadingMinutes} Min.)`;
        break;
      case 'note_created':
        delta = 0.12;
        reason = `Substantielle Notiz/Reflexion verfasst`;
        break;
      case 'bookmark_saved':
        delta = 0.09;
        reason = `Als Lesezeichen gesichert: „${item.title.slice(0, 30)}…“`;
        break;
      case 'feedback_positive':
        delta = 0.15;
        reason = `Direktes Feedback „Mehr davon“`;
        break;
      case 'feedback_negative':
        delta = -0.18;
        reason = `Direktes Feedback „Weniger davon“`;
        break;
      case 'feedback_already_known':
        delta = -0.06;
        reason = `Als bereits bekannt markiert (verhindert Wiederholungen)`;
        break;
      case 'feedback_more_depth':
        delta = 0.14;
        reason = `Bedarf nach mehr intellektueller Tiefe`;
        break;
    }

    // Apply bounded adaptive dampening [MIN_WEIGHT, MAX_WEIGHT]
    const newWeight = Math.max(
      this.MIN_WEIGHT,
      Math.min(this.MAX_WEIGHT, currentBase + delta * this.DAMPENING_FACTOR)
    );

    const event: LearningTelemetryEvent = {
      timestamp: new Date().toISOString(),
      type: eventType,
      topic: primaryTopic,
      delta: Math.round((newWeight - currentBase) * 100) / 100,
      reason
    };

    // Update domain trust for both normalized domain and publisher if present
    let trustDelta: number;
    let trustFloor = 0.3;
    let trustCap = 1.85;
    if (eventType === 'upvote') {
      trustDelta = 0.18;
      trustCap = 1.85;
    } else if (eventType === 'downvote') {
      trustDelta = -0.22;
      trustFloor = 0.3;
    } else if (eventType === 'feedback_positive') {
      trustDelta = 0.12;
      trustCap = 1.85;
    } else if (eventType === 'feedback_negative') {
      trustDelta = -0.16;
      trustFloor = 0.3;
    } else {
      trustDelta = delta > 0 ? 0.04 : -0.05;
      trustFloor = 0.3;
      trustCap = 1.85;
    }

    const normalizedDomain = extractNormalizedDomain(item);
    const publisher = (item.sourceReferences?.[0]?.publisher || '').trim();
    const trustKeys = new Set<string>();
    if (normalizedDomain) trustKeys.add(normalizedDomain);
    if (publisher && publisher.toLowerCase() !== normalizedDomain) {
      trustKeys.add(publisher);
    }
    for (const key of trustKeys) {
      const currentTrust = state.domainTrustScores[key] ?? 1.0;
      if (currentTrust <= 0.15) continue;
      const effectiveFloor = trustDelta < 0 ? Math.min(currentTrust, trustFloor) : trustFloor;
      const effectiveCap = trustDelta > 0 ? Math.max(currentTrust, trustCap) : trustCap;
      const updatedTrust = Math.max(
        effectiveFloor,
        Math.min(effectiveCap, Math.round((currentTrust + trustDelta) * 1000) / 1000)
      );
      state.domainTrustScores[key] = updatedTrust;
    }

    // Record idempotency tokens
    if (!state.appliedInteractions) {
      state.appliedInteractions = {};
    }
    state.appliedInteractions[interactionKey] = true;
    if (!state.processedInteractions) {
      state.processedInteractions = {};
    }
    state.processedInteractions[item.id] = eventType;

    state.events.unshift(event);
    if (state.events.length > 50) {
      state.events = state.events.slice(0, 50); // Keep latest 50 events
    }
    state.totalLearningCycles++;
    state.lastTunedAt = new Date().toISOString();

    this.cachedState = state;
    await appStorage.setItem(this.STORAGE_KEY, JSON.stringify(state));

    // Propagate concept, keyword, subchannel, and domain affinity into feedbackMemory
    let baseProfile = profile;
    if (eventType === 'upvote' || eventType === 'feedback_positive') {
      baseProfile = applyVoteFeedbackToProfile(profile, item, 'up');
    } else if (eventType === 'downvote' || eventType === 'feedback_negative') {
      baseProfile = applyVoteFeedbackToProfile(profile, item, 'down');
    } else if (
      eventType === 'bookmark_saved' ||
      eventType === 'completed_reading' ||
      eventType === 'note_created'
    ) {
      baseProfile = applyPositiveSignalToFeedbackMemory(profile, item);
    }

    // Update derivedWeights while keeping explicitInterests untouched
    const updatedProfile: UserProfile = {
      ...baseProfile,
      derivedWeights: {
        ...(baseProfile.derivedWeights || {}),
        [primaryTopic]: Math.round(newWeight * 100) / 100
      }
    };

    return { updatedProfile, event };
  }

  /**
   * Explains why a topic has its current weight based on learning history.
   */
  public static explainTopicEvolution(topic: TopicTag, events: LearningTelemetryEvent[]): string {
    const relevant = events.filter(e => e.topic === topic);
    if (relevant.length === 0) {
      return 'Grundkalibrierung aus dem Starter-Profil (noch keine individuellen Lesesignale).';
    }
    const positiveCount = relevant.filter(e => e.delta > 0).length;
    const negativeCount = relevant.filter(e => e.delta < 0).length;
    return `${relevant.length} Lernzyklen registriert (+${positiveCount} Bestätigungen, -${negativeCount} Korrekturen). Letzter Impuls: ${relevant[0].reason}.`;
  }
}

import { TopicTag, UserProfile } from '../domain/types';
import { classifyTopicDeterministically } from '../enrichment/batchEnricher';
import { isYouTubeShortEntry } from '../ingestion/rssParser';

export interface YouTubeSubscribedChannel {
  channelId: string;
  title: string;
  addedAt?: string;
}

export interface YouTubeTakeoutVideoSignal {
  videoId?: string;
  title: string;
  channelTitle?: string;
  channelId?: string;
  url?: string;
  timestamp?: string;
}

export interface YouTubeTakeoutParseResult {
  sourceKind: 'subscriptions_csv' | 'playlist_csv' | 'watch_history_json' | 'mixed';
  channels: YouTubeSubscribedChannel[];
  videos: YouTubeTakeoutVideoSignal[];
  skippedShortsCount: number;
}

export interface YouTubeTasteDerivation {
  subscribedChannels: YouTubeSubscribedChannel[];
  topicWeights: Partial<Record<TopicTag, number>>;
  boostedCreators: string[];
  boostedKeywords: string[];
  analyzedVideosCount: number;
  skippedShortsCount: number;
}

const TAKEOUT_STOPWORDS = new Set([
  'about', 'after', 'again', 'against', 'almost', 'alone', 'already', 'always', 'among',
  'angesehen', 'because', 'before', 'being', 'between', 'could', 'daily', 'deutsch',
  'documentary', 'doku', 'episode', 'every', 'everything', 'first', 'found', 'great',
  'having', 'history', 'hours', 'https', 'inside', 'interview', 'learn', 'making',
  'minutes', 'official', 'other', 'people', 'podcast', 'really', 'review', 'season',
  'series', 'short', 'shorts', 'should', 'simply', 'someone', 'something', 'story',
  'their', 'there', 'these', 'things', 'think', 'those', 'three', 'through', 'today',
  'truth', 'under', 'understand', 'video', 'videos', 'watch', 'watched', 'what', 'where',
  'which', 'while', 'without', 'world', 'would', 'years', 'youtube', 'über', 'warum',
  'wieso', 'wie', 'was', 'dieser', 'diese', 'dieses', 'einem', 'einen', 'einer', 'eine'
]);

const GENERIC_CREATOR_STOP = new Set([
  'youtube',
  'youtube topic',
  'various artists',
  'unknown',
  'deleted video',
  'private video'
]);

export function buildYouTubeChannelFeedUrl(channelId: string): string {
  const clean = (channelId || '').trim();
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(clean)}`;
}

function extractChannelIdFromUrlOrValue(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (/^UC[a-zA-Z0-9_-]{18,30}$/.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/(?:\/channel\/|channel_id=)(UC[a-zA-Z0-9_-]{18,30})/i);
  return match?.[1] || null;
}

function extractVideoIdFromUrlOrValue(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  const watchMatch = trimmed.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (watchMatch?.[1]) return watchMatch[1];
  const shortMatch = trimmed.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  return shortMatch?.[1] || null;
}

function parseCsvRows(rawCsv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  const text = rawCsv.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(cell.trim());
      cell = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(col => col.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some(col => col.length > 0)) {
      rows.push(row);
    }
  }
  return rows;
}

function cleanTakeoutVideoTitle(raw: string): string {
  return (raw || '')
    .replace(/^(?:Watched|Angesehen:|Gesehen:)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses Google Takeout YouTube exports completely locally on-device:
 * - `subscriptions.csv` (Channel Id, Channel Url, Channel Title)
 * - `Liked videos.csv` / playlist CSVs
 * - `watch-history.json` / generic JSON arrays
 */
export function parseYouTubeTakeoutContent(
  rawText: string,
  fileName = ''
): YouTubeTakeoutParseResult {
  const trimmed = (rawText || '').replace(/^\uFEFF/, '').trim();
  const channelsMap = new Map<string, YouTubeSubscribedChannel>();
  const videos: YouTubeTakeoutVideoSignal[] = [];
  let skippedShortsCount = 0;
  let sourceKind: YouTubeTakeoutParseResult['sourceKind'] = 'subscriptions_csv';

  if (!trimmed) {
    return { sourceKind, channels: [], videos, skippedShortsCount };
  }

  // 1. JSON format (Google Takeout watch-history.json or search-history.json)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    sourceKind = 'watch_history_json';
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const entries: Record<string, unknown>[] = Array.isArray(parsed)
        ? (parsed as Record<string, unknown>[])
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)
        ? ((parsed as { items: Record<string, unknown>[] }).items)
        : [];

      const nowIso = new Date().toISOString();
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const rawTitle = String(entry.title || '');
        const title = cleanTakeoutVideoTitle(rawTitle);
        const url = String(entry.titleUrl || entry.url || '').trim();
        const subtitles = Array.isArray(entry.subtitles)
          ? (entry.subtitles as { name?: string; url?: string }[])
          : [];
        const channelTitle = String(subtitles[0]?.name || entry.channelTitle || '').trim();
        const channelUrl = String(subtitles[0]?.url || entry.channelUrl || '').trim();
        const channelId = extractChannelIdFromUrlOrValue(channelUrl);

        if (isYouTubeShortEntry(url, title, rawTitle)) {
          skippedShortsCount++;
          continue;
        }
        if (channelId && channelTitle && !GENERIC_CREATOR_STOP.has(channelTitle.toLowerCase())) {
          if (!channelsMap.has(channelId)) {
            channelsMap.set(channelId, { channelId, title: channelTitle, addedAt: nowIso });
          }
        }
        if (title && title.length >= 6 && !/^(https?:\/\/|visited\s+)/i.test(title)) {
          videos.push({
            videoId: extractVideoIdFromUrlOrValue(url) || undefined,
            title,
            channelTitle: channelTitle || undefined,
            channelId: channelId || undefined,
            url: url || undefined,
            timestamp: typeof entry.time === 'string' ? entry.time : undefined
          });
        }
      }
      return {
        sourceKind,
        channels: [...channelsMap.values()].slice(0, 60),
        videos: videos.slice(0, 250),
        skippedShortsCount
      };
    } catch {
      // Fall through to line/CSV parsing if malformed JSON
    }
  }

  // 2. CSV format (`subscriptions.csv` or `Liked videos.csv`)
  const rows = parseCsvRows(trimmed);
  if (rows.length > 0) {
    const header = rows[0].map(c => c.toLowerCase());
    const looksLikeHeader =
      header.some(h => h.includes('channel')) ||
      header.some(h => h.includes('video')) ||
      header.some(h => h.includes('title'));

    const chIdIdx = header.findIndex(h => h.includes('channel id') || h === 'kanal-id');
    const chUrlIdx = header.findIndex(h => h.includes('channel url') || h.includes('kanal-url') || h === 'url');
    const chTitleIdx = header.findIndex(h => h.includes('channel title') || h.includes('kanaltitel') || h === 'title');
    const vidIdIdx = header.findIndex(h => h.includes('video id') || h === 'video-id');
    const vidTitleIdx = header.findIndex(h => h.includes('video title') || h.includes('videotitel'));
    const tsIdx = header.findIndex(h => h.includes('timestamp') || h.includes('zeitstempel'));

    const isPlaylist =
      vidIdIdx !== -1 ||
      vidTitleIdx !== -1 ||
      /liked|playlist|mag ich/i.test(fileName);
    sourceKind = isPlaylist ? 'playlist_csv' : 'subscriptions_csv';

    const startIdx = looksLikeHeader ? 1 : 0;
    const nowIso = new Date().toISOString();

    for (let r = startIdx; r < rows.length; r++) {
      const cols = rows[r];
      if (!cols || cols.length === 0) continue;

      const rawIdCell = chIdIdx >= 0 ? cols[chIdIdx] : cols[0] || '';
      const rawUrlCell = chUrlIdx >= 0 ? cols[chUrlIdx] : cols[1] || '';
      const resolvedChId =
        extractChannelIdFromUrlOrValue(rawIdCell) ||
        extractChannelIdFromUrlOrValue(rawUrlCell);
      const rawTitleCell =
        (chTitleIdx >= 0 ? cols[chTitleIdx] : '') ||
        (cols.length >= 3 ? cols[2] : '') ||
        (cols.length === 2 && !resolvedChId ? cols[1] : '');
      const cleanChTitle = rawTitleCell.trim();

      if (resolvedChId && cleanChTitle && !GENERIC_CREATOR_STOP.has(cleanChTitle.toLowerCase())) {
        if (!channelsMap.has(resolvedChId)) {
          channelsMap.set(resolvedChId, {
            channelId: resolvedChId,
            title: cleanChTitle,
            addedAt: nowIso
          });
        }
      }

      const rawVideoId = vidIdIdx >= 0 ? extractVideoIdFromUrlOrValue(cols[vidIdIdx] || '') : null;
      const rawVideoTitle = cleanTakeoutVideoTitle(
        (vidTitleIdx >= 0 ? cols[vidTitleIdx] : '') ||
          (isPlaylist && chTitleIdx >= 0 ? cols[chTitleIdx] : '')
      );
      const videoUrl = rawVideoId ? `https://www.youtube.com/watch?v=${rawVideoId}` : rawUrlCell;

      if (isYouTubeShortEntry(videoUrl, rawVideoTitle, rawTitleCell)) {
        skippedShortsCount++;
        continue;
      }

      if (rawVideoId || (isPlaylist && rawVideoTitle.length >= 6)) {
        videos.push({
          videoId: rawVideoId || undefined,
          title: rawVideoTitle || (resolvedChId ? `Video von ${cleanChTitle}` : `YouTube Video ${rawVideoId}`),
          channelTitle: cleanChTitle || undefined,
          channelId: resolvedChId || undefined,
          url: videoUrl || undefined,
          timestamp: tsIdx >= 0 ? cols[tsIdx] : undefined
        });
      }
    }
  }

  return {
    sourceKind,
    channels: [...channelsMap.values()].slice(0, 60),
    videos: videos.slice(0, 250),
    skippedShortsCount
  };
}

/**
 * Derives balanced topic affinities, top creators, and concept keywords from parsed Takeout signals
 * while enforcing an anti-bubble cap (<= 0.88) so personal tastes never build an echo chamber.
 */
export function deriveTasteFromYouTubeTakeout(
  parsed: YouTubeTakeoutParseResult
): YouTubeTasteDerivation {
  const topicCounts = new Map<TopicTag, number>();
  const creatorCounts = new Map<string, number>();
  const keywordCounts = new Map<string, number>();

  const scoreTextTokens = (text: string, weight = 1) => {
    const tokens = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
      .split(/\s+/)
      .map(t => t.replace(/^-+|-+$/g, ''))
      .filter(t => t.length >= 4 && !TAKEOUT_STOPWORDS.has(t) && !/^\d+$/.test(t));
    for (const tok of tokens) {
      keywordCounts.set(tok, (keywordCounts.get(tok) || 0) + weight);
    }
  };

  for (const ch of parsed.channels) {
    const creator = ch.title.trim();
    if (creator && !GENERIC_CREATOR_STOP.has(creator.toLowerCase())) {
      creatorCounts.set(creator, (creatorCounts.get(creator) || 0) + 2);
    }
    const topic = classifyTopicDeterministically(creator, creator, 'science_society');
    topicCounts.set(topic, (topicCounts.get(topic) || 0) + 1);
    scoreTextTokens(creator, 1);
  }

  for (const v of parsed.videos) {
    if (v.channelTitle && !GENERIC_CREATOR_STOP.has(v.channelTitle.toLowerCase())) {
      creatorCounts.set(v.channelTitle, (creatorCounts.get(v.channelTitle) || 0) + 1);
    }
    const combined = `${v.title} ${v.channelTitle || ''}`.trim();
    if (combined.length >= 8) {
      const topic = classifyTopicDeterministically(v.title, v.channelTitle || '', 'science_society');
      topicCounts.set(topic, (topicCounts.get(topic) || 0) + 1);
      scoreTextTokens(v.title, 1);
    }
  }

  const maxTopicCount = Math.max(1, ...topicCounts.values());
  const topicWeights: Partial<Record<TopicTag, number>> = {};
  for (const [topic, count] of topicCounts.entries()) {
    const normalized = 0.50 + Math.min(0.38, (count / maxTopicCount) * 0.38);
    topicWeights[topic] = Math.round(Math.min(0.88, normalized) * 100) / 100;
  }

  const boostedCreators = [...creatorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name]) => name);

  const boostedKeywords = [...keywordCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([kw]) => kw);

  return {
    subscribedChannels: parsed.channels.slice(0, 60),
    topicWeights,
    boostedCreators,
    boostedKeywords,
    analyzedVideosCount: parsed.videos.length,
    skippedShortsCount: parsed.skippedShortsCount
  };
}

/**
 * Merges a parsed YouTube Takeout taste derivation cleanly into a UserProfile
 * using a gentle 30% blend on `derivedWeights` and storing subscribed channels locally.
 */
export function mergeYouTubeTasteIntoProfile(
  profile: UserProfile,
  derivation: YouTubeTasteDerivation
): UserProfile {
  const existingMap = new Map<string, YouTubeSubscribedChannel>();
  for (const ch of profile.subscribedYouTubeChannels || []) {
    if (ch?.channelId) existingMap.set(ch.channelId, ch);
  }
  for (const ch of derivation.subscribedChannels) {
    if (ch?.channelId) existingMap.set(ch.channelId, ch);
  }
  const subscribedYouTubeChannels = [...existingMap.values()].slice(0, 60);

  const nextDerivedWeights: Record<string, number> = { ...(profile.derivedWeights || {}) };
  for (const [topic, weight] of Object.entries(derivation.topicWeights)) {
    if (typeof weight !== 'number') continue;
    const base =
      typeof nextDerivedWeights[topic] === 'number'
        ? nextDerivedWeights[topic]
        : profile.explicitInterests?.[topic as TopicTag] ?? 0.5;
    const blended = Math.max(0.10, Math.min(0.92, base * 0.70 + weight * 0.30));
    nextDerivedWeights[topic] = Math.round(blended * 100) / 100;
  }

  const nextBoostedAuthors = { ...(profile.feedbackMemory?.boostedAuthors || {}) };
  for (const creator of derivation.boostedCreators) {
    nextBoostedAuthors[creator] = Math.min(6, (nextBoostedAuthors[creator] || 0) + 1);
  }

  const nextBoostedKeywords = { ...(profile.feedbackMemory?.boostedKeywords || {}) };
  for (const kw of derivation.boostedKeywords) {
    nextBoostedKeywords[kw] = Math.min(6, (nextBoostedKeywords[kw] || 0) + 1);
  }

  return {
    ...profile,
    subscribedYouTubeChannels,
    derivedWeights: nextDerivedWeights,
    feedbackMemory: {
      ...profile.feedbackMemory,
      boostedAuthors: nextBoostedAuthors,
      boostedKeywords: nextBoostedKeywords
    }
  };
}

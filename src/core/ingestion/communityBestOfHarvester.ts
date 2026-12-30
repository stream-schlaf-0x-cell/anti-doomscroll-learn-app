import { stripLemmyPrefix } from './lemmyText';
import { CommunityHighlight, FeedItem, TopicTag, TOPIC_SPACE_MAP } from '../domain/types';
import {
  classifyTopicDeterministically,
  isCrypticOrLowValueAggregatorStub,
  isDoomscrollOrOffTopicNoise,
  isPaywalledOrUnreadableStub,
  isSupportedFeedLanguage
} from '../enrichment/batchEnricher';
import { isYouTubeShortEntry, parseFeedXml } from './rssParser';

export interface HnSearchHit {
  objectID: string;
  title?: string;
  url?: string;
  author?: string;
  points?: number;
  num_comments?: number;
  created_at?: string;
  story_text?: string;
}

export interface HnItemChild {
  id?: number | string;
  author?: string;
  text?: string;
  points?: number;
}

export interface LobstersEntry {
  short_id: string;
  title: string;
  url?: string;
  created_at?: string;
  score: number;
  comment_count?: number;
  comments_url?: string;
  submitter_user?: string | { username?: string };
  tags?: string[];
  description_plain?: string;
}

export interface LemmyPostEntry {
  post?: {
    id: number;
    name: string;
    url?: string;
    body?: string;
    published?: string;
    ap_id?: string;
    removed?: boolean;
    deleted?: boolean;
    nsfw?: boolean;
  };
  creator?: { name?: string };
  community?: { name?: string; title?: string };
  counts?: { score?: number; comments?: number };
}

export interface LemmyCommentEntry {
  comment?: {
    id: number;
    content?: string;
    ap_id?: string;
    deleted?: boolean;
    removed?: boolean;
  };
  creator?: { name?: string };
  counts?: { score?: number };
}

export interface RedditPostRaw {
  id: string;
  title: string;
  url?: string;
  permalink?: string;
  selftext?: string;
  author?: string;
  subreddit?: string;
  score?: number;
  num_comments?: number;
  created_utc?: number;
  over_18?: boolean;
}

const DEFAULT_COMMUNITY_UA =
  'AtemNewsroom/1.0 (+https://github.com/stream-schlaf-0x-cell/anti-doomscroll-learn-app)';

const PAYWALLED_HOST_REGEX =
  /(?:^|\.)(spiegel\.de|sueddeutsche\.de|faz\.net|zeit\.de|lvz\.de|handelsblatt\.com|welt\.de|nytimes\.com|ft\.com|wsj\.com|economist\.com|bloomberg\.com|theatlantic\.com|newyorker\.com|wired\.com|technologyreview\.com)$/i;

const PRIORITY_REDDIT_SUBREDDITS = [
  'accelerate',
  'DepthHub',
  'TrueReddit',
  'Foodforthought',
  'askphilosophy',
  'PhilosophyofScience',
  'LocalLLaMA',
  'synthesizers',
  'Meditation'
] as const;

const LEMMY_COMMUNITIES = [
  'philosophy',
  'science',
  'technology',
  'meditation',
  'futurology'
] as const;

function stripHtmlClean(input: string | null | undefined): string {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<p\s*\/?>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number.parseInt(n, 10);
      return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isAllowedCommunityTargetUrl(url: string, title: string): boolean {
  const cleanUrl = (url || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) return false;
  if (isYouTubeShortEntry(cleanUrl, title, '')) return false;
  const host = extractHostname(cleanUrl);
  if (!host || PAYWALLED_HOST_REGEX.test(host)) return false;
  if (/\.(?:pdf|png|jpg|jpeg|gif|webp|mp4|webm|zip|tar\.gz)(?:\?|$)/i.test(cleanUrl)) {
    return false;
  }
  return true;
}

function truncateClean(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars - 1);
  const idx = slice.lastIndexOf(' ');
  return `${(idx > maxChars * 0.55 ? slice.slice(0, idx) : slice).trim()}…`;
}

export function extractSubstantiveHnHighlights(
  children: HnItemChild[] | undefined,
  maxHighlights = 2
): CommunityHighlight[] {
  if (!Array.isArray(children)) return [];
  const highlights: CommunityHighlight[] = [];
  for (const child of children) {
    if (highlights.length >= maxHighlights) break;
    const cleaned = stripHtmlClean(child?.text).replace(/\s+/g, ' ').trim();
    if (cleaned.length < 90) continue;
    if (/^\[(?:dead|flagged|deleted)\]$/i.test(cleaned)) continue;
    const author = (child?.author || 'hn_reader').trim();
    highlights.push({
      author,
      platform: 'Hacker News',
      ...(typeof child?.points === 'number' && child.points >= 0 ? { score: child.points } : {}),
      excerpt: truncateClean(cleaned, 340),
      ...(child?.id ? { url: `https://news.ycombinator.com/item?id=${child.id}` } : {})
    });
  }
  return highlights;
}

export function buildHackerNewsBestItem(
  hit: HnSearchHit,
  highlights: CommunityHighlight[],
  editionDate: string
): FeedItem | null {
  const title = stripHtmlClean(hit?.title || '');
  const externalUrl = (hit?.url || '').trim();
  const points = typeof hit?.points === 'number' ? hit.points : 0;
  if (!hit?.objectID || !title || title.length < 12 || points < 50) return null;
  if (!isAllowedCommunityTargetUrl(externalUrl, title)) return null;
  if (isCrypticOrLowValueAggregatorStub({ title, canonicalUrl: externalUrl })) return null;

  const storyText = stripHtmlClean(hit.story_text || '');
  if (!isSupportedFeedLanguage(title, storyText)) return null;

  const host = extractHostname(externalUrl) || 'news.ycombinator.com';
  const commentsCount = typeof hit.num_comments === 'number' ? hit.num_comments : 0;
  const discussionUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
  const highlightSummary = highlights.map(h => `${h.author}: „${h.excerpt}“`).join('\n\n');
  const feedLead =
    storyText.length >= 150
      ? truncateClean(storyText, 420)
      : highlights.length > 0
      ? truncateClean(
          `${highlights[0].excerpt} — Ausgewählt über Hacker News (${points} Punkte, ${commentsCount} Kommentare).`,
          420
        )
      : `Von der Hacker-News-Community mit ${points} Punkten und ${commentsCount} Kommentaren auf ${host} hervorgehoben: „${title}“. Eine vertiefte Perspektive jenseits flüchtiger Schlagzeilen.`;

  const bodyText = [storyText || feedLead, highlightSummary ? `Stimmen aus der Diskussion:\n${highlightSummary}` : '']
    .filter(Boolean)
    .join('\n\n');

  const primaryTopic = classifyTopicDeterministically(title, `${storyText} ${highlightSummary}`, 'ai_apple');
  const space = TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/acceleration';
  const pubAt = hit.created_at && !Number.isNaN(Date.parse(hit.created_at))
    ? new Date(hit.created_at).toISOString()
    : new Date().toISOString();
  const nowIso = new Date().toISOString();

  const item: FeedItem = {
    id: `community-hn-${hit.objectID}`,
    type: 'deep_dive',
    format: 'sourced_update',
    title,
    subtitle: `Hacker News Best-of • ${points} Punkte (${host})`,
    feedText: feedLead,
    articleBody: bodyText,
    body: bodyText,
    topics: [primaryTopic, 'science_society'].filter((t, idx, arr) => arr.indexOf(t) === idx) as TopicTag[],
    primaryTopic,
    sourceReferences: [
      {
        title,
        publisher: host,
        author: hit.author || host,
        originalUrl: externalUrl,
        publicationTimestamp: pubAt,
        retrievalTimestamp: nowIso,
        isVerified: true
      }
    ],
    publishedAt: pubAt,
    publicationDateReliable: Boolean(hit.created_at),
    firstSeenAt: nowIso,
    generatedAt: nowIso,
    estimatedReadingMinutes: Math.max(2, Math.ceil(bodyText.split(/\s+/).length / 180)),
    relevanceExplanation: `Community-validiertes Fundstück (Hacker News: ${points} Punkte).`,
    contentStatus: 'scientific_analysis',
    isDailyEdition: false,
    editionDate,
    isTeachingRelated: primaryTopic === 'german_didactics',
    isChallengingPerspective: false,
    isDemonstration: false,
    aiAssisted: false,
    factReviewStatus: 'community_discussion',
    provenanceSummary: `Hacker News (${points} Punkte, ${commentsCount} Kommentare) -> ${host}`,
    wordCount: Math.max(30, bodyText.split(/\s+/).filter(Boolean).length),
    evidenceTier: 'publisher_excerpt',
    contentOrigin: 'live_ingested',
    contentHash: `community-hn-${hit.objectID}`,
    canonicalUrl: externalUrl,
    space,
    flair: TOPIC_SPACE_MAP[primaryTopic]?.flair || 'Community Best-of',
    keyInsight: highlights[0]?.excerpt ? truncateClean(highlights[0].excerpt, 180) : title,
    upvotesCount: 0,
    awardsCount: { gold: 0, brain: 0, spark: 0 },
    sourceTrustLevel: 'community_curated',
    sourceDomain: host,
    sourceBroadcasterName: host,
    externalCommunityScore: {
      platform: 'Hacker News',
      points,
      commentsCount,
      discussionUrl
    },
    ...(highlights.length > 0 ? { communityHighlights: highlights } : {}),
    comments: []
  };

  if (isDoomscrollOrOffTopicNoise(item) || isPaywalledOrUnreadableStub(item)) {
    return null;
  }
  return item;
}

export function buildLobstersBestItem(
  entry: LobstersEntry,
  editionDate: string
): FeedItem | null {
  const title = stripHtmlClean(entry?.title || '');
  const externalUrl = (entry?.url || '').trim();
  const points = typeof entry?.score === 'number' ? entry.score : 0;
  if (!entry?.short_id || !title || title.length < 12 || points < 12) return null;
  if (!isAllowedCommunityTargetUrl(externalUrl, title)) return null;
  if (isCrypticOrLowValueAggregatorStub({ title, canonicalUrl: externalUrl })) return null;

  const desc = stripHtmlClean(entry.description_plain || '');
  const tagText = Array.isArray(entry.tags) ? entry.tags.join(', ') : '';
  if (!isSupportedFeedLanguage(title, desc)) return null;

  const host = extractHostname(externalUrl) || 'lobste.rs';
  const commentsCount = typeof entry.comment_count === 'number' ? entry.comment_count : 0;
  const discussionUrl = entry.comments_url || `https://lobste.rs/s/${entry.short_id}`;
  const submitter =
    typeof entry.submitter_user === 'string'
      ? entry.submitter_user
      : entry.submitter_user?.username || host;
  const bodyLead =
    desc.length >= 145
      ? truncateClean(desc, 420)
      : `Kuratierte Entdeckung aus der Lobste.rs-Redaktion (${points} Punkte, Tags: ${tagText || 'systems'}) von ${host}: „${title}“. Technischer Tiefgang ohne oberflächlichen Hype.`;

  const primaryTopic = classifyTopicDeterministically(title, `${desc} ${tagText}`, 'ai_apple');
  const space = TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/acceleration';
  const pubAt = entry.created_at && !Number.isNaN(Date.parse(entry.created_at))
    ? new Date(entry.created_at).toISOString()
    : new Date().toISOString();
  const nowIso = new Date().toISOString();

  const item: FeedItem = {
    id: `community-lobsters-${entry.short_id}`,
    type: 'deep_dive',
    format: 'sourced_update',
    title,
    subtitle: `Lobste.rs Best-of • ${points} Punkte (${host})`,
    feedText: bodyLead,
    articleBody: bodyLead,
    body: bodyLead,
    topics: [primaryTopic],
    primaryTopic,
    sourceReferences: [
      {
        title,
        publisher: host,
        author: submitter,
        originalUrl: externalUrl,
        publicationTimestamp: pubAt,
        retrievalTimestamp: nowIso,
        isVerified: true
      }
    ],
    publishedAt: pubAt,
    publicationDateReliable: Boolean(entry.created_at),
    firstSeenAt: nowIso,
    generatedAt: nowIso,
    estimatedReadingMinutes: Math.max(2, Math.ceil(bodyLead.split(/\s+/).length / 180)),
    relevanceExplanation: `Technisch kuratiert auf Lobste.rs (${points} Punkte).`,
    contentStatus: 'scientific_analysis',
    isDailyEdition: false,
    editionDate,
    isTeachingRelated: primaryTopic === 'german_didactics',
    isChallengingPerspective: false,
    isDemonstration: false,
    aiAssisted: false,
    factReviewStatus: 'community_discussion',
    provenanceSummary: `Lobste.rs (${points} Punkte, ${commentsCount} Kommentare) -> ${host}`,
    wordCount: Math.max(25, bodyLead.split(/\s+/).filter(Boolean).length),
    evidenceTier: 'publisher_excerpt',
    contentOrigin: 'live_ingested',
    contentHash: `community-lobsters-${entry.short_id}`,
    canonicalUrl: externalUrl,
    space,
    flair: TOPIC_SPACE_MAP[primaryTopic]?.flair || 'Systems & Essay',
    keyInsight: title,
    upvotesCount: 0,
    awardsCount: { gold: 0, brain: 0, spark: 0 },
    sourceTrustLevel: 'community_curated',
    sourceDomain: host,
    sourceBroadcasterName: host,
    externalCommunityScore: {
      platform: 'Lobsters',
      points,
      commentsCount,
      discussionUrl
    },
    comments: []
  };

  if (isDoomscrollOrOffTopicNoise(item) || isPaywalledOrUnreadableStub(item)) {
    return null;
  }
  return item;
}

export function buildLemmyBestItem(
  entry: LemmyPostEntry,
  highlights: CommunityHighlight[],
  editionDate: string
): FeedItem | null {
  const post = entry?.post;
  if (!post || !post.id || post.removed || post.deleted || post.nsfw) return null;
  const title = stripHtmlClean(post.name || '');
  const externalUrl = (post.url || '').trim();
  const points = typeof entry?.counts?.score === 'number' ? entry.counts.score : 0;
  if (!title || title.length < 12 || points < 15) return null;

  const selfBody = stripLemmyPrefix(stripHtmlClean(post.body || ''));
  const hasExternal = isAllowedCommunityTargetUrl(externalUrl, title);
  if (!hasExternal && selfBody.length < 220) return null;
  if (isCrypticOrLowValueAggregatorStub({ title, canonicalUrl: externalUrl || post.ap_id })) return null;
  if (!isSupportedFeedLanguage(title, selfBody)) return null;

  const communityName = entry?.community?.name || 'lemmy';
  const targetUrl = hasExternal ? externalUrl : (post.ap_id || `https://lemmy.world/post/${post.id}`);
  const host = extractHostname(targetUrl) || 'lemmy.world';
  const commentsCount = typeof entry?.counts?.comments === 'number' ? entry.counts.comments : 0;
  const discussionUrl = post.ap_id || `https://lemmy.world/post/${post.id}`;

  const feedLead =
    selfBody.length >= 160
      ? truncateClean(selfBody, 420)
      : highlights.length > 0
      ? truncateClean(
          `${highlights[0].excerpt} — Diskutiert in c/${communityName} auf Lemmy (${points} Punkte).`,
          420
        )
      : `Wochenfavorit in Lemmy c/${communityName} (${points} Punkte, ${commentsCount} Kommentare) auf ${host}: „${title}“.`;

  const highlightBlock = highlights.map(h => `${h.author}: „${h.excerpt}“`).join('\n\n');
  const fullBody = [selfBody || feedLead, highlightBlock ? `Top-Kommentare aus c/${communityName}:\n${highlightBlock}` : '']
    .filter(Boolean)
    .join('\n\n');

  const fallbackTopic: TopicTag =
    communityName === 'philosophy'
      ? 'philosophy_ethics'
      : communityName === 'meditation'
      ? 'contemplation_mind'
      : communityName === 'technology' || communityName === 'futurology'
      ? 'ai_apple'
      : 'science_society';
  const primaryTopic = classifyTopicDeterministically(title, `${selfBody} ${highlightBlock}`, fallbackTopic);
  const space = TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/serendipity';
  const pubAt = post.published && !Number.isNaN(Date.parse(post.published))
    ? new Date(post.published).toISOString()
    : new Date().toISOString();
  const nowIso = new Date().toISOString();

  const item: FeedItem = {
    id: `community-lemmy-${post.id}`,
    type: 'perspective',
    format: 'perspective_disagreement',
    title,
    subtitle: `Lemmy c/${communityName} • ${points} Punkte (${host})`,
    feedText: feedLead,
    articleBody: fullBody,
    body: fullBody,
    topics: [primaryTopic],
    primaryTopic,
    sourceReferences: [
      {
        title,
        publisher: hasExternal ? host : `Lemmy c/${communityName}`,
        author: entry?.creator?.name || `c/${communityName}`,
        originalUrl: targetUrl,
        publicationTimestamp: pubAt,
        retrievalTimestamp: nowIso,
        isVerified: true
      }
    ],
    publishedAt: pubAt,
    publicationDateReliable: Boolean(post.published),
    firstSeenAt: nowIso,
    generatedAt: nowIso,
    estimatedReadingMinutes: Math.max(2, Math.ceil(fullBody.split(/\s+/).length / 180)),
    relevanceExplanation: `Best-of der Woche in Lemmy c/${communityName} (${points} Punkte).`,
    contentStatus: 'philosophical_perspective',
    isDailyEdition: false,
    editionDate,
    isTeachingRelated: primaryTopic === 'german_didactics',
    isChallengingPerspective: true,
    isDemonstration: false,
    aiAssisted: false,
    factReviewStatus: 'community_discussion',
    provenanceSummary: `Lemmy c/${communityName} (${points} Punkte) -> ${host}`,
    wordCount: Math.max(30, fullBody.split(/\s+/).filter(Boolean).length),
    evidenceTier: 'publisher_excerpt',
    contentOrigin: 'live_ingested',
    contentHash: `community-lemmy-${post.id}`,
    canonicalUrl: targetUrl,
    space,
    flair: `c/${communityName}`,
    keyInsight: highlights[0]?.excerpt ? truncateClean(highlights[0].excerpt, 180) : title,
    upvotesCount: 0,
    awardsCount: { gold: 0, brain: 0, spark: 0 },
    sourceTrustLevel: 'community_curated',
    sourceDomain: host,
    sourceBroadcasterName: hasExternal ? host : `Lemmy c/${communityName}`,
    externalCommunityScore: {
      platform: 'Lemmy',
      points,
      commentsCount,
      discussionUrl
    },
    ...(highlights.length > 0 ? { communityHighlights: highlights } : {}),
    comments: []
  };

  if (isDoomscrollOrOffTopicNoise(item) || isPaywalledOrUnreadableStub(item)) {
    return null;
  }
  return item;
}

export function buildRedditOAuthItem(
  post: RedditPostRaw,
  highlights: CommunityHighlight[],
  editionDate: string
): FeedItem | null {
  if (!post?.id || post.over_18) return null;
  const title = stripHtmlClean(post.title || '');
  const sub = (post.subreddit || 'DepthHub').trim();
  const points = typeof post.score === 'number' ? post.score : 0;
  if (!title || title.length < 12 || points < 20) return null;

  const selfText = stripHtmlClean(post.selftext || '');
  const permalinkUrl = post.permalink ? `https://www.reddit.com${post.permalink}` : 'https://www.reddit.com';
  const rawExternal = (post.url || '').trim();
  const hasExternal = Boolean(rawExternal) && !/reddit\.com|redd\.it/i.test(rawExternal) && isAllowedCommunityTargetUrl(rawExternal, title);
  const targetUrl = hasExternal ? rawExternal : permalinkUrl;
  if (!hasExternal && selfText.length < 220) return null;
  if (isCrypticOrLowValueAggregatorStub({ title, canonicalUrl: targetUrl })) return null;
  if (!isSupportedFeedLanguage(title, selfText)) return null;

  const host = hasExternal ? extractHostname(targetUrl) : `reddit.com`;
  const commentsCount = typeof post.num_comments === 'number' ? post.num_comments : 0;
  const feedLead =
    selfText.length >= 160
      ? truncateClean(selfText, 420)
      : highlights.length > 0
      ? truncateClean(`${highlights[0].excerpt} — r/${sub} (${points} Upvotes).`, 420)
      : `Top-Beitrag der Woche in r/${sub} (${points} Upvotes, ${commentsCount} Kommentare): „${title}“.`;
  const highlightBlock = highlights.map(h => `${h.author}: „${h.excerpt}“`).join('\n\n');
  const fullBody = [selfText || feedLead, highlightBlock ? `Top-Kommentare aus r/${sub}:\n${highlightBlock}` : '']
    .filter(Boolean)
    .join('\n\n');

  const fallbackTopic: TopicTag =
    /accelerate|localllama/i.test(sub)
      ? 'ai_apple'
      : /synth/i.test(sub)
      ? 'sound_synthesis'
      : /meditation/i.test(sub)
      ? 'contemplation_mind'
      : 'philosophy_ethics';
  const primaryTopic = classifyTopicDeterministically(title, `${selfText} ${highlightBlock}`, fallbackTopic);
  const space = TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/dialektik';
  const pubAt = post.created_utc ? new Date(post.created_utc * 1000).toISOString() : new Date().toISOString();
  const nowIso = new Date().toISOString();

  const item: FeedItem = {
    id: `community-reddit-${post.id}`,
    type: 'perspective',
    format: 'perspective_disagreement',
    title,
    subtitle: `Reddit r/${sub} • ${points} Upvotes`,
    feedText: feedLead,
    articleBody: fullBody,
    body: fullBody,
    topics: [primaryTopic],
    primaryTopic,
    sourceReferences: [
      {
        title,
        publisher: hasExternal ? host : `Reddit r/${sub}`,
        author: post.author || `r/${sub}`,
        originalUrl: targetUrl,
        publicationTimestamp: pubAt,
        retrievalTimestamp: nowIso,
        isVerified: true
      }
    ],
    publishedAt: pubAt,
    publicationDateReliable: Boolean(post.created_utc),
    firstSeenAt: nowIso,
    generatedAt: nowIso,
    estimatedReadingMinutes: Math.max(2, Math.ceil(fullBody.split(/\s+/).length / 180)),
    relevanceExplanation: `Reddit Top-Beitrag in r/${sub} (${points} Upvotes).`,
    contentStatus: 'philosophical_perspective',
    isDailyEdition: false,
    editionDate,
    isTeachingRelated: primaryTopic === 'german_didactics',
    isChallengingPerspective: true,
    isDemonstration: false,
    aiAssisted: false,
    factReviewStatus: 'community_discussion',
    provenanceSummary: `Reddit r/${sub} (${points} Upvotes, ${commentsCount} Kommentare)`,
    wordCount: Math.max(35, fullBody.split(/\s+/).filter(Boolean).length),
    evidenceTier: 'publisher_excerpt',
    contentOrigin: 'live_ingested',
    contentHash: `community-reddit-${post.id}`,
    canonicalUrl: targetUrl,
    space,
    flair: `r/${sub}`,
    keyInsight: highlights[0]?.excerpt ? truncateClean(highlights[0].excerpt, 180) : title,
    upvotesCount: 0,
    awardsCount: { gold: 0, brain: 0, spark: 0 },
    sourceTrustLevel: 'community_curated',
    sourceDomain: host,
    sourceBroadcasterName: `r/${sub}`,
    externalCommunityScore: {
      platform: 'Reddit',
      points,
      commentsCount,
      discussionUrl: permalinkUrl
    },
    ...(highlights.length > 0 ? { communityHighlights: highlights } : {}),
    comments: []
  };

  if (isDoomscrollOrOffTopicNoise(item) || isPaywalledOrUnreadableStub(item)) {
    return null;
  }
  return item;
}

async function fetchJsonSafe<T>(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': DEFAULT_COMMUNITY_UA,
        Accept: 'application/json',
        ...headers
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchHackerNewsBestEssays(editionDate: string): Promise<FeedItem[]> {
  const url = 'https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>=150&hitsPerPage=24';
  const data = await fetchJsonSafe<{ hits?: HnSearchHit[] }>(url, 8000);
  const hits = Array.isArray(data?.hits) ? data.hits : [];
  const candidates = hits.filter(h => buildHackerNewsBestItem(h, [], editionDate) !== null).slice(0, 10);

  const items = await Promise.all(
    candidates.map(async hit => {
      const detail = await fetchJsonSafe<{ children?: HnItemChild[] }>(
        `https://hn.algolia.com/api/v1/items/${hit.objectID}`,
        4500
      );
      const highlights = extractSubstantiveHnHighlights(detail?.children, 2);
      return buildHackerNewsBestItem(hit, highlights, editionDate);
    })
  );

  return items.filter((it): it is FeedItem => it !== null);
}

export async function fetchLobstersHottestEssays(editionDate: string): Promise<FeedItem[]> {
  const data = await fetchJsonSafe<LobstersEntry[]>('https://lobste.rs/hottest.json', 7000);
  if (!Array.isArray(data)) return [];
  const items: FeedItem[] = [];
  for (const entry of data) {
    if (items.length >= 10) break;
    const built = buildLobstersBestItem(entry, editionDate);
    if (built) items.push(built);
  }
  return items;
}

export async function fetchLemmyTopWeekGems(editionDate: string): Promise<FeedItem[]> {
  const lists = await Promise.all(
    LEMMY_COMMUNITIES.map(async comm => {
      const res = await fetchJsonSafe<{ posts?: LemmyPostEntry[] }>(
        `https://lemmy.world/api/v3/post/list?community_name=${encodeURIComponent(comm)}&sort=TopWeek&limit=6`,
        7000
      );
      return (res?.posts || []).slice(0, 4);
    })
  );

  const flatCandidates = lists.flat().filter(entry => buildLemmyBestItem(entry, [], editionDate) !== null);
  const deduped = new Map<number, LemmyPostEntry>();
  for (const cand of flatCandidates) {
    const pid = cand.post?.id;
    if (pid && !deduped.has(pid)) deduped.set(pid, cand);
  }

  const topEntries = [...deduped.values()].slice(0, 8);
  const items = await Promise.all(
    topEntries.map(async entry => {
      const pid = entry.post!.id;
      const commentRes = await fetchJsonSafe<{ comments?: LemmyCommentEntry[] }>(
        `https://lemmy.world/api/v3/comment/list?post_id=${pid}&sort=Top&limit=5`,
        4500
      );
      const highlights: CommunityHighlight[] = [];
      for (const c of commentRes?.comments || []) {
        if (highlights.length >= 2) break;
        if (c.comment?.deleted || c.comment?.removed) continue;
        const clean = stripHtmlClean(c.comment?.content).replace(/\s+/g, ' ').trim();
        if (clean.length < 90) continue;
        highlights.push({
          author: c.creator?.name || 'lemmy_user',
          platform: 'Lemmy',
          ...(typeof c.counts?.score === 'number' ? { score: c.counts.score } : {}),
          excerpt: truncateClean(clean, 340),
          ...(c.comment?.ap_id ? { url: c.comment.ap_id } : {})
        });
      }
      return buildLemmyBestItem(entry, highlights, editionDate);
    })
  );

  return items.filter((it): it is FeedItem => it !== null);
}

export async function fetchKagiSmallwebGems(editionDate: string): Promise<FeedItem[]> {
  try {
    const res = await fetch('https://kagi.com/api/v1/smallweb/feed/', {
      headers: { 'User-Agent': DEFAULT_COMMUNITY_UA },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const parsedEntries = parseFeedXml(xml, 'kagi-smallweb').slice(0, 30);
    const items: FeedItem[] = [];
    const nowIso = new Date().toISOString();

    for (let i = 0; i < parsedEntries.length; i++) {
      if (items.length >= 12) break;
      const e = parsedEntries[i];
      const title = stripHtmlClean(e.title || '');
      const url = (e.link || '').trim();
      const content = stripHtmlClean(e.fullContentMarkdown || e.fullContent || e.summary || '');
      if (!title || title.length < 12 || !isAllowedCommunityTargetUrl(url, title)) continue;
      if (isCrypticOrLowValueAggregatorStub({ title, canonicalUrl: url })) continue;
      if (content.length < 140 || !isSupportedFeedLanguage(title, content)) continue;

      const host = extractHostname(url) || 'kagi.com';
      const primaryTopic = classifyTopicDeterministically(title, content, 'philosophy_ethics');
      const space = TOPIC_SPACE_MAP[primaryTopic]?.space || 'c/books';
      const pubAt =
        e.publishedAt && !Number.isNaN(Date.parse(e.publishedAt))
          ? new Date(e.publishedAt).toISOString()
          : nowIso;
      const idSlug = `${host}-${title}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);

      const item: FeedItem = {
        id: `community-smallweb-${idSlug}-${i}`,
        type: 'deep_dive',
        format: 'long_invitation',
        title,
        subtitle: `Kagi Smallweb • ${host}`,
        feedText: truncateClean(content, 420),
        articleBody: content,
        body: content,
        topics: [primaryTopic],
        primaryTopic,
        sourceReferences: [
          {
            title,
            publisher: e.author || host,
            author: e.author || host,
            originalUrl: url,
            publicationTimestamp: pubAt,
            retrievalTimestamp: nowIso,
            isVerified: true
          }
        ],
        publishedAt: pubAt,
        publicationDateReliable: Boolean(e.publishedAt),
        firstSeenAt: nowIso,
        generatedAt: nowIso,
        estimatedReadingMinutes: Math.max(2, Math.ceil(content.split(/\s+/).length / 180)),
        relevanceExplanation: `Unabhängiger Web-Essay aus Kagi Smallweb (${host}).`,
        contentStatus: 'editorial_briefing',
        isDailyEdition: false,
        editionDate,
        isTeachingRelated: primaryTopic === 'german_didactics',
        isChallengingPerspective: false,
        isDemonstration: false,
        ...(e.imageUrl ? { imageUrl: e.imageUrl } : {}),
        aiAssisted: false,
        factReviewStatus: 'curated_illustrative',
        provenanceSummary: `Kagi Smallweb -> ${host}`,
        wordCount: Math.max(30, content.split(/\s+/).filter(Boolean).length),
        evidenceTier: 'publisher_excerpt',
        contentOrigin: 'live_ingested',
        contentHash: `smallweb-${idSlug}-${i}`,
        canonicalUrl: url,
        space,
        flair: TOPIC_SPACE_MAP[primaryTopic]?.flair || 'Smallweb Essay',
        keyInsight: title,
        upvotesCount: 0,
        awardsCount: { gold: 0, brain: 0, spark: 0 },
        sourceTrustLevel: 'deep_essay',
        sourceDomain: host,
        sourceBroadcasterName: e.author || host,
        comments: []
      };

      if (!isDoomscrollOrOffTopicNoise(item) && !isPaywalledOrUnreadableStub(item)) {
        items.push(item);
      }
    }
    return items;
  } catch {
    return [];
  }
}

export async function fetchOptionalRedditOAuthTop(
  editionDate: string,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): Promise<FeedItem[]> {
  const clientId = (env.REDDIT_CLIENT_ID || '').trim();
  const clientSecret = (env.REDDIT_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    return [];
  }

  try {
    const basicAuth =
      typeof Buffer !== 'undefined'
        ? Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
        : '';
    if (!basicAuth) return [];

    const tokenRes = await fetch('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DEFAULT_COMMUNITY_UA
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(6000)
    });
    if (!tokenRes.ok) return [];
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    const accessToken = tokenJson?.access_token;
    if (!accessToken) return [];

    const subResults = await Promise.allSettled(
      PRIORITY_REDDIT_SUBREDDITS.map(async sub => {
        const res = await fetchJsonSafe<{ data?: { children?: { data?: RedditPostRaw }[] } }>(
          `https://oauth.reddit.com/r/${encodeURIComponent(sub)}/top?t=week&limit=4`,
          6000,
          { Authorization: `Bearer ${accessToken}` }
        );
        return (res?.data?.children || [])
          .map(c => c.data)
          .filter((d): d is RedditPostRaw => Boolean(d));
      })
    );

    const posts: RedditPostRaw[] = [];
    for (const r of subResults) {
      if (r.status === 'fulfilled') posts.push(...r.value);
    }

    const items: FeedItem[] = [];
    for (const post of posts.slice(0, 12)) {
      const built = buildRedditOAuthItem(post, [], editionDate);
      if (built) items.push(built);
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Orchestrates the server-side Community Best-of Lane in parallel.
 * Tolerates transient failures of individual sources cleanly.
 */
export async function harvestCommunityBestOfLane(options?: {
  editionDate?: string;
}): Promise<FeedItem[]> {
  const editionDate = options?.editionDate || new Date().toISOString().slice(0, 10);
  const settled = await Promise.allSettled([
    fetchHackerNewsBestEssays(editionDate),
    fetchLobstersHottestEssays(editionDate),
    fetchLemmyTopWeekGems(editionDate),
    fetchKagiSmallwebGems(editionDate),
    fetchOptionalRedditOAuthTop(editionDate)
  ]);

  const seenUrls = new Set<string>();
  const merged: FeedItem[] = [];
  for (const res of settled) {
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
    for (const item of res.value) {
      const key = (item.canonicalUrl || item.id).trim().toLowerCase();
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
      merged.push(item);
    }
  }
  return merged;
}

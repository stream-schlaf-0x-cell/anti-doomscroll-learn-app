import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REAL_KNOWLEDGE_VAULT } from '../src/core/data/realKnowledgeVault';
import { DEFAULT_USER_PROFILE } from '../src/core/data/fixtures';
import { FeedItem, FeedItemSchema } from '../src/core/domain/types';
import {
  isCrypticOrLowValueAggregatorStub,
  sanitizeCuratedFeedItem,
  satisfiesCuratedBodyContract
} from '../src/core/enrichment/batchEnricher';
import {
  rankBloomScrollFeed,
  scoreFeedItem,
  ScoredFeedItem
} from '../src/core/domain/ranking';
import {
  buildHackerNewsBestItem,
  buildLemmyBestItem,
  buildLobstersBestItem,
  buildRedditOAuthItem,
  extractSubstantiveHnHighlights,
  fetchOptionalRedditOAuthTop
} from '../src/core/ingestion/communityBestOfHarvester';
import { TOPIC_SUBREDDITS } from '../src/core/ingestion/subchannelFlourishService';
import {
  buildYouTubeChannelFeedUrl,
  deriveTasteFromYouTubeTakeout,
  mergeYouTubeTasteIntoProfile,
  parseYouTubeTakeoutContent
} from '../src/core/youtube/youtubeTakeoutService';
import { RecursiveLearningEngine } from '../src/core/recommendations/recursiveLearningEngine';
import { selectDiverseCalibrationCards } from '../src/core/recommendations/tasteCalibrationSelector';

function makeItem(id: string, overrides: Partial<FeedItem> = {}): FeedItem {
  const base = REAL_KNOWLEDGE_VAULT[0];
  return FeedItemSchema.parse({
    ...base,
    id,
    title: overrides.title || 'Tiefe Erkenntnistheorie jenseits des Tagesrauschens',
    subtitle: overrides.subtitle || 'Ein fundierter Langessay über Aufmerksamkeit und Denken.',
    feedText:
      overrides.feedText ||
      'Dieser ausführliche Beitrag untersucht, wie intellektuelle Tiefe durch langsame Lektüre, historische Kontextualisierung und interdisziplinäre Perspektiven entsteht.',
    body:
      overrides.body ||
      'Dieser ausführliche Beitrag untersucht, wie intellektuelle Tiefe durch langsame Lektüre, historische Kontextualisierung und interdisziplinäre Perspektiven entsteht.',
    topics: overrides.topics || ['philosophy_ethics'],
    primaryTopic: overrides.primaryTopic || 'philosophy_ethics',
    space: overrides.space ?? 'c/dialektik',
    publishedAt: overrides.publishedAt || new Date().toISOString(),
    sourceDomain: overrides.sourceDomain || 'aeon.co',
    canonicalUrl: overrides.canonicalUrl || `https://aeon.co/essays/${id}`,
    sourceReferences: overrides.sourceReferences || [
      {
        publisher: overrides.sourceBroadcasterName || 'Aeon',
        originalUrl: overrides.canonicalUrl || `https://aeon.co/essays/${id}`,
        title: overrides.title || 'Essay',
        retrievalTimestamp: new Date().toISOString(),
        isVerified: true
      }
    ],
    wordCount: overrides.wordCount ?? 260,
    estimatedReadingMinutes: overrides.estimatedReadingMinutes ?? 2,
    ...overrides
  });
}

describe('Personalization, Community Best-of, Anti-Bubble YouTube & Taste Calibration', () => {
  it('1. Rejects routine roundups & niche plugin/advent changelogs and keeps Dynamo fanszene out of c/dialektik', () => {
    const routineTitles = [
      'Mini-Heap',
      'Weekly Links for Philosophy',
      'Our Scholarly Recommendations of 2026',
      'Search open data portals (Datasette Advent Day 18)',
      'It’s mono, yo! Converts Sample Packs To Mono For Hardware Samplers'
    ];
    for (const title of routineTitles) {
      const stub = makeItem(`stub-${title.slice(0, 8)}`, { title });
      assert.equal(isCrypticOrLowValueAggregatorStub(stub), true, `Expected rejection: ${title}`);
      assert.equal(satisfiesCuratedBodyContract(stub), false, `Body contract must reject: ${title}`);
    }

    const substantiveEssay = makeItem('essay-keep', {
      title: 'The AI Avalanche Continues to Sweep Over Mathematics',
      feedText:
        'Automated theorem proving and neuro-symbolic synthesis are reshaping mathematical proof verification and collaborative epistemology across leading institutes.'
    });
    assert.equal(isCrypticOrLowValueAggregatorStub(substantiveEssay), false);
    assert.equal(satisfiesCuratedBodyContract(substantiveEssay), true);

    const dynamoArticle = makeItem('dynamo-fan', {
      title: 'Der Angriff auf Dynamo Dresden trifft die gesamte Fanszene',
      space: 'c/dialektik',
      primaryTopic: 'philosophy_ethics',
      sourceDomain: 'jacobin.de',
      sourceBroadcasterName: 'Jacobin Magazin Deutschland'
    });
    const sanitized = sanitizeCuratedFeedItem(dynamoArticle);
    assert.equal(sanitized.space, 'c/gesellschaft_politik');
    assert.notEqual(sanitized.primaryTopic, 'philosophy_ethics');
  });

  it('2. Parses Hacker News Best-of (+ top comments), Lobsters, Lemmy (+ comments) & optional Reddit OAuth (no-op without secrets)', async () => {
    const highlights = extractSubstantiveHnHighlights([
      { id: 1, author: 'too_short', text: 'Great read!' },
      {
        id: 2,
        author: 'epistemic_reader',
        points: 84,
        text: '<p>What strikes me most is how cybernetic feedback loops shift institutional memory from oral craft to verifiable open-source archives.</p>'
      }
    ]);
    assert.equal(highlights.length, 1);
    assert.equal(highlights[0].platform, 'Hacker News');
    assert.match(highlights[0].excerpt, /cybernetic feedback loops/);

    const hnItem = buildHackerNewsBestItem(
      {
        objectID: '991234',
        title: 'Why Independent Essays Outlast Algorithmic Feeds',
        url: 'https://idlewords.com/essays/independent.html',
        author: 'maciej',
        points: 340,
        num_comments: 92,
        created_at: new Date().toISOString()
      },
      highlights,
      '2026-12-22'
    );
    assert.ok(hnItem);
    assert.equal(hnItem.externalCommunityScore?.platform, 'Hacker News');
    assert.equal(hnItem.externalCommunityScore?.points, 340);
    assert.equal(hnItem.communityHighlights?.length, 1);

    const lobstersItem = buildLobstersBestItem(
      {
        short_id: 'abc123',
        title: 'Understanding Local-First Synchronization Architectures',
        url: 'https://maggieappleton.com/local-first-notes',
        created_at: new Date().toISOString(),
        score: 48,
        comment_count: 14,
        comments_url: 'https://lobste.rs/s/abc123',
        tags: ['distributed', 'ai']
      },
      '2026-12-22'
    );
    assert.ok(lobstersItem);
    assert.equal(lobstersItem.externalCommunityScore?.platform, 'Lobsters');

    const lemmyItem = buildLemmyBestItem(
      {
        post: {
          id: 551122,
          name: 'Phenomenology of Attention in Everyday Practice',
          url: 'https://aeon.co/essays/phenomenology-attention',
          published: new Date().toISOString()
        },
        community: { name: 'philosophy' },
        creator: { name: 'contemplator' },
        counts: { score: 85, comments: 21 }
      },
      [
        {
          author: 'thinker_de',
          platform: 'Lemmy',
          score: 19,
          excerpt: 'Husserl and Merleau-Ponty already anticipated why disembodied scrolling dulls perceptual salience.'
        }
      ],
      '2026-12-22'
    );
    assert.ok(lemmyItem);
    assert.equal(lemmyItem.externalCommunityScore?.platform, 'Lemmy');
    assert.equal(lemmyItem.communityHighlights?.length, 1);

    assert.equal(TOPIC_SUBREDDITS.ai_apple[0], 'accelerate');
    const redditAccItem = buildRedditOAuthItem(
      {
        id: 'acc99',
        subreddit: 'accelerate',
        title: 'Mechanistic Interpretability Uncovers Sparse Reasoning Circuits in Small Open Weights',
        url: 'https://example.org/open-weights-interpretability',
        score: 410,
        num_comments: 67,
        created_utc: Math.floor(Date.now() / 1000)
      },
      [],
      '2026-12-22'
    );
    assert.ok(redditAccItem);
    assert.equal(redditAccItem.space, 'c/acceleration');

    const noopReddit = await fetchOptionalRedditOAuthTop('2026-12-22', {});
    assert.deepEqual(noopReddit, []);
  });

  it('3. Parses Google Takeout subscriptions.csv & watch-history.json, filters Shorts, and derives YouTube taste profile', () => {
    const subsCsv = [
      'Channel Id,Channel Url,Channel Title',
      'UCYO_jab_esuFRV4b17AJtAw,http://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw,3Blue1Brown',
      'UC-RA5BzE_BnZhf5iVdNF1hA,http://www.youtube.com/channel/UC-RA5BzE_BnZhf5iVdNF1hA,"Loopop"'
    ].join('\n');

    const parsedSubs = parseYouTubeTakeoutContent(subsCsv, 'subscriptions.csv');
    assert.equal(parsedSubs.channels.length, 2);
    assert.equal(
      buildYouTubeChannelFeedUrl(parsedSubs.channels[0].channelId),
      'https://www.youtube.com/feeds/videos.xml?channel_id=UCYO_jab_esuFRV4b17AJtAw'
    );

    const watchHistoryJson = JSON.stringify([
      {
        title: 'Watched Eurorack Generative Polyrhythms & Buchla Sound Design',
        titleUrl: 'https://www.youtube.com/watch?v=abc12345678',
        subtitles: [{ name: 'Red Means Recording', url: 'https://www.youtube.com/channel/UChnxLLvzviaR5NeKOevB8iQ' }],
        time: new Date().toISOString()
      },
      {
        title: 'Watched Funny #shorts clip',
        titleUrl: 'https://www.youtube.com/shorts/xyz98765432',
        subtitles: [{ name: 'Random Shorts' }],
        time: new Date().toISOString()
      }
    ]);

    const parsedHistory = parseYouTubeTakeoutContent(watchHistoryJson, 'watch-history.json');
    assert.equal(parsedHistory.skippedShortsCount, 1);
    assert.equal(parsedHistory.videos.length, 1);
    assert.equal(parsedHistory.channels[0].title, 'Red Means Recording');

    const derivation = deriveTasteFromYouTubeTakeout(parsedHistory);
    assert.ok(derivation.boostedCreators.includes('Red Means Recording'));
    assert.ok((derivation.topicWeights.sound_synthesis ?? 0) >= 0.5);

    const updatedProfile = mergeYouTubeTasteIntoProfile(DEFAULT_USER_PROFILE, derivation);
    assert.ok(
      updatedProfile.subscribedYouTubeChannels?.some(c => c.channelId === 'UChnxLLvzviaR5NeKOevB8iQ')
    );
  });

  it('4. Learns creator/concept skip fatigue & reading/video dwell signals without altering getCachedAttentionAdjustment', async () => {
    await RecursiveLearningEngine.resetState();

    // Simulate scrolling past 5 items from a tiring creator & concept cluster without opening
    for (let i = 0; i < 5; i++) {
      RecursiveLearningEngine.recordPassiveImpressions([
        makeItem(`skip-${i}`, {
          title: `Routine Bureaucracy Update About Fördergelder ${i}`,
          sourceDomain: `bureaucracy${i}.example.org`,
          sourceBroadcasterName: 'Tiring Bulletin'
        })
      ]);
    }
    const skippedTarget = makeItem('skip-new', {
      title: 'Routine Bureaucracy Update About Fördergelder Next',
      sourceDomain: 'other.example.org',
      sourceBroadcasterName: 'Tiring Bulletin'
    });
    assert.ok(
      RecursiveLearningEngine.getCachedConceptAndCreatorAdjustment(skippedTarget) < -0.05,
      'Skipped creator & concept cluster should receive negative adjustment'
    );
    // Domain contract remains untouched (each had only 1 seen, under threshold 5)
    assert.equal(RecursiveLearningEngine.getCachedAttentionAdjustment(skippedTarget), 0);

    // Now simulate >= 25s reading dwell on a high-craft creator & concept
    const engagedTarget = makeItem('dwell-1', {
      title: 'Phenomenology Of Contemplative Sound Synthesis',
      sourceDomain: 'aeon.co',
      sourceBroadcasterName: 'Deep Sound Essays'
    });
    // Record passive seen + deep dwell for 4 items from this creator
    for (let i = 0; i < 4; i++) {
      const it = makeItem(`dwell-seed-${i}`, {
        id: `dwell-seed-${i}`,
        title: `Phenomenology Of Contemplative Sound Synthesis Part ${i}`,
        sourceDomain: 'aeon.co',
        sourceBroadcasterName: 'Deep Sound Essays'
      });
      RecursiveLearningEngine.recordPassiveImpressions([it]);
      RecursiveLearningEngine.recordReadingDwell(it, 35);
    }
    assert.ok(
      RecursiveLearningEngine.getCachedConceptAndCreatorAdjustment(engagedTarget) > 0.05,
      'Deep dwell engagement should boost creator & concept adjustment'
    );
    await RecursiveLearningEngine.resetState();
  });

  it('5. Boosts community-validated essays in scoreFeedItem, protects Hero slots #1-#3, and picks diverse calibration cards', () => {
    const routineLocal = scoreFeedItem(
      makeItem('hero-local', {
        title: 'Dresden Rathaus Baustellen-Information und Vereinsmeldung',
        space: 'c/gesellschaft_politik',
        primaryTopic: 'science_society',
        sourceDomain: 'dresden.example.de',
        sourceBroadcasterName: 'Lokalblatt',
        sourceTrustLevel: 'public_broadcaster'
      }),
      DEFAULT_USER_PROFILE
    );
    const communityEssay = scoreFeedItem(
      makeItem('hero-comm', {
        title: 'How Epistemic Architecture Shapes Scientific Revolutions',
        space: 'c/dialektik',
        primaryTopic: 'philosophy_ethics',
        sourceDomain: 'worksinprogress.co',
        sourceBroadcasterName: 'Works in Progress',
        sourceTrustLevel: 'deep_essay',
        externalCommunityScore: { platform: 'Hacker News', points: 420, commentsCount: 112 },
        communityHighlights: [
          {
            author: 'reader1',
            platform: 'Hacker News',
            score: 40,
            excerpt: 'Crucial distinction between credentialed consensus and tactile experimentation.'
          }
        ]
      }),
      DEFAULT_USER_PROFILE
    );
    const baselineNoCommunity = scoreFeedItem(
      makeItem('no-comm', {
        title: 'How Epistemic Architecture Shapes Scientific Revolutions',
        space: 'c/dialektik',
        primaryTopic: 'philosophy_ethics',
        sourceDomain: 'worksinprogress.co',
        sourceBroadcasterName: 'Works in Progress',
        sourceTrustLevel: 'deep_essay'
      }),
      DEFAULT_USER_PROFILE
    );
    assert.ok(communityEssay.score > baselineNoCommunity.score);
    assert.ok(
      communityEssay.scoreBreakdown.whyFactors.some(w => w.includes('Community-Resonanz')),
      'Should explain community resonance in whyFactors'
    );

    const pool: ScoredFeedItem[] = [
      routineLocal,
      communityEssay,
      ...['c/acceleration', 'c/youtube', 'c/synth_alchemie', 'c/kontemplation', 'c/books', 'c/chancen'].map((sp, i) =>
        scoreFeedItem(
          makeItem(`div-${i}`, {
            space: sp,
            sourceDomain: `source-${i}.org`,
            sourceBroadcasterName: `Creator ${i}`,
            title: `Original Discovery Piece Number ${i} on Systems`
          }),
          DEFAULT_USER_PROFILE
        )
      )
    ];
    const ranked = rankBloomScrollFeed(pool);
    assert.notEqual(ranked[0].id, 'hero-local', 'Routine politics/local card should not steal Hero Slot #1');

    const calibrationSelection = selectDiverseCalibrationCards(pool, 6);
    assert.equal(calibrationSelection.length, 6);
    const distinctSpaces = new Set(calibrationSelection.map(i => i.space));
    assert.ok(distinctSpaces.size >= 5, 'Calibration deck should span diverse channels');
  });
});

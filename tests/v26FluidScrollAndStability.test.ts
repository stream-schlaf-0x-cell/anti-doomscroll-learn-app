import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyImmutableSessionLock } from '../src/core/feed/feedPresentation';
import { BackgroundCoordinator } from '../src/core/context/backgroundCoordinator';
import { INITIAL_FIXTURES } from '../src/core/data/fixtures';
import { FeedItem } from '../src/core/domain/types';

const ROOT_DIR = path.resolve(__dirname, '..');
const FEED_SCREEN_PATH = path.join(ROOT_DIR, 'src/features/feed/FeedScreen.tsx');
const APP_CONTEXT_PATH = path.join(ROOT_DIR, 'src/core/context/AppContext.tsx');

function makeFreshRepoItem(id: string, offsetMinutes = 10): FeedItem {
  const publishedAt = new Date(Date.now() - offsetMinutes * 60_000).toISOString();
  return {
    ...INITIAL_FIXTURES[0],
    id,
    title: `Artikel ${id}`,
    subtitle: `Untertitel ${id}`,
    feedText: `Ursprüngliche redaktionelle Zusammenfassung für ${id} mit belastbarem Kontext.`,
    body: `Ursprünglicher Volltext für ${id} mit mehreren Absätzen und Quellen.`,
    articleBody: `### ${id}\n\nUrsprünglicher Volltext für ${id}.`,
    keyInsight: `Kernaussage ${id}`,
    aiAssisted: false,
    imageUrl: `https://cdn.example.org/${id}.jpg`,
    publishedAt,
    firstSeenAt: publishedAt,
    isStaticFallback: false,
    upvotesCount: 3
  };
}

describe('v26 Fluid Scroll, Immutable Session Lock & Calm Live Updates', () => {
  it('1. applyImmutableSessionLock commits initial batch, preserves rendered cards on late seenIds/CloudSync drops, queues top arrivals, and tail-appends pagination', () => {
    const card1 = makeFreshRepoItem('s-1', 5);
    const card2 = makeFreshRepoItem('s-2', 10);
    const card3 = makeFreshRepoItem('s-3', 15);
    const card4 = makeFreshRepoItem('s-4', 20);
    const card5 = makeFreshRepoItem('s-5', 25);
    const topArrival = makeFreshRepoItem('top-arrival-1', 1);
    const topArrivalDup = makeFreshRepoItem('top-arrival-1', 1);
    const tailPage2 = makeFreshRepoItem('tail-6', 30);

    // 1a. Initial render commits incomingItems directly with empty queue
    const boot = applyImmutableSessionLock([], [card1, card2, card3]);
    assert.deepEqual(
      boot.items.map(i => i.id),
      ['s-1', 's-2', 's-3']
    );
    assert.equal(boot.queuedArrivals.length, 0);

    // 1b. Late seenIds or Cloud Sync drops s-1 & s-2 from incomingItems while topArrival enters index 0 and tailPage2 appends
    const afterLateSeen = applyImmutableSessionLock(
      boot.items,
      [topArrival, card3, tailPage2],
      [],
      { preserveRenderedContent: true }
    );
    assert.deepEqual(
      afterLateSeen.items.map(i => i.id),
      ['s-1', 's-2', 's-3', 'tail-6'],
      's-1 and s-2 MUST remain pinned in exact order even after vanishing from incomingItems'
    );
    assert.deepEqual(
      afterLateSeen.queuedArrivals.map(i => i.id),
      ['top-arrival-1'],
      'New top arrival before maxRenderedIdx must queue instead of jumping at y=0'
    );

    // 1c. When ALL rendered items drop from incomingItems (maxRenderedIdx === -1), keep rendered items and queue new ones deduped
    const allDropped = applyImmutableSessionLock(
      [card1, card2],
      [topArrivalDup, card4, card5],
      afterLateSeen.queuedArrivals
    );
    assert.deepEqual(
      allDropped.items.map(i => i.id),
      ['s-1', 's-2']
    );
    assert.deepEqual(
      allDropped.queuedArrivals.map(i => i.id),
      ['top-arrival-1', 's-4', 's-5'],
      'All non-rendered items when maxRenderedIdx === -1 must queue without duplicate IDs'
    );
  });

  it('2. applyImmutableSessionLock keeps editorial content immutable, carries over benign metadata only, and removes only explicit dismissedIds', () => {
    const originalCard = {
      ...makeFreshRepoItem('imm-1', 5),
      upvotesCount: 2,
      cardTakeaways: [] as string[],
      communityHighlights: [] as unknown[]
    };
    const alreadyPopulatedCard = {
      ...makeFreshRepoItem('imm-2', 8),
      upvotesCount: 4,
      cardTakeaways: ['Bestehender Fakt A', 'Bestehender Fakt B'],
      communityHighlights: [{ author: 'alice', platform: 'Hacker News', excerpt: 'Existing voice' }]
    };
    const dismissedCard = makeFreshRepoItem('imm-3', 12);

    const mutatedIncoming1 = {
      ...originalCard,
      title: 'ÜBERSCHRIEBENER KI-TITEL',
      subtitle: 'ÜBERSCHRIEBENER UNTERTITEL',
      feedText: 'ÜBERSCHRIEBENER TEXT',
      body: 'ÜBERSCHRIEBENER BODY',
      keyInsight: 'ÜBERSCHRIEBENER INSIGHT',
      aiAssisted: true,
      imageUrl: 'https://cdn.example.org/mutated.jpg',
      upvotesCount: 9,
      cardTakeaways: ['Neuer Fakt 1', 'Neuer Fakt 2'],
      communityHighlights: [{ author: 'bob', platform: 'Hacker News', excerpt: 'Helpful comment' }]
    };

    const mutatedIncoming2 = {
      ...alreadyPopulatedCard,
      title: 'ANDERE ÜBERSCHRIFT',
      upvotesCount: 4,
      cardTakeaways: ['Darf bestehende Takeaways nicht überschreiben'],
      communityHighlights: [{ author: 'mallory', platform: 'r/LocalLLaMA', excerpt: 'Overwrite attempt' }]
    };

    const res = applyImmutableSessionLock(
      [originalCard, alreadyPopulatedCard, dismissedCard],
      [mutatedIncoming1, mutatedIncoming2],
      [],
      {
        preserveRenderedContent: true,
        dismissedIds: new Set(['imm-3'])
      }
    );

    assert.deepEqual(
      res.items.map(i => i.id),
      ['imm-1', 'imm-2'],
      'Only explicitly dismissed imm-3 may be removed'
    );

    const locked1 = res.items[0];
    assert.equal(locked1.title, originalCard.title);
    assert.equal(locked1.subtitle, originalCard.subtitle);
    assert.equal(locked1.feedText, originalCard.feedText);
    assert.equal(locked1.body, originalCard.body);
    assert.equal(locked1.keyInsight, originalCard.keyInsight);
    assert.equal(locked1.aiAssisted, false);
    assert.equal(locked1.imageUrl, originalCard.imageUrl);
    assert.equal(locked1.upvotesCount, 9, 'Benign upvotesCount update must carry over');
    assert.deepEqual(locked1.cardTakeaways, ['Neuer Fakt 1', 'Neuer Fakt 2']);
    assert.equal(locked1.communityHighlights?.length, 1);

    const locked2 = res.items[1];
    assert.equal(locked2, alreadyPopulatedCard, 'Unchanged card must preserve exact object identity');
    assert.deepEqual(locked2.cardTakeaways, ['Bestehender Fakt A', 'Bestehender Fakt B']);
    assert.equal((locked2.communityHighlights?.[0] as { author: string }).author, 'alice');
  });

  it('3. BackgroundCoordinator filters getExcludedNewsroomIds before calling runAiNewsroom', async () => {
    const visibleItem1 = makeFreshRepoItem('visible-1', 5);
    const visibleItem2 = makeFreshRepoItem('visible-2', 10);
    const hiddenCandidate = makeFreshRepoItem('hidden-3', 15);
    const newsroomSeenIds: string[] = [];

    const coordinator = new BackgroundCoordinator({
      getRepoItems: () => [visibleItem1, visibleItem2, hiddenCandidate],
      getSeenIds: async () => new Set<string>(),
      getExcludedNewsroomIds: () => new Set(['visible-1', 'visible-2']),
      runAiNewsroom: async items => {
        for (const item of items) {
          newsroomSeenIds.push(item.id);
        }
        return [];
      }
    });

    const report = await coordinator.runQuietMaintenancePass();
    assert.equal(report.skipped, false);
    assert.equal(report.ranNewsroom, true);
    assert.deepEqual(
      newsroomSeenIds,
      ['hidden-3'],
      'Background AI newsroom must never receive or mutate IDs rendered in the active session'
    );
  });

  it('4. FeedScreen.tsx & AppContext.tsx wire immutable session lock, calm live updates, AiOverviewCard, quick takeaways & preserve v25 invariants', () => {
    const feedScreenSrc = fs.readFileSync(FEED_SCREEN_PATH, 'utf8');
    const appContextSrc = fs.readFileSync(APP_CONTEXT_PATH, 'utf8');

    // FeedScreen: v26 immutable session lock & calm live updates
    assert.ok(
      feedScreenSrc.includes('applyImmutableSessionLock') &&
        feedScreenSrc.includes('committedSessionIdsRef') &&
        feedScreenSrc.includes('hasUnlockedFallbackOnceRef') &&
        feedScreenSrc.includes('sessionFrozenRenderedRef') &&
        feedScreenSrc.includes('registerRenderedFeedIds'),
      'FeedScreen.tsx must wire applyImmutableSessionLock, committedSessionIdsRef, hasUnlockedFallbackOnceRef, sessionFrozenRenderedRef, and registerRenderedFeedIds'
    );
    assert.ok(
      feedScreenSrc.includes('AiOverviewCard') &&
        feedScreenSrc.includes("selectedFilter.toLowerCase() === 'c/acceleration'") &&
        feedScreenSrc.includes('<AiOverviewCard'),
      'FeedScreen.tsx must mount AiOverviewCard right below FeedChannelBanner exclusively when selectedFilter is c/acceleration'
    );
    assert.ok(
      feedScreenSrc.includes('enableQuickTakeaways={') &&
        feedScreenSrc.includes("isFeatureEnabled(profile, 'card_quick_takeaways')") &&
        feedScreenSrc.includes('cardIndex={row.cardIndex}'),
      'FeedScreen.tsx must pass cardIndex and enableQuickTakeaways to FeedCard'
    );
    assert.ok(
      feedScreenSrc.includes('RecursiveLearningEngine.recordPassiveImpressions(newlyVisibleItems)'),
      'FeedScreen.tsx flushVisibleCardsToChronik must record passive attention impressions non-blockingly'
    );
    assert.equal(
      feedScreenSrc.includes('scrollOffsetYRef.current < 80'),
      false,
      'wakeRefreshSignal must NOT wipe locks simply because scrollOffsetY < 80'
    );
    assert.equal(
      feedScreenSrc.includes('scrollOffsetYRef.current < 120'),
      false,
      'Live news subscribe and today effect must NOT wipe locks based on scrollOffsetY < 120'
    );

    // FeedScreen: preserved v25 invariants & Native FlatList updates
    assert.ok(
      feedScreenSrc.includes('initialNumToRender={6}') &&
        feedScreenSrc.includes('maxToRenderPerBatch={3}') &&
        feedScreenSrc.includes('windowSize={9}') &&
        feedScreenSrc.includes('removeClippedSubviews={false}') &&
        feedScreenSrc.includes('updateCellsBatchingPeriod={24}') &&
        feedScreenSrc.includes("overflowAnchor: 'auto'"),
      'FeedScreen.tsx must preserve v25 windowing invariants and set removeClippedSubviews={false} + updateCellsBatchingPeriod={24}'
    );

    // AppContext: seen hydration before ready, 2000ms snapshot budget, renderedFeedIdsRef exclusion & attention engagement
    assert.ok(
      appContextSrc.includes('registerRenderedFeedIds') &&
        appContextSrc.includes('renderedFeedIdsRef') &&
        appContextSrc.includes('getExcludedNewsroomIds') &&
        appContextSrc.includes('excludeIds'),
      'AppContext.tsx must wire renderedFeedIdsRef exclusion into BackgroundCoordinator and newsroom batch'
    );
    assert.ok(
      appContextSrc.includes('seenImpressionsService.getSeenIds()') &&
        appContextSrc.includes('seenImpressionsService.getSeenRecordMap()') &&
        appContextSrc.includes('realCount < 15 ? 2000 : 900'),
      'AppContext.tsx loadInitialData must await both seen getters and use 2000ms cold-boot snapshot budget'
    );
    assert.ok(
      appContextSrc.includes('RecursiveLearningEngine.recordAttentionEngagement(item)'),
      'AppContext.tsx openArticle must record attention engagement'
    );
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  generateReliableCardTakeaways,
  sanitizeCardTakeaways
} from '../src/core/enrichment/batchEnricher';
import { AiOverviewService } from '../src/core/news/aiOverviewService';
import { RecursiveLearningEngine } from '../src/core/recommendations/recursiveLearningEngine';
import { areFeedCardPropsEqual, FeedCardMemoComparableProps } from '../src/core/domain/ranking';
import { FeedItem } from '../src/core/domain/types';
import { AtemStorage, MemoryStorageDriver } from '../src/core/data/storage';

const ROOT_DIR = path.resolve(__dirname, '..');
const FEED_CARD_PATH = path.join(ROOT_DIR, 'src/ui/components/FeedCard.tsx');
const AI_OVERVIEW_CARD_PATH = path.join(ROOT_DIR, 'src/ui/components/AiOverviewCard.tsx');
const READER_SCREEN_PATH = path.join(ROOT_DIR, 'src/features/reader/ReaderScreen.tsx');

const feedCardSrc = fs.readFileSync(FEED_CARD_PATH, 'utf8');
const aiOverviewCardSrc = fs.readFileSync(AI_OVERVIEW_CARD_PATH, 'utf8');
const readerScreenSrc = fs.readFileSync(READER_SCREEN_PATH, 'utf8');

const EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;

function makeSampleFeedItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    id: 'v26-ui-test-item',
    type: 'analysis',
    format: 'editorial',
    title: 'Neue offene Sprachmodelle senken Inferenzkosten deutlich',
    subtitle: 'Technische Einordnung aktueller Benchmarks',
    feedText:
      'Aktuelle Mixture-of-Experts-Architekturen aktivieren pro Token nur 12 Prozent der Parameter und halbieren dadurch die Latenz im Produktivbetrieb.',
    articleBody:
      'Aktuelle Mixture-of-Experts-Architekturen aktivieren pro Token nur 12 Prozent der Parameter und halbieren dadurch die Latenz im Produktivbetrieb. Gleichzeitig zeigen unabhängige Messungen auf einem einzelnen H100-Knoten eine Verdopplung des Durchsatzes bei 4-Bit-Quantisierung. Für Forschungsgruppen und Schulen wird lokale Bereitstellung dadurch erstmals ohne eigene Server-Cluster wirtschaftlich.',
    body:
      'Aktuelle Mixture-of-Experts-Architekturen aktivieren pro Token nur 12 Prozent der Parameter und halbieren dadurch die Latenz im Produktivbetrieb.',
    topics: ['ai_apple', 'science_society'],
    primaryTopic: 'ai_apple',
    space: 'c/acceleration',
    sourceDomain: 'example.org',
    canonicalUrl: 'https://example.org/moe-inference-2026',
    sourceReferences: [
      {
        title: 'MoE Inference Benchmarks',
        publisher: 'Example Lab',
        originalUrl: 'https://example.org/moe-inference-2026',
        retrievalTimestamp: '2026-12-07T10:00:00.000Z',
        isVerified: true
      }
    ],
    publishedAt: '2026-12-07T09:00:00.000Z',
    generatedAt: '2026-12-07T10:00:00.000Z',
    estimatedReadingMinutes: 4,
    relevanceExplanation: 'Relevante technische Analyse.',
    sourceTrustLevel: 'curated',
    evidenceTier: 'publisher_excerpt',
    factReviewStatus: 'source_backed',
    upvotesCount: 15,
    cardTakeaways: [
      'Sparse-Routing aktiviert pro Token nur 12 Prozent der Gesamtparameter und halbiert die Antwortlatenz.',
      '4-Bit-Quantisierung verdoppelt den Durchsatz auf einem einzelnen H100-Knoten.'
    ],
    communityHighlights: [
      {
        author: 'systems_researcher',
        platform: 'Hacker News',
        score: 84,
        excerpt: 'Wir haben das 4-Bit-Profil auf lokalem Silizium nachgemessen und sehen nahezu identische Latenzgewinne.',
        url: 'https://news.ycombinator.com/item?id=990001'
      },
      {
        author: 'ml_ops_de',
        platform: 'Hacker News',
        score: 42,
        excerpt: 'Entscheidend ist vor allem das geringere Speicherbandbreiten-Limit bei langen Kontextfenstern.',
        url: 'https://news.ycombinator.com/item?id=990002'
      }
    ],
    externalCommunityScore: {
      platform: 'Hacker News',
      points: 186,
      commentsCount: 64,
      discussionUrl: 'https://news.ycombinator.com/item?id=990000'
    },
    ...overrides
  } as FeedItem;
}

describe('Atmen v26 — Card & Reader UI (Wave 2B)', () => {
  it('1. FeedCard.tsx wires isExpanded, onToggleKurzCheck, enableQuickTakeaways, and cardIndex cleanly', () => {
    assert.ok(
      feedCardSrc.includes('isExpanded?: boolean;') &&
        feedCardSrc.includes('cardIndex?: number;') &&
        feedCardSrc.includes('enableQuickTakeaways?: boolean;') &&
        feedCardSrc.includes('onToggleKurzCheck?(itemId?: string): void;'),
      'FeedCardProps must declare isExpanded, cardIndex, enableQuickTakeaways, and onToggleKurzCheck'
    );

    assert.ok(
      feedCardSrc.includes('isExpanded = false') &&
        feedCardSrc.includes('onToggleKurzCheck') &&
        feedCardSrc.includes('cardIndex') &&
        feedCardSrc.includes('enableQuickTakeaways = true'),
      'FeedCardInner must destructure isExpanded, onToggleKurzCheck, cardIndex, and enableQuickTakeaways'
    );

    assert.ok(
      feedCardSrc.includes('onToggleKurzCheck ? Boolean(isExpanded) : localTakeawaysExpanded') &&
        feedCardSrc.includes('onToggleKurzCheck(item.id)') &&
        feedCardSrc.includes('setLocalTakeawaysExpanded(prev => !prev)'),
      'FeedCard must support controlled isExpanded via onToggleKurzCheck with local state fallback'
    );

    assert.ok(
      feedCardSrc.includes('RecursiveLearningEngine.recordAttentionEngagement(item)'),
      'Tapping "Auf einen Blick" must record attention engagement via RecursiveLearningEngine'
    );
  });

  it('2. FeedCard.tsx "Auf einen Blick" expander uses exact German labels, Ionicons, zero emojis, and zero Einwände', () => {
    assert.ok(
      feedCardSrc.includes("'Auf einen Blick'") &&
        feedCardSrc.includes("'Schließen'") &&
        feedCardSrc.includes('Auf einen Blick · Experimentell') &&
        feedCardSrc.includes('Kernaussagen werden geprüft…') &&
        feedCardSrc.includes('Im Reader lesen') &&
        feedCardSrc.includes('generateReliableCardTakeaways(item)'),
      'FeedCard must render experimental "Auf einen Blick" toggle, loading text, header, and Reader button'
    );

    assert.ok(
      feedCardSrc.includes("'list-outline'") && feedCardSrc.includes("'chevron-up'"),
      'FeedCard "Auf einen Blick" must use clean Ionicons (list-outline, chevron-up)'
    );

    // Isolate the toggle chip & expanded "Auf einen Blick" JSX blocks and verify zero emojis & zero Einwände
    const toggleAndBoxMatch = feedCardSrc.match(
      /\{\/\* 7b\. EXPERIMENTAL "AUF EINEN BLICK"[\s\S]*?\{showCommunityHighlights && realCommunityHighlights/
    );
    assert.ok(toggleAndBoxMatch, 'Experimental Auf einen Blick + community highlights section must exist');

    // Strip the community highlights toggle text before testing the Auf einen Blick box specifically
    const quickTakeawaysSlice = toggleAndBoxMatch[0].split('{realCommunityHighlights && (')[0] +
      '\n' +
      (toggleAndBoxMatch[0].match(/\{isQuickTakeawaysExpanded && \([\s\S]*?\n\s*\)\}/)?.[0] || '');

    assert.equal(
      EMOJI_REGEX.test(quickTakeawaysSlice),
      false,
      'FeedCard "Auf einen Blick" UI must contain zero emojis'
    );
    assert.equal(
      /\b(?:einwand|einwände|blinder\s+fleck|gegenargument)\b/i.test(quickTakeawaysSlice),
      false,
      'FeedCard "Auf einen Blick" must NOT contain Einwände or Blinder Fleck'
    );
  });

  it('3. FeedCard.tsx renders real communityHighlights and off-screen Web contentVisibility containment', () => {
    assert.ok(
      feedCardSrc.includes('item.communityHighlights') &&
        feedCardSrc.includes('chatbubble-ellipses-outline') &&
        feedCardSrc.includes('Top-Kommentare') &&
        feedCardSrc.includes('openExternalInBrowser(highlightUrl)'),
      'FeedCard must render expandable communityHighlights with chatbubble-ellipses-outline and openExternalInBrowser'
    );

    const communitySliceMatch = feedCardSrc.match(
      /\{showCommunityHighlights && realCommunityHighlights && \([\s\S]*?\n\s*\)\}/
    );
    assert.ok(communitySliceMatch, 'Community highlights expanded block must exist in FeedCard');
    assert.equal(
      EMOJI_REGEX.test(communitySliceMatch[0]),
      false,
      'Community highlights block must contain zero emojis'
    );
    assert.equal(
      communitySliceMatch[0].includes('simulatedReplies'),
      false,
      'Community highlights block must display real verified voices, not simulatedReplies'
    );

    // Off-screen Web containment: only when !isHero && (cardIndex ?? 0) >= 4 && !showImageLightbox
    assert.ok(
      feedCardSrc.includes("contain: 'layout style'") &&
        feedCardSrc.includes("contentVisibility: 'auto'") &&
        feedCardSrc.includes("containIntrinsicSize: 'auto 380px'") &&
        feedCardSrc.includes('!isHero && (cardIndex ?? 0) >= 4 && !showImageLightbox'),
      'FeedCard must apply Web off-screen contentVisibility containment only for !isHero && (cardIndex ?? 0) >= 4 && !showImageLightbox'
    );

    // Ensure zero ChatGPT-Dot / AI Scout Inbox code
    assert.equal(
      /chatgpt|ai[\s_-]?scout[\s_-]?inbox/i.test(feedCardSrc),
      false,
      'FeedCard must contain zero ChatGPT-Dot or AI Scout Inbox code'
    );
  });

  it('4. AiOverviewCard.tsx uses calm German copy, default collapsed state, zero emojis, and zero hype wording', () => {
    assert.ok(
      aiOverviewCardSrc.includes('export const AiOverviewCard') &&
        aiOverviewCardSrc.includes('items: FeedItem[]') &&
        aiOverviewCardSrc.includes('colors: ThemeColors') &&
        aiOverviewCardSrc.includes('onOpenUrl: (url: string) => void'),
      'AiOverviewCard must export AiOverviewCard with { items, colors, onOpenUrl } props'
    );

    assert.ok(
      aiOverviewCardSrc.includes('useState<boolean>(false)') &&
        aiOverviewCardSrc.includes('AiOverviewService.getOverview(items, { forceRefresh })'),
      'AiOverviewCard must default collapsed on mount and only fetch on expand/refresh'
    );

    // Verify no useEffect calls AiOverviewService.getOverview or loadOverview (only user-triggered handleToggle/handleRefresh)
    const useEffectBlocks = aiOverviewCardSrc.match(/useEffect\s*\([\s\S]*?\}\s*,\s*\[[^\]]*\]\s*\)/g) || [];
    assert.ok(useEffectBlocks.length > 0, 'AiOverviewCard mount lifecycle useEffect must exist');
    for (const block of useEffectBlocks) {
      assert.equal(
        block.includes('AiOverviewService.getOverview') || block.includes('loadOverview'),
        false,
        'AiOverviewCard must NOT call AiOverviewService.getOverview or loadOverview inside a useEffect'
      );
    }

    assert.ok(
      aiOverviewCardSrc.includes('Aktuell in Frontier AI') &&
        aiOverviewCardSrc.includes('24-Stunden-Überblick') &&
        aiOverviewCardSrc.includes('Aktualisieren') &&
        aiOverviewCardSrc.includes('pt.headline') &&
        aiOverviewCardSrc.includes('pt.summary') &&
        aiOverviewCardSrc.includes('pt.whyItMatters') &&
        aiOverviewCardSrc.includes('pt.sourceTitle') &&
        aiOverviewCardSrc.includes('onOpenUrl(pt.sourceUrl)'),
      'AiOverviewCard must render calm German headings, structured points, source link, and refresh button'
    );

    assert.equal(
      EMOJI_REGEX.test(aiOverviewCardSrc),
      false,
      'AiOverviewCard.tsx must contain zero emojis'
    );
    assert.equal(
      /acceleration[-\s]?delta|game\s?changer|bahnbrechend|revolutionär|mind[-\s]?blowing/i.test(
        aiOverviewCardSrc
      ),
      false,
      'AiOverviewCard.tsx must NOT contain Acceleration-Delta or hype words'
    );
  });

  it('5. ReaderScreen.tsx renders cardTakeaways ("Auf einen Blick") and communityHighlights ("Ausgewählte Stimmen aus der Diskussion")', () => {
    assert.ok(
      readerScreenSrc.includes('selectedArticle.cardTakeaways') &&
        readerScreenSrc.includes('Auf einen Blick') &&
        readerScreenSrc.includes('readerCardTakeaways'),
      'ReaderScreen must render cardTakeaways near top of article under "Auf einen Blick"'
    );

    const readerTakeawaysBlock = readerScreenSrc.match(
      /\{readerCardTakeaways\.length > 0 && \([\s\S]*?\n\s*\)\}/
    );
    assert.ok(readerTakeawaysBlock, 'ReaderScreen readerCardTakeaways JSX block must exist');
    assert.equal(
      EMOJI_REGEX.test(readerTakeawaysBlock[0]),
      false,
      'ReaderScreen "Auf einen Blick" block must contain zero emojis'
    );
    assert.equal(
      /\b(?:einwand|einwände|blinder\s+fleck)\b/i.test(readerTakeawaysBlock[0]),
      false,
      'ReaderScreen "Auf einen Blick" block must contain zero Einwände'
    );

    assert.ok(
      readerScreenSrc.includes('selectedArticle.communityHighlights') &&
        readerScreenSrc.includes('Ausgewählte Stimmen aus der Diskussion') &&
        readerScreenSrc.includes('highlight.platform') &&
        readerScreenSrc.includes('highlight.author') &&
        readerScreenSrc.includes('highlight.score') &&
        readerScreenSrc.includes('highlight.excerpt') &&
        readerScreenSrc.includes('handleOpenSource('),
      'ReaderScreen must render "Ausgewählte Stimmen aus der Diskussion" with platform, author, score, excerpt, and handleOpenSource link'
    );

    const readerCommunityBlock = readerScreenSrc.match(
      /\{selectedArticle\.communityHighlights && selectedArticle\.communityHighlights\.length > 0 && \([\s\S]*?\n\s*\)\}/
    );
    assert.ok(readerCommunityBlock, 'ReaderScreen communityHighlights JSX block must exist');
    assert.equal(
      EMOJI_REGEX.test(readerCommunityBlock[0]),
      false,
      'ReaderScreen communityHighlights block must contain zero emojis'
    );
  });

  it('6. End-to-end core integration: takeaways, attention engagement, AI overview fallback, and memo comparison', async () => {
    const item = makeSampleFeedItem();

    const takeaways = await generateReliableCardTakeaways(item);
    assert.equal(takeaways.source, 'cached');
    assert.equal(takeaways.points.length, 2);
    for (const pt of takeaways.points) {
      assert.equal(EMOJI_REGEX.test(pt), false);
      assert.equal(/\beinwand|blinder fleck\b/i.test(pt), false);
    }

    const sanitized = sanitizeCardTakeaways(
      ['Einwand: Kritiker bemängeln die Methode.', 'Sparse-Routing senkt den Speicherbedarf um 40 Prozent.'],
      item.title
    );
    assert.equal(sanitized.length, 1);
    assert.ok(sanitized[0].includes('40 Prozent'));

    await RecursiveLearningEngine.resetState();
    RecursiveLearningEngine.recordAttentionEngagement(item);

    const storage = new AtemStorage(new MemoryStorageDriver());
    const overview = await AiOverviewService.getOverview([item], { storage });
    assert.equal(overview.title, 'Aktuell in Frontier AI');
    assert.equal(overview.items.length, 1);
    assert.equal(EMOJI_REGEX.test(JSON.stringify(overview)), false);

    const memoBase: FeedCardMemoComparableProps = {
      item,
      isDark: false,
      palette: 'tidalglass',
      enableSoundGrounding: true,
      enableQuickTakeaways: true,
      cardIndex: 0,
      isHero: true,
      isFocused: false,
      isExpanded: false
    };
    assert.equal(areFeedCardPropsEqual(memoBase, { ...memoBase, cardIndex: 6 }), true);
    assert.equal(
      areFeedCardPropsEqual(memoBase, { ...memoBase, enableQuickTakeaways: false }),
      false
    );
  });
});

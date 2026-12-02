import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT_DIR = path.resolve(__dirname, '..');
const FEED_CARD_PATH = path.join(ROOT_DIR, 'src/ui/components/FeedCard.tsx');
const FEED_SCREEN_PATH = path.join(ROOT_DIR, 'src/features/feed/FeedScreen.tsx');

const feedCardSrc = fs.readFileSync(FEED_CARD_PATH, 'utf8');
const feedScreenSrc = fs.readFileSync(FEED_SCREEN_PATH, 'utf8');

test('Atmen v25 — Zero-Jump Smooth Scroll on Mac (Web) & iPhone (Native)', async (t) => {
  await t.test(
    'Case 1 (FeedCard.tsx zero-reflow contract): fixed frame-1 heights across all 4 card types, zero setNaturalDims/setImageRejected collapse, contained fallback fit & calm error surface',
    () => {
      // 1a. Zero post-load dimension state mutations or image collapse state
      assert.equal(
        feedCardSrc.includes('setNaturalDims'),
        false,
        'FeedCard.tsx must NOT contain setNaturalDims'
      );
      assert.equal(
        feedCardSrc.includes('setNaturalAspectRatio'),
        false,
        'FeedCard.tsx must NOT contain setNaturalAspectRatio'
      );
      assert.equal(
        feedCardSrc.includes('setImageRejected'),
        false,
        'FeedCard.tsx must NOT contain setImageRejected collapse state'
      );
      assert.equal(
        feedCardSrc.includes('imageRejected'),
        false,
        'FeedCard.tsx must NOT reference imageRejected anywhere'
      );

      // 1b. Deterministic fixed heights for YouTube (16:9), standard editorial (16:10), museum art (4:3 max 420), comic/meme (4:3 max 380)
      const frameHeightBlock = feedCardSrc.match(
        /const imageFrameHeight =[\s\S]*?;/
      );
      assert.ok(frameHeightBlock, 'imageFrameHeight declaration must exist in FeedCard.tsx');
      const frameHeightSrc = frameHeightBlock[0];

      assert.ok(
        frameHeightSrc.includes('isYoutubeVideoCard') &&
          frameHeightSrc.includes('cardInnerWidth / (16 / 9)'),
        'YouTube cards must lock to deterministic 16:9 height'
      );
      assert.ok(
        frameHeightSrc.includes('isStandardEditorialImage') &&
          frameHeightSrc.includes('Math.min(340, cardInnerWidth / 1.6)'),
        'Standard editorial cards must lock to deterministic 16:10 height (max 340)'
      );
      assert.ok(
        frameHeightSrc.includes('isArtCard') &&
          frameHeightSrc.includes('Math.min(420, cardInnerWidth / (4 / 3))'),
        'Museum art cards must lock to deterministic 4:3 gallery stage height (max 420)'
      );
      assert.ok(
        frameHeightSrc.includes('Math.min(380, cardInnerWidth / (4 / 3))'),
        'Comic/meme cards must lock to deterministic 4:3 comic stage height (max 380)'
      );

      // Verify museum art stage uses contain on both web and native
      const artStageMatch = feedCardSrc.match(
        /\{hasArtVisualSlot && \([\s\S]*?styles\.artMuseumPlaque/
      );
      assert.ok(artStageMatch, 'hasArtVisualSlot gallery stage must exist in FeedCard.tsx');
      assert.ok(
        artStageMatch[0].includes('height: imageFrameHeight') &&
          artStageMatch[0].includes("objectFit: 'contain'") &&
          artStageMatch[0].includes('resizeMode="contain"'),
        'Museum art gallery stage must use fixed imageFrameHeight with contain on web and native'
      );

      // Verify comic/meme + contained fallback fit uses contain without collapsing frame height
      const fitModeMatch = feedCardSrc.match(
        /const standardImageFitMode[\s\S]*?;/
      );
      assert.ok(fitModeMatch, 'standardImageFitMode declaration must exist');
      assert.ok(
        fitModeMatch[0].includes('isMemeCard || useContainedFallbackFit') &&
          fitModeMatch[0].includes("'contain'"),
        'Comic/meme cards and low-res/wide editorial images must use contain fit inside the fixed stage'
      );

      // 1c. useContainedFallbackFit for low-res / wide editorial images
      assert.ok(
        feedCardSrc.includes('const [useContainedFallbackFit, setUseContainedFallbackFit] = useState(false);'),
        'FeedCard.tsx must declare useContainedFallbackFit state'
      );
      const dimHandlerMatch = feedCardSrc.match(
        /const handleLoadedImageDimensions = [\s\S]*?\n\s*};/
      );
      assert.ok(dimHandlerMatch, 'handleLoadedImageDimensions must exist');
      assert.ok(
        dimHandlerMatch[0].includes('isLowResolutionEditorialImage(loadedW, loadedH) || ratio > 2.45') &&
          dimHandlerMatch[0].includes('setUseContainedFallbackFit(true)'),
        'Low-res or ultra-wide editorial images must switch to useContainedFallbackFit instead of collapsing the card'
      );

      // 1d. Frame-1 deterministic slot presence & calm fixed-height fallback surface on imageError
      assert.ok(
        feedCardSrc.includes('const hasValidImage = hasArtVisualSlot || showAuthenticImage;'),
        'hasValidImage must remain deterministic from frame 1 (never flip on imageError)'
      );
      assert.ok(
        feedCardSrc.includes('styles.editorialImageFallback') &&
          feedCardSrc.includes('styles.youtubeImageFallbackHeader'),
        'FeedCard.tsx must render calm fixed-height fallback surfaces inside imageFrameHeight on imageError'
      );
      assert.ok(
        artStageMatch[0].includes('{imageError ? (') &&
          artStageMatch[0].includes('styles.editorialImageFallback'),
        'Museum art stage must keep fixed imageFrameHeight and render editorialImageFallback on imageError'
      );
    }
  );

  await t.test(
    'Case 2 (FeedScreen.tsx Web ScrollView + iPhone Native FlatList): platform-appropriate scrollers, zero per-card onLayout wrapper & universal EST_CARD_HEIGHT Chronik fallback',
    () => {
      // 2a. Web uses <ScrollView> with webScrollViewRef, testID="feed-flatlist", and overflowAnchor: 'auto'
      const webScrollBranchMatch = feedScreenSrc.match(
        /\{Platform\.OS === 'web' \? \(\s*<ScrollView[\s\S]*?<\/ScrollView>\s*\) : \(\s*<FlatList[\s\S]*?\/>\s*\)\}/
      );
      assert.ok(
        webScrollBranchMatch,
        'FeedScreen.tsx must branch Platform.OS === "web" to <ScrollView> and native to <FlatList>'
      );
      const [scrollBranchSrc] = webScrollBranchMatch;
      const splitIdx = scrollBranchSrc.indexOf(') : (');
      const webBranch = scrollBranchSrc.slice(0, splitIdx);
      const nativeBranch = scrollBranchSrc.slice(splitIdx);

      assert.ok(
        webBranch.includes('ref={webScrollViewRef}') &&
          webBranch.includes('testID="feed-flatlist"') &&
          webBranch.includes("overflowAnchor: 'auto'"),
        'Web <ScrollView> must bind ref={webScrollViewRef}, testID="feed-flatlist", and overflowAnchor: "auto"'
      );

      // 2b. Native iPhone uses <FlatList> with tuned windowing props
      assert.ok(
        nativeBranch.includes('ref={flatListRef}') &&
          nativeBranch.includes('testID="feed-flatlist"') &&
          nativeBranch.includes('initialNumToRender={6}') &&
          nativeBranch.includes('maxToRenderPerBatch={3}') &&
          nativeBranch.includes('windowSize={9}'),
        'Native <FlatList> must configure initialNumToRender={6}, maxToRenderPerBatch={3}, and windowSize={9}'
      );

      // 2c. Zero per-card <View onLayout wrapper in renderFlatListItem
      const renderItemMatch = feedScreenSrc.match(
        /const renderFlatListItem = useCallback\([\s\S]*?\n\s*\);/
      );
      assert.ok(renderItemMatch, 'renderFlatListItem must exist in FeedScreen.tsx');
      assert.equal(
        /<View[^>]*\bonLayout\b/.test(renderItemMatch[0]),
        false,
        'renderFlatListItem must NOT wrap cards in <View onLayout=...>'
      );
      assert.equal(
        feedScreenSrc.includes('handleCardLayout'),
        false,
        'Unused handleCardLayout callback must be removed from FeedScreen.tsx'
      );

      // 2d. flushVisibleCardsToChronik runs EST_CARD_HEIGHT fallback on both Web & Native
      const flushMatch = feedScreenSrc.match(
        /const flushVisibleCardsToChronik = useCallback\([\s\S]*?\n\s*\}, \[[^\]]*\]\);/
      );
      assert.ok(flushMatch, 'flushVisibleCardsToChronik must exist in FeedScreen.tsx');
      const flushBody = flushMatch[0];
      assert.ok(
        flushBody.includes('if (!hasAnyMeasuredLayout && currentFeedItems.length > 0)') &&
          flushBody.includes('const EST_CARD_HEIGHT = 380;'),
        'flushVisibleCardsToChronik must run EST_CARD_HEIGHT viewport estimation on both Web and Native'
      );
      assert.equal(
        flushBody.includes("if (!hasAnyMeasuredLayout && Platform.OS === 'web'"),
        false,
        'EST_CARD_HEIGHT Chronik fallback must NOT be restricted to web only'
      );
    }
  );

  await t.test(
    'Case 3 (FeedScreen.tsx zero PTR/Horizon layout jumps): zero wheel listener, constant paddingTop, floating absolute PTR overlay & zero mid-scroll setHorizonBarVisibility',
    () => {
      // 3a. Zero 'wheel' event listener in FeedScreen.tsx
      assert.equal(
        /addEventListener\s*\(\s*['"]wheel['"]/.test(feedScreenSrc),
        false,
        'FeedScreen.tsx must NOT attach a "wheel" event listener (prevents macOS trackpad inertia jumps)'
      );
      assert.equal(
        /removeEventListener\s*\(\s*['"]wheel['"]/.test(feedScreenSrc),
        false,
        'FeedScreen.tsx must NOT reference a "wheel" listener cleanup'
      );

      // 3b. paddingTop never conditionally drops to 6 when pullState.phase !== 'idle'
      assert.equal(
        /pullState\.phase\s*!==\s*'idle'\s*\?\s*6\b/.test(feedScreenSrc),
        false,
        'contentContainerStyle paddingTop must NEVER conditionally drop to 6 during pullState.phase !== "idle"'
      );
      const paddingTopMatches = feedScreenSrc.match(
        /paddingTop:\s*isEndlessStreamMode\s*\?\s*stickyHorizonBarHeight\s*\+\s*10\s*:\s*18/g
      );
      assert.ok(
        paddingTopMatches && paddingTopMatches.length >= 2,
        'Both Web ScrollView and Native FlatList must keep constant paddingTop: isEndlessStreamMode ? stickyHorizonBarHeight + 10 : 18'
      );

      // 3c. Pull indicator renders as floating position: 'absolute' overlay
      const pullBlockMatch = feedScreenSrc.match(
        /\{pullState\.phase !== 'idle' && \(\(\) => \{[\s\S]*?\n\s*\}\)\(\)\}/
      );
      assert.ok(pullBlockMatch, 'Pull-to-Refresh indicator render block must exist');
      assert.ok(
        pullBlockMatch[0].includes("position: 'absolute'") &&
          pullBlockMatch[0].includes('pointerEvents="box-none"') &&
          pullBlockMatch[0].includes('zIndex: 25'),
        'Pull-to-Refresh pill must render as a floating position: "absolute" overlay so it never shifts feed layout'
      );

      // 3d. handleScroll never calls setHorizonBarVisibility mid-scroll
      const handleScrollMatch = feedScreenSrc.match(
        /const handleScroll = useCallback\([\s\S]*?\n\s*\}, \[[^\]]*\]\);/
      );
      assert.ok(handleScrollMatch, 'handleScroll callback must exist in FeedScreen.tsx');
      assert.equal(
        handleScrollMatch[0].includes('setHorizonBarVisibility('),
        false,
        'handleScroll must NEVER call setHorizonBarVisibility mid-scroll (eliminates mid-scroll React re-renders)'
      );
    }
  );

  await t.test(
    'Case 4 (FeedScreen.tsx zero retroactive insertions & idle reservoir): initial visibleInfiniteCount = 16, bloom checkpoint >= 14 & post-hydration idle hydrateFromReservoir',
    () => {
      // 4a. Initial visibleInfiniteCount is 16 (and pagination increments by +10)
      assert.ok(
        feedScreenSrc.includes('const [visibleInfiniteCount, setVisibleInfiniteCount] = useState<number>(16);'),
        'Initial visibleInfiniteCount must be 16'
      );
      assert.ok(
        feedScreenSrc.includes('Math.min(prev + 10, totalInfiniteAvailable)'),
        'Infinite pagination step must use smoother prev + 10 increment'
      );

      // 4b. shouldInsertBloomCheckpoints uses totalInfiniteAvailable >= 14
      const bloomCheckMatch = feedScreenSrc.match(
        /const shouldInsertBloomCheckpoints =[\s\S]*?;/
      );
      assert.ok(bloomCheckMatch, 'shouldInsertBloomCheckpoints must exist in FeedScreen.tsx');
      assert.ok(
        bloomCheckMatch[0].includes('totalInfiniteAvailable >= 14'),
        'shouldInsertBloomCheckpoints must gate on totalInfiniteAvailable >= 14 to prevent retroactive insertions'
      );

      // 4c. hydrateFromReservoir runs in post-hydration idle useEffect rather than inside handleScroll
      const handleScrollMatch = feedScreenSrc.match(
        /const handleScroll = useCallback\([\s\S]*?\n\s*\}, \[[^\]]*\]\);/
      );
      assert.ok(handleScrollMatch, 'handleScroll callback must exist in FeedScreen.tsx');
      assert.equal(
        handleScrollMatch[0].includes('hydrateFromReservoir'),
        false,
        'handleScroll must NEVER invoke hydrateFromReservoir during active scrolling'
      );

      const idleReservoirMatch = feedScreenSrc.match(
        /\/\/ Quiet one-time post-hydration idle reservoir hydration[\s\S]*?\}, \[isHydrated\]\);/
      );
      assert.ok(
        idleReservoirMatch,
        'Post-hydration idle reservoir useEffect must exist in FeedScreen.tsx'
      );
      assert.ok(
        /feedRepository\s*\.\s*hydrateFromReservoir\(\)/.test(idleReservoirMatch[0]) &&
          idleReservoirMatch[0].includes('requestIdleCallback') &&
          idleReservoirMatch[0].includes('React.startTransition') &&
          idleReservoirMatch[0].includes('1800'),
        'Idle reservoir hydration must run post-hydration (1800ms + requestIdleCallback + startTransition) without interrupting scrolling'
      );
    }
  );
});

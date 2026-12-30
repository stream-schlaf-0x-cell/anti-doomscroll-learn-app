import React, { Suspense, useState, useMemo, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  FlatList,
  RefreshControl,
  TouchableOpacity,
  NativeSyntheticEvent,
  NativeScrollEvent,
  type ViewToken,
  useWindowDimensions,
  ActivityIndicator,
  Platform,
  TextInput,
  Modal,
  Animated
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { TopicTag, FeedItem, TOPIC_SPACE_MAP, UserProfile, ReadingInteraction } from '../../core/domain/types';
import { appStorage } from '../../core/data/storage';
import { useApp } from '../../core/context/AppContext';
import { Header } from '../../ui/components/Header';
import { FeedCard } from '../../ui/components/FeedCard';
import { typography, radius, spacing } from '../../ui/theme';
import { ScoredFeedItem, scoreFeedItem, sortFeedForDisplay, FeedSortMode, isHivemindLearningCard } from '../../core/domain/ranking';
import {
  Subchannel,
  defaultSpaceRepository,
  normalizeSpaceHandle,
  canonicalSpaceHandle,
  resolveItemSpaceHandle
} from '../../core/spaces/spaceRepository';
import type { MasterTab } from '../../ui/components/UltraMasterModal';
import { isFeatureEnabled } from '../../core/modules/featureRegistry';
import { ContinuousLiveNewsService, NewsHubFilterCategory } from '../../core/data/continuousLiveNewsService';
import {
  defaultBatchEditionEnricher,
  satisfiesCuratedBodyContract,
  satisfiesDefaultCuratedStandard,
  sanitizeCuratedFeedItem
} from '../../core/enrichment/batchEnricher';
import { seenImpressionsService, SeenImpressionRecord } from '../../core/data/seenImpressionsService';
import { loadAiCredentials, hasAiConfiguration } from '../../core/ai/atmenAiClient';
import { feedRepository } from '../../core/data/feedRepository';
import { openExternalInBrowser } from '../../core/utils/externalBrowser';
import { preloadUpcomingFeedImages } from '../../core/utils/imagePreloader';
import { upgradeImageResolutionUrl, optimizeImageUrl } from '../../core/utils/imageQuality';
import { FeedOperationBanner } from '../../ui/components/FeedOperationBanner';
import { FeedHorizonBar } from '../../ui/components/FeedHorizonBar';
import { FeedChannelBanner } from '../../ui/components/FeedChannelBanner';
import { AiOverviewCard } from '../../ui/components/AiOverviewCard';
import { GeminiScoutCard } from '../../ui/components/GeminiScoutCard';
import { runGeminiLearningScout } from '../../core/scout/geminiScoutService';
import { FeedOperationResult, defaultFeedOperationManager } from '../../core/feed/FeedOperationManager';
import { RecursiveLearningEngine } from '../../core/recommendations/recursiveLearningEngine';
import {
  holdFeedPresentation,
  prependRevealedItems,
  applyImmutableSessionLock,
  ArrivalsBannerState,
  INITIAL_ARRIVALS_BANNER_STATE,
  evaluateArrivalsBannerVisibility
} from '../../core/feed/feedPresentation';
import {
  PULL_REFRESH_DEADZONE,
  PULL_REFRESH_HOLD_MS,
  PULL_REFRESH_THRESHOLD,
  PULL_REFRESH_MAX,
  PULL_REFRESH_TOP_SETTLE_MS,
  PullToRefreshState,
  evaluateHorizonBarVisibility,
  evaluatePullToRefreshGesture,
  shouldUnlockFallbackTopLock
} from '../../core/feed/scrollUxController';
import type { NewsEvolutionBriefing } from '../../core/news/newsEvolutionService';
import {
  HivemindLearningTrack,
  hivemindLearningService,
  isDeprecatedShowcaseStarterItem,
  generateNextHivemindChapter
} from '../../core/learning/hivemindLearningService';

const DesktopRedditHeader = React.lazy(() =>
  import('../../ui/components/DesktopRedditHeader').then(m => ({ default: m.DesktopRedditHeader }))
);
const DesktopSidebar = React.lazy(() =>
  import('../../ui/components/DesktopSidebar').then(m => ({ default: m.DesktopSidebar }))
);
const UltraMasterModal = React.lazy(() =>
  import('../../ui/components/UltraMasterModal').then(m => ({ default: m.UltraMasterModal }))
);
const StreamGenerationProgressModal = React.lazy(() =>
  import('../../ui/components/StreamGenerationProgressModal').then(m => ({ default: m.StreamGenerationProgressModal }))
);
const AtmenBreathingPortal = React.lazy(() =>
  import('../breathing/AtmenBreathingPortal').then(m => ({ default: m.AtmenBreathingPortal }))
);
const HivemindStreamModal = React.lazy(() =>
  import('../../ui/components/HivemindStreamModal').then(m => ({ default: m.HivemindStreamModal }))
);
const NewsHubModal = React.lazy(() =>
  import('../../ui/components/NewsHubModal').then(m => ({ default: m.NewsHubModal }))
);
const NewsEvolutionModal = React.lazy(() =>
  import('../../ui/components/NewsEvolutionModal').then(m => ({ default: m.NewsEvolutionModal }))
);
const FeedOperationReportModal = React.lazy(() =>
  import('../../ui/components/FeedOperationReportModal').then(m => ({ default: m.FeedOperationReportModal }))
);

function useReadingStableFeed(items: ScoredFeedItem[], reading: boolean, scope: string): ScoredFeedItem[] {
  const latest = useMemo(() => ({ items, scope }), [items, scope]);
  const [previous, setPrevious] = useState(latest);
  const presented = holdFeedPresentation(previous, latest, reading);
  React.useEffect(() => setPrevious(presented), [presented]);
  return presented.items;
}

function formatCuratedAge(isoString: string): string {
  try {
    const diffMs = Date.now() - new Date(isoString).getTime();
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return 'vor wenigen Sekunden';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `vor ${diffMin} Min.`;
    const diffHours = Math.floor(diffMin / 60);
    return `vor ${diffHours} Std.`;
  } catch {
    return 'vor wenigen Sekunden';
  }
}

function inferTopicFromSpaceLocal(spaceHandle: string): TopicTag {
  const clean = spaceHandle.toLowerCase().replace(/^c\//, '');
  for (const [topic, meta] of Object.entries(TOPIC_SPACE_MAP)) {
    if (
      meta.space.toLowerCase() === spaceHandle.toLowerCase() ||
      meta.space.toLowerCase().replace(/^c\//, '') === clean
    ) {
      return topic as TopicTag;
    }
  }
  if (clean.includes('singularity') || clean.includes('ai') || clean.includes('ki') || clean.includes('acceleration') || clean.includes('tech')) {
    return 'ai_apple';
  }
  if (clean.includes('philosoph') || clean.includes('ethik') || clean.includes('erkenntnis') || clean.includes('dialektik')) {
    return 'philosophy_ethics';
  }
  if (clean.includes('sound') || clean.includes('synth') || clean.includes('musik') || clean.includes('klang')) {
    return 'sound_synthesis';
  }
  if (clean.includes('didaktik') || clean.includes('schule') || clean.includes('unterricht') || clean.includes('lehr')) {
    return 'german_didactics';
  }
  if (clean.includes('gesund') || clean.includes('bio') || clean.includes('schlaf') || clean.includes('fokus') || clean.includes('health')) {
    return 'health_biohacking';
  }
  if (clean.includes('meme') || clean.includes('satire') || clean.includes('humor') || clean.includes('comic')) {
    return 'memes_satire';
  }
  if (clean.includes('buch') || clean.includes('buecher') || clean.includes('books') || clean.includes('lesen')) {
    return 'book_mastery';
  }
  if (clean.includes('youtube') || clean.includes('video') || clean.includes('essay')) {
    return 'youtube_gems';
  }
  if (clean.includes('geist') || clean.includes('meditat') || clean.includes('achtsam') || clean.includes('kontemplation') || clean.includes('atmen')) {
    return 'contemplation_mind';
  }
  if (clean.includes('kunst') || clean.includes('art') || clean.includes('galerie') || clean.includes('design')) {
    return 'art_aesthetics';
  }
  if (clean.includes('chancen') || clean.includes('grant') || clean.includes('hebel')) {
    return 'opportunities_growth';
  }
  return 'science_society';
}

function isVisualGalleryChannelLocal(
  input:
    | string
    | {
        handle?: string;
        title?: string;
        description?: string;
        primaryTopic?: string;
      }
): boolean {
  const rawHandle = typeof input === 'string' ? input : input.handle || '';
  const spaceHandle = normalizeSpaceHandle(rawHandle || 'channel');
  const title = typeof input === 'object' ? input.title || '' : '';
  const description = typeof input === 'object' ? input.description || '' : '';
  const primaryTopic = typeof input === 'object' ? input.primaryTopic || '' : '';

  if (primaryTopic === 'contemplation_mind') return false;
  if (primaryTopic === 'art_aesthetics' || primaryTopic === 'memes_satire') return true;
  if (
    primaryTopic === 'ai_apple' ||
    primaryTopic === 'sound_synthesis' ||
    primaryTopic === 'german_didactics' ||
    primaryTopic === 'health_biohacking' ||
    primaryTopic === 'philosophy_ethics' ||
    primaryTopic === 'book_mastery' ||
    primaryTopic === 'opportunities_growth'
  ) {
    return false;
  }

  const slug = spaceHandle.replace(/^c\//, '').replace(/[_-]+/g, ' ').toLowerCase();
  const hay = `${slug} ${title.toLowerCase()} ${description.toLowerCase()}`.trim();

  if (/\b(buddhismus|buddhis|kontemplation|kontemplat|meditation|achtsamkeit|mindfulness|stille|zen|vipassana|qi gong|dao|tao)\b/i.test(hay)) {
    return false;
  }
  if (/\b(acceleration|ai|ki|llm|machine learning|frontier ai|apple|synth|synth_alchemie|modular|eurorack|ableton|klang|klangforschung|audio|coding|programming|rust|typescript|linux|software|hardware|halbleiter|gpu)\b/i.test(hay)) {
    return false;
  }
  if (/\b(visible learning|visivle learning|visible_learning|visivle_learning|hattie|didaktik|didaktik_labor|education|bildung|bildungsarchitektur|pedagogy|pädagogik|paedagogik|schule|unterricht|lehrer|psychology|psychologie|lernpsychologie|cognitive|kognitiv|health|longevity|health_longevity|biohacking|schlaf|neurobiologie|medizin|medicine|physik|biologie|chemie|mathematik)\b/i.test(hay)) {
    return false;
  }
  return /\b(art|kunst|kunst_galerie|galerie|gallery|photography|fotografie|foto|architecture|architektur|brutalismus|design|aesthetics|ästhetik|aesthetik|comics|memes|museum|painting|malerei|visual|bauhaus|skulptur)\b/i.test(hay);
}

function resolveFeedCardPreloadImageUrl(item: FeedItem): string | undefined {
  const isMeme =
    item.format === 'meme' ||
    item.space === 'c/memes' ||
    item.primaryTopic === 'memes_satire' ||
    Boolean(item.memeMeta);
  const isArt = item.format === 'art_showcase' || Boolean(item.artMeta);
  const rawUrl = isArt ? (item.artMeta?.highResImageUrl || item.imageUrl) : item.imageUrl;
  if (!rawUrl || !rawUrl.trim()) return undefined;
  if (!isArt && item.hasAuthenticImage === false) return undefined;
  return isMeme || isArt ? optimizeImageUrl(rawUrl, 800) : upgradeImageResolutionUrl(rawUrl, 800);
}

type FeedFlatListRow =
  | {
      kind: 'card';
      key: string;
      cardIndex: number;
      item: ScoredFeedItem;
      isHero: boolean;
      isFocused: boolean;
      trackProgressPercent?: number;
      isTrackStepCompleted?: boolean;
      historyBadgeText?: string;
      allowDismiss?: boolean;
      enableHivemindActions?: boolean;
    }
  | {
      kind: 'evergreen_divider';
      key: string;
    }
  | {
      kind: 'bloom_checkpoint';
      type: 'bloom_checkpoint';
      key: string;
      exploredCount: number;
    };

export const FeedScreen: React.FC = () => {
  const {
    activeTab,
    selectedArticle,
    dailyEdition,
    discoveryItems,
    openWebItems,
    savedArticles,
    historyItems,
    historySortOrder,
    setHistorySortOrder,
    clearAppearanceHistory,
    recordCardAppearances,
    colors,
    isDark,
    palette,
    refreshFeed,
    recomputeFeed,
    refreshLiveFeed,
    activeFeedOption,
    setActiveFeedOption,
    profile,
    interactions,
    dismissedItemIds,
    dismissItem,
    undoDismissItem,
    selectedFilter,
    setSelectedFilter,
    searchQuery,
    setSearchQuery,
    openArticle,
    toggleSaveItem,
    spaces,
    updateSpace,
    isHydrated,
    scheduleCloudSyncPush,
    feedScrollToTopSignal,
    wakeRefreshSignal,
    lastWakeWasNewDay,
    registerRenderedFeedIds
  } = useApp();
  const { width } = useWindowDimensions();
  const isDesktop = width >= 960;
  const feedCardWidth = isDesktop ? Math.min(width - 340, 740) : Math.min(width - 24, 740);
  const soundGroundingEnabled = isFeatureEnabled(profile, 'sound_grounding');
  const whyThisEnabled = isFeatureEnabled(profile, 'why_this_transparency');
  const quickTakeawaysEnabled = isFeatureEnabled(profile, 'card_quick_takeaways');
  const geminiScoutEnabled = isFeatureEnabled(profile, 'gemini_scout');
  const [isRunningScoutOnDemand, setIsRunningScoutOnDemand] = useState<boolean>(false);
  const [scoutStatusMessage, setScoutStatusMessage] = useState<string | null>(null);

  React.useEffect(() => {
    if (!geminiScoutEnabled && selectedFilter.toLowerCase() === 'c/scout') {
      setSelectedFilter('all');
    }
  }, [geminiScoutEnabled, selectedFilter, setSelectedFilter]);

  const [sortMode, setSortMode] = useState<FeedSortMode>('for_you');
  const [uiSortMode, setUiSortMode] = useState<FeedSortMode>(sortMode);
  React.useEffect(() => {
    setUiSortMode(sortMode);
  }, [sortMode]);
  const [seenIds, setSeenIds] = useState<Set<string>>(() => seenImpressionsService.getSeenIdsSync());
  const [seenRecordMap, setSeenRecordMap] = useState<Map<string, SeenImpressionRecord>>(() => seenImpressionsService.getSeenRecordMapSync());

  const syncSeenStateFromService = useCallback(() => {
    const nextIds = seenImpressionsService.getSeenIdsSync();
    setSeenIds(prev => {
      if (prev.size === nextIds.size) {
        let allMatch = true;
        for (const id of nextIds) {
          if (!prev.has(id)) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return prev;
      }
      return nextIds;
    });
    const nextRecords = seenImpressionsService.getSeenRecordMapSync();
    setSeenRecordMap(prev => {
      if (prev.size === nextRecords.size) {
        let allMatch = true;
        for (const [id, rec] of nextRecords) {
          const prevRec = prev.get(id);
          if (!prevRec || prevRec.firstSeenAt !== rec.firstSeenAt || prevRec.lastSeenAt !== rec.lastSeenAt) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return prev;
      }
      return nextRecords;
    });
  }, []);

  React.useEffect(() => {
    void seenImpressionsService.getSeenIds().then(setSeenIds);
    void seenImpressionsService.getSeenRecordMap().then(setSeenRecordMap);
    return seenImpressionsService.subscribe(() => {
      // Immediately reflect initial storage/CloudSync hydration when local state was still empty
      setSeenIds(prev => (prev.size === 0 ? seenImpressionsService.getSeenIdsSync() : prev));
      setSeenRecordMap(prev => (prev.size === 0 ? seenImpressionsService.getSeenRecordMapSync() : prev));
    });
  }, []);
  const [isScrolledDown, setIsScrolledDown] = useState<boolean>(false);
  const isScrolledDownRef = React.useRef<boolean>(false);
  const scrollYRef = React.useRef<number>(0);
  const scrollOffsetYRef = React.useRef<number>(0);
  const flatListRef = React.useRef<FlatList<FeedFlatListRow>>(null);
  const webScrollViewRef = React.useRef<ScrollView>(null);
  const feedColumnRef = React.useRef<View>(null);

  // Sticky auto-hide / scroll-up-reveal Horizon Switcher & Pull-to-Refresh state
  const [horizonBarVisible, setHorizonBarVisible] = useState<boolean>(true);
  const horizonBarVisibleRef = React.useRef<boolean>(true);
  const horizonBarFocusedRef = React.useRef<boolean>(false);
  const lastClampedScrollYRef = React.useRef<number>(0);
  const wasAtTopRef = React.useRef<boolean>(true);
  const reachedTopAtRef = React.useRef<number>(Date.now());
  const thresholdReachedAtRef = React.useRef<number | null>(null);
  const horizonBarAnim = React.useRef(new Animated.Value(1)).current;

  const setHorizonBarVisibility = useCallback((nextVisible: boolean) => {
    if (horizonBarVisibleRef.current === nextVisible) return;
    horizonBarVisibleRef.current = nextVisible;
    setHorizonBarVisible(nextVisible);
    Animated.timing(horizonBarAnim, {
      toValue: nextVisible ? 1 : 0,
      duration: nextVisible ? 190 : 170,
      useNativeDriver: Platform.OS !== 'web'
    }).start();
  }, [horizonBarAnim]);

  const handleHorizonBarFocus = useCallback(() => {
    horizonBarFocusedRef.current = true;
    setHorizonBarVisibility(true);
  }, [setHorizonBarVisibility]);

  const handleHorizonBarBlur = useCallback((event: any) => {
    const currentTarget = event?.currentTarget;
    const relatedTarget = event?.relatedTarget;
    if (
      currentTarget &&
      relatedTarget &&
      typeof currentTarget.contains === 'function' &&
      currentTarget.contains(relatedTarget)
    ) {
      return;
    }
    horizonBarFocusedRef.current = false;
  }, []);

  const [pullState, setPullState] = useState<PullToRefreshState>(() =>
    evaluatePullToRefreshGesture({ pullDeltaY: 0, isRefreshing: false })
  );
  const pullStateRef = React.useRef<PullToRefreshState>(pullState);
  const refreshingRef = React.useRef<boolean>(false);
  const refreshRotatedIdsRef = React.useRef<Set<string>>(new Set());
  const currentFeedItemsRef = React.useRef<ScoredFeedItem[]>([]);
  const recordedViewportIdsRef = React.useRef<Set<string>>(new Set());

  const scrollToFeedTop = useCallback((animated = true) => {
    lastClampedScrollYRef.current = 0;
    wasAtTopRef.current = true;
    reachedTopAtRef.current = Date.now();
    setHorizonBarVisibility(true);
    if (Platform.OS === 'web') {
      webScrollViewRef.current?.scrollTo({ y: 0, animated });
    } else {
      flatListRef.current?.scrollToOffset({ offset: 0, animated });
    }
  }, [setHorizonBarVisibility]);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => defaultFeedOperationManager.getPinnedItemIds());

  // Explicit user tap scroll-to-top signal (e.g. tapping active Stream tab or Home brand logo)
  const lastScrollSignalRef = React.useRef(feedScrollToTopSignal);
  React.useEffect(() => {
    if (feedScrollToTopSignal > lastScrollSignalRef.current) {
      lastScrollSignalRef.current = feedScrollToTopSignal;
      scrollToFeedTop(true);
    }
  }, [feedScrollToTopSignal, scrollToFeedTop]);

  // Viewport Top-Lock & Background Arrivals (WP 1, WP 3 & WP 5)
  const hydratedAtRef = React.useRef<number | null>(isHydrated ? Date.now() : null);
  React.useEffect(() => {
    if (isHydrated && hydratedAtRef.current === null) {
      hydratedAtRef.current = Date.now();
    }
  }, [isHydrated]);
  const sessionStartedAt = React.useRef<number>(Date.now());
  const surfacedArrivalIdsRef = React.useRef<Set<string>>(new Set());
  const lockedTopItemIdsRef = React.useRef<string[] | null>(null);
  const hasCommittedInitialViewportRef = React.useRef<boolean>(false);
  const previousScopeRef = React.useRef<string>('');
  const lastScopeForFreezeRef = React.useRef<string>('');
  const revealScrollGraceUntilRef = React.useRef<number>(0);
  const frozenRenderedFreshRef = React.useRef<ScoredFeedItem[]>([]);
  const committedSessionIdsRef = React.useRef<Set<string>>(new Set());
  const hasUnlockedFallbackOnceRef = React.useRef<boolean>(false);
  const sessionFrozenRenderedRef = React.useRef<ScoredFeedItem[]>([]);
  const lastCommittedScopeRef = React.useRef<string>('');
  const newArrivalsQueueRef = React.useRef<ScoredFeedItem[]>([]);
  const [pendingStreamArrivals, setPendingStreamArrivals] = useState<ScoredFeedItem[]>([]);
  const [isLoadingToday, setIsLoadingToday] = useState<boolean>(false);
  const [arrivalsBannerState, setArrivalsBannerState] = useState<ArrivalsBannerState>(INITIAL_ARRIVALS_BANNER_STATE);
  const arrivalsBannerStateRef = React.useRef<ArrivalsBannerState>(INITIAL_ARRIVALS_BANNER_STATE);
  const pendingBannerTotalRef = React.useRef<number>(0);
  const injectedLiveNewsIdsRef = React.useRef<Set<string>>(new Set());

  // Restore today's surfaced arrival IDs so duplicate background items never re-trigger the pill repeatedly
  React.useEffect(() => {
    void appStorage.getItem('@atem:surfaced_arrival_ids:v1').then((raw: string | null) => {
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            surfacedArrivalIdsRef.current = new Set(parsed.map(String));
          }
        } catch {
          // Non-fatal
        }
      }
    });
  }, []);

  const [pendingNewItemIds, setPendingNewItemIds] = useState<string[]>([]);
  const [revealedNewItems, setRevealedNewItems] = useState<FeedItem[]>([]);

  const handleSortChange = useCallback((mode: FeedSortMode) => {
    // Immediate synchronous pill feedback (< 16 ms) before deferred heavy sort/list transition
    setUiSortMode(mode);
    sessionStartedAt.current = Date.now();
    defaultFeedOperationManager.clearAutomaticPins();
    lockedTopItemIdsRef.current = null;
    hasCommittedInitialViewportRef.current = false;
    hasUnlockedFallbackOnceRef.current = false;
    committedSessionIdsRef.current.clear();
    sessionFrozenRenderedRef.current = [];
    newArrivalsQueueRef.current = [];
    frozenRenderedFreshRef.current = [];
    revealScrollGraceUntilRef.current = Date.now() + 800;
    setHorizonBarVisibility(true);
    lastClampedScrollYRef.current = 0;
    scrollToFeedTop(true);

    React.startTransition(() => {
      setPinnedIds(defaultFeedOperationManager.getPinnedItemIds());
      setPendingStreamArrivals([]);
      setPendingNewItemIds([]);
      setVisibleInfiniteCount(16);
      setSortMode(mode);
      setActiveCardIndex(0);
    });

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        React.startTransition(() => {
          syncSeenStateFromService();
        });
      });
    } else {
      React.startTransition(() => {
        syncSeenStateFromService();
      });
    }
  }, [scrollToFeedTop, setHorizonBarVisibility, syncSeenStateFromService]);

  // Wake-on-Focus & New-Day Signal Handler: refreshes seen filter and unlocks yesterday's frozen viewport ONLY on true new calendar day
  const lastHandledWakeSignalRef = React.useRef<number>(wakeRefreshSignal);
  React.useEffect(() => {
    if (wakeRefreshSignal <= lastHandledWakeSignalRef.current) return;
    lastHandledWakeSignalRef.current = wakeRefreshSignal;
    syncSeenStateFromService();
    if (lastWakeWasNewDay) {
      sessionStartedAt.current = Date.now();
      lockedTopItemIdsRef.current = null;
      hasCommittedInitialViewportRef.current = false;
      hasUnlockedFallbackOnceRef.current = false;
      committedSessionIdsRef.current.clear();
      sessionFrozenRenderedRef.current = [];
      frozenRenderedFreshRef.current = [];
      newArrivalsQueueRef.current = [];
      setPendingStreamArrivals([]);
      setPendingNewItemIds([]);
      scrollToFeedTop(false);
    }
  }, [wakeRefreshSignal, lastWakeWasNewDay, syncSeenStateFromService, scrollToFeedTop]);
  const [curatedSelection, setCuratedSelection] = useState<{
    items: FeedItem[];
    timestamp: string;
    returnFilter: string;
    mode?: 'news' | 'evergreen';
    topicTitle?: string;
  } | null>(null);
  const [editingChannel, setEditingChannel] = useState<{
    originalHandle: string;
    handle: string;
    title: string;
    description: string;
    accentColor: string;
  } | null>(null);
  const [lastOperationResult, setLastOperationResult] = useState<FeedOperationResult | null>(null);

  const presentationScope = `${activeFeedOption}:${selectedFilter}:${searchQuery}:${sortMode}`;
  const [visibleInfiniteCount, setVisibleInfiniteCount] = useState<number>(16);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [simToast, setSimToast] = useState<string | null>(null);
  const simToastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const showTransientToast = useCallback((message: string, durationMs = 3000) => {
    if (simToastTimerRef.current) {
      clearTimeout(simToastTimerRef.current);
    }
    setSimToast(message);
    simToastTimerRef.current = setTimeout(() => {
      simToastTimerRef.current = null;
      setSimToast(null);
    }, durationMs);
  }, []);
  React.useEffect(() => {
    return () => {
      if (simToastTimerRef.current) {
        clearTimeout(simToastTimerRef.current);
      }
    };
  }, []);
  const subchannels = spaces;
  const [showMasterModal, setShowMasterModal] = useState<boolean>(false);
  const [masterModalTab, setMasterModalTab] = useState<MasterTab>('channels');
  const [isGeneratingPocket, setIsGeneratingPocket] = useState<boolean>(false);
  const [showProgressModal, setShowProgressModal] = useState<boolean>(false);
  const [progressSpaceName, setProgressSpaceName] = useState<string>('');
  const [streamProgress, setStreamProgress] = useState<number>(0);
  const [streamStatusText, setStreamStatusText] = useState<string>('');
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamFinished, setStreamFinished] = useState<boolean>(false);
  const [showBreathingModal, setShowBreathingModal] = useState<boolean>(false);
  const [showHivemindModal, setShowHivemindModal] = useState<boolean>(false);
  const [hivemindTracks, setHivemindTracks] = useState<HivemindLearningTrack[]>(() => hivemindLearningService.getTracksSync());
  const [activeHivemindTrackId, setActiveHivemindTrackId] = useState<string | null>(null);
  const [isLoadingNextHivemindChapter, setIsLoadingNextHivemindChapter] = useState<boolean>(false);

  React.useEffect(() => {
    void hivemindLearningService.getTracks().then(loaded => {
      setHivemindTracks(loaded);
      const allTrackItems = loaded.flatMap(t => t.items);
      if (allTrackItems.length > 0 && (feedRepository as any).addItems) {
        (feedRepository as any).addItems(allTrackItems);
      }
    });
    return hivemindLearningService.subscribe(loaded => {
      setHivemindTracks(loaded);
      const allTrackItems = loaded.flatMap(t => t.items);
      if (allTrackItems.length > 0 && (feedRepository as any).addItems) {
        (feedRepository as any).addItems(allTrackItems);
      }
    });
  }, []);

  const trackByIdMap = useMemo(() => {
    return new Map(hivemindTracks.map(t => [t.id, t]));
  }, [hivemindTracks]);

  const activeHivemindTrack = useMemo(() => {
    if (!activeHivemindTrackId) return null;
    return trackByIdMap.get(activeHivemindTrackId) || null;
  }, [activeHivemindTrackId, trackByIdMap]);

  const handleStartFocusTrack = useCallback((trackId: string) => {
    setActiveHivemindTrackId(trackId);
    setCuratedSelection(null);
    setActiveFeedOption('infinite');
    scrollToFeedTop(true);
  }, [setActiveFeedOption, scrollToFeedTop]);

  const handleCompleteHivemindStep = useCallback(async (trackId: string, itemId: string) => {
    await hivemindLearningService.markItemCompleted(trackId, itemId);
    scheduleCloudSyncPush();
  }, [scheduleCloudSyncPush]);

  const handleLoadNextHivemindChapter = useCallback(async (trackId: string) => {
    if (isLoadingNextHivemindChapter) return;
    setIsLoadingNextHivemindChapter(true);
    try {
      const creds = await loadAiCredentials();
      const updated = await generateNextHivemindChapter(trackId, { credentials: creds });
      if (updated.items.length > 0 && (feedRepository as any).addItems) {
        (feedRepository as any).addItems(updated.items);
      }
      scheduleCloudSyncPush();
    } catch (e) {
      console.warn('Fehler beim Laden des nächsten Hivemind-Kapitels:', e);
    } finally {
      setIsLoadingNextHivemindChapter(false);
    }
  }, [isLoadingNextHivemindChapter, scheduleCloudSyncPush]);

  // Live News Hub & Classics State
  const [liveNewsCategory, setLiveNewsCategory] = useState<NewsHubFilterCategory>('all');
  const [liveNewsWindowMode, setLiveNewsWindowMode] = useState<'7d_quality' | '48h_fresh' | 'chronological'>('chronological');
  const [newsSearchQuery, setNewsSearchQuery] = useState<string>('');
  const [liveNewsItems, setLiveNewsItems] = useState<FeedItem[]>([]);
  const [liveNewsLoading, setLiveNewsLoading] = useState<boolean>(false);
  const [liveNewsLimit, setLiveNewsLimit] = useState<number>(40);
  const [showNewsHubSettingsModal, setShowNewsHubSettingsModal] = useState<boolean>(false);
  const [classicsItems, setClassicsItems] = useState<FeedItem[]>([]);
  const [showEvolutionModal, setShowEvolutionModal] = useState<boolean>(false);
  const [evolutionLoading, setEvolutionLoading] = useState<boolean>(false);
  const [evolutionBriefing, setEvolutionBriefing] = useState<NewsEvolutionBriefing | null>(null);

  const handleOpenEvolution = useCallback(async (forceRefresh = false) => {
    setShowEvolutionModal(true);
    if (!evolutionBriefing || forceRefresh) {
      setEvolutionLoading(true);
      try {
        const { NewsEvolutionService } = await import('../../core/news/newsEvolutionService');
        const briefing = await NewsEvolutionService.generateEvolutionBriefing(liveNewsItems, { forceRefresh });
        setEvolutionBriefing(briefing);
      } catch (err) {
        console.warn('News evolution briefing generation failed:', err);
      } finally {
        setEvolutionLoading(false);
      }
    }
  }, [evolutionBriefing, liveNewsItems]);

  // Step 4: Keep arrivals banner visibility synchronized quietly with pending count & scroll offset
  const pendingBannerTotal = new Set([...pendingNewItemIds, ...pendingStreamArrivals.map(i => i.id)]).size;
  pendingBannerTotalRef.current = pendingBannerTotal;
  React.useEffect(() => {
    const nextBanner = evaluateArrivalsBannerVisibility(
      arrivalsBannerStateRef.current,
      pendingBannerTotal,
      scrollOffsetYRef.current
    );
    arrivalsBannerStateRef.current = nextBanner;
    setArrivalsBannerState(nextBanner);
  }, [pendingBannerTotal]);

  // Progressive live news provider updates: feed live arrivals into Heute + Live News (debounced 450ms)
  React.useEffect(() => {
    let recomputeTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = ContinuousLiveNewsService.subscribe(event => {
      if (event.items.length === 0) return;
      if (activeFeedOption === 'live_news' || sortMode === 'today') {
        setLiveNewsItems(event.items);
      }
      const unseen = event.items.filter(it => !injectedLiveNewsIdsRef.current.has(it.id));
      if (unseen.length > 0 && feedRepository.addItems) {
        for (const it of unseen) injectedLiveNewsIdsRef.current.add(it.id);
        feedRepository.addItems(unseen, { operationType: 'background_sync', pinInserted: false });
        if (sortMode === 'today' && committedSessionIdsRef.current.size === 0) {
          lockedTopItemIdsRef.current = null;
          hasCommittedInitialViewportRef.current = false;
        }
        if (recomputeTimer) clearTimeout(recomputeTimer);
        recomputeTimer = setTimeout(() => {
          recomputeTimer = null;
          void recomputeFeed();
        }, 450);
      }
    });
    return () => {
      if (recomputeTimer) clearTimeout(recomputeTimer);
      unsubscribe();
    };
  }, [activeFeedOption, sortMode, recomputeFeed]);

  // Step 2: Switching to "⚡ Heute" actively refreshes fresh live news without blocking
  React.useEffect(() => {
    if (sortMode !== 'today') return;
    let cancelled = false;
    setIsLoadingToday(true);
    void ContinuousLiveNewsService.refreshLiveFeeds(false)
      .then(fresh => {
        if (cancelled) return;
        if (fresh.length > 0) {
          setLiveNewsItems(fresh);
          const unseen = fresh.filter(it => !injectedLiveNewsIdsRef.current.has(it.id));
          if (unseen.length > 0 && feedRepository.addItems) {
            for (const it of unseen) injectedLiveNewsIdsRef.current.add(it.id);
            feedRepository.addItems(unseen, { operationType: 'background_sync', pinInserted: false });
            if (committedSessionIdsRef.current.size === 0) {
              lockedTopItemIdsRef.current = null;
              hasCommittedInitialViewportRef.current = false;
            }
            void recomputeFeed();
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setIsLoadingToday(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sortMode, recomputeFeed]);

  const activeTopic: TopicTag | undefined = useMemo(() => {
    if (selectedFilter === 'all') return undefined;
    const sub = subchannels.find(
      s => s.handle.toLowerCase() === selectedFilter.toLowerCase() || s.primaryTopic === selectedFilter
    );
    // Custom channels must never fall back to generic topic inference to prevent flooding with unrelated science articles
    if (sub?.isCustom) return undefined;
    if (sub?.primaryTopic) return sub.primaryTopic;
    const entry = (Object.entries(TOPIC_SPACE_MAP) as [TopicTag, (typeof TOPIC_SPACE_MAP)[TopicTag]][]).find(
      ([_, meta]) => meta.space.toLowerCase() === selectedFilter.toLowerCase()
    );
    if (entry) return entry[0] as TopicTag;
    if (selectedFilter in profile.explicitInterests) return selectedFilter as TopicTag;
    return inferTopicFromSpaceLocal(selectedFilter);
  }, [selectedFilter, subchannels, profile.explicitInterests]);

  const loadLiveNews = useCallback(async (forceRefresh = false) => {
    setLiveNewsLoading(true);
    try {
      const items = await ContinuousLiveNewsService.getLiveStream({
        category: liveNewsCategory,
        query: newsSearchQuery.trim() || undefined,
        limit: liveNewsLimit,
        forceRefresh,
        windowMode: liveNewsWindowMode
      });
      setLiveNewsItems(items);
      if (forceRefresh) {
        const newCount = ContinuousLiveNewsService.getLastRefreshNewCount();
        if (newCount > 0) {
          setSimToast(`${newCount} neue Live-Meldungen geladen`);
        } else {
          setSimToast('Geprüft vor wenigen Sekunden – keine neuen Meldungen');
        }
        setTimeout(() => setSimToast(null), 3000);
      }
    } catch {
      // Non-fatal
    } finally {
      setLiveNewsLoading(false);
    }
  }, [liveNewsCategory, newsSearchQuery, liveNewsLimit, liveNewsWindowMode]);

  React.useEffect(() => {
    if (activeFeedOption === 'live_news') {
      void loadLiveNews();
    } else if (activeFeedOption === 'classics') {
      setClassicsItems(ContinuousLiveNewsService.getEvergreenClassics());
    }
  }, [activeFeedOption, loadLiveNews]);

  // 100% Subchannel Purity: inside a c/... channel, ONLY items belonging to that channel are shown.
  // Never pad or backfill a subchannel with cards from other channels.
  const selectedSpaceContext = useMemo(() => {
    if (selectedFilter === 'all') return null;
    const filterLower = selectedFilter.toLowerCase();
    const currentSpace = subchannels.find(
      s => s.handle.toLowerCase() === filterLower || s.primaryTopic === selectedFilter
    );
    const targetHandle = currentSpace
      ? canonicalSpaceHandle(currentSpace.handle)
      : filterLower.startsWith('c/')
      ? canonicalSpaceHandle(selectedFilter)
      : null;
    const isVisualGallery = isVisualGalleryChannelLocal(
      currentSpace
        ? {
            handle: currentSpace.handle,
            title: currentSpace.title,
            description: currentSpace.description,
            primaryTopic: currentSpace.primaryTopic
          }
        : selectedFilter
    );
    return { targetHandle, isVisualGallery };
  }, [selectedFilter, subchannels]);

  const matchesSelectedSpace = useCallback((item: FeedItem): boolean => {
    if (!geminiScoutEnabled && item.scoutMeta) {
      return false;
    }
    if (selectedFilter.toLowerCase() === 'c/scout') {
      return geminiScoutEnabled && Boolean(item.scoutMeta);
    }
    if (selectedFilter === 'all' || !selectedSpaceContext) {
      // Subchannel Priority: 'channel_only' spaces only appear when explicitly opened
      const itemSpace = resolveItemSpaceHandle(item);
      if (itemSpace) {
        const space = subchannels.find(s => canonicalSpaceHandle(s.handle) === itemSpace);
        if (space?.feedPriority === 'channel_only') {
          return false;
        }
      }
      return true;
    }
    const { targetHandle, isVisualGallery } = selectedSpaceContext;

    // Visual-first archetype (e.g. c/kunst_galerie, c/architektur): strictly require an image
    if (isVisualGallery && !(item.imageUrl && item.imageUrl.trim().length > 0)) {
      return false;
    }

    if (targetHandle) {
      return resolveItemSpaceHandle(item) === targetHandle;
    }

    // Pure topic filter (no channel handle)
    const topicFilter = (activeTopic || selectedFilter) as TopicTag;
    return item.primaryTopic === topicFilter || item.topics.includes(topicFilter);
  }, [selectedFilter, selectedSpaceContext, activeTopic, subchannels, geminiScoutEnabled]);

  // Context-accurate pending changes: only count genuine post-boot inserted items matching current space and search query
  React.useEffect(() => defaultFeedOperationManager.subscribe(result => {
    if (result.operationType !== 'background_sync') {
      setLastOperationResult(result);
    }
    setPinnedIds(defaultFeedOperationManager.getPinnedItemIds());

    const isPostBoot =
      hydratedAtRef.current !== null && Date.now() >= hydratedAtRef.current + 3500;
    const isManualResearchOp = result.operationType === 'manual_refresh';
    const isIncrementalBackground =
      result.operationType === 'background_sync' &&
      isPostBoot &&
      result.insertedCount > 0 &&
      result.insertedCount <= 80;

    if ((isManualResearchOp || isIncrementalBackground) && result.insertedIds && result.insertedIds.length > 0) {
      const allAvailable = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
      const matchingIds = result.insertedIds.filter(id => {
        if (surfacedArrivalIdsRef.current.has(id)) return false;
        const item = allAvailable.find(i => i.id === id);
        if (!item) return false;
        if (!matchesSelectedSpace(item)) return false;
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase().trim();
          const hay = `${item.title} ${item.subtitle || ''} ${item.feedText || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (matchingIds.length > 0) {
        setPendingNewItemIds(prev => [...new Set([...prev, ...matchingIds])]);
      }
    }
  }), [matchesSelectedSpace, searchQuery]);

  const handleRevealPendingArrivals = useCallback(() => {
    const allAvailable = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
    const byId = new Map<string, FeedItem>();
    for (const item of pendingStreamArrivals) {
      byId.set(item.id, item);
    }
    for (const id of pendingNewItemIds) {
      if (!byId.has(id)) {
        const match = allAvailable.find(i => i.id === id);
        if (match) byId.set(id, match);
      }
    }
    const itemsToReveal = Array.from(byId.values());
    const newArrivalIds = itemsToReveal.map(i => i.id);

    // Immediately clear all queues, freeze buffers, and banner state before scrolling
    revealScrollGraceUntilRef.current = Date.now() + 1400;
    newArrivalsQueueRef.current = [];
    hasUnlockedFallbackOnceRef.current = false;
    committedSessionIdsRef.current.clear();
    sessionFrozenRenderedRef.current = [];
    frozenRenderedFreshRef.current = [];
    setPendingStreamArrivals([]);
    setPendingNewItemIds([]);
    setRevealedNewItems([]);
    isScrolledDownRef.current = false;
    setIsScrolledDown(false);
    scrollYRef.current = 0;

    if (newArrivalIds.length > 0) {
      for (const id of newArrivalIds) {
        surfacedArrivalIdsRef.current.add(id);
        defaultFeedOperationManager.pinItem(id);
      }
      void appStorage.setItem(
        '@atem:surfaced_arrival_ids:v1',
        JSON.stringify(Array.from(surfacedArrivalIdsRef.current).slice(-200))
      );

      const previousLocked = lockedTopItemIdsRef.current || [];
      lockedTopItemIdsRef.current = Array.from(new Set([...newArrivalIds, ...previousLocked]));
      hasCommittedInitialViewportRef.current = true;
      setPinnedIds(defaultFeedOperationManager.getPinnedItemIds());
      void recomputeFeed();
    }

    scrollToFeedTop(true);
    if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch {
        window.scrollTo(0, 0);
      }
    }
  }, [pendingStreamArrivals, pendingNewItemIds, recomputeFeed, scrollToFeedTop]);

  const loadSubchannels = useCallback(async () => {
    await defaultSpaceRepository.notify();
  }, []);

  // Universal Subchannel Flourishing Engine (Work Package 2)
  const [isFlourishingChannel, setIsFlourishingChannel] = useState<boolean>(false);
  const [flourishStageText, setFlourishStageText] = useState<string>('');

  const handleFlourishActiveChannel = useCallback(async (silent = false): Promise<number> => {
    if (selectedFilter === 'all' || isFlourishingChannel) return 0;
    const channelObj = subchannels.find(
      s => s.handle.toLowerCase() === selectedFilter.toLowerCase() || s.primaryTopic === selectedFilter
    ) || selectedFilter;

    setIsFlourishingChannel(true);
    if (!silent) {
      setFlourishStageText('Suche neue Studien, Diskurse & Perspektiven…');
    }
    try {
      const { SubchannelFlourishService } = await import('../../core/ingestion/subchannelFlourishService');
      const existingIds = new Set(
        (feedRepository.getAllItems ? feedRepository.getAllItems() : []).map(i => i.id)
      );
      const res = await SubchannelFlourishService.flourishChannel(channelObj, {
        existingIds,
        targetCount: 25,
        force: true,
        customYouTubeChannels: profile.subscribedYouTubeChannels,
        onProgress: (_pct, label) => {
          if (!silent) setFlourishStageText(label);
        }
      });
      const addedCount = res.addedItems.length;
      if (addedCount > 0) {
        for (const item of res.addedItems) {
          refreshRotatedIdsRef.current.delete(item.id);
          surfacedArrivalIdsRef.current.add(item.id);
        }
        feedRepository.addItems(res.addedItems, { operationType: 'manual_refresh', pinInserted: true });
        revealScrollGraceUntilRef.current = Date.now() + 1400;
        lockedTopItemIdsRef.current = null;
        hasCommittedInitialViewportRef.current = false;
        hasUnlockedFallbackOnceRef.current = false;
        committedSessionIdsRef.current.clear();
        sessionFrozenRenderedRef.current = [];
        frozenRenderedFreshRef.current = [];
        newArrivalsQueueRef.current = [];
        setPendingStreamArrivals([]);
        setPendingNewItemIds([]);
        arrivalsBannerStateRef.current = INITIAL_ARRIVALS_BANNER_STATE;
        setArrivalsBannerState(INITIAL_ARRIVALS_BANNER_STATE);
        isScrolledDownRef.current = false;
        setIsScrolledDown(false);
        setRevealedNewItems(res.addedItems);
        setPinnedIds(defaultFeedOperationManager.getPinnedItemIds());
        await recomputeFeed();
        scrollToFeedTop(true);
        if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          try {
            window.scrollTo({ top: 0, behavior: 'smooth' });
          } catch {
            window.scrollTo(0, 0);
          }
        }
        if (!silent) {
          const isYoutubeChannel = selectedFilter.toLowerCase() === 'c/youtube';
          showTransientToast(
            isYoutubeChannel
              ? `${addedCount} neue YouTube-Videos für c/youtube geladen`
              : `${addedCount} neue Fundstücke für ${selectedFilter} kuratiert (${res.mode === 'ai' ? 'KI-Synthese' : 'Primärquellen'})`,
            3500
          );
        }
      } else if (!silent) {
        showTransientToast('Kanal ist bereits auf dem neuesten Stand', 3000);
      }
      return addedCount;
    } catch {
      return 0;
    } finally {
      setIsFlourishingChannel(false);
      setFlourishStageText('');
    }
  }, [selectedFilter, isFlourishingChannel, subchannels, profile.subscribedYouTubeChannels, recomputeFeed, showTransientToast, scrollToFeedTop]);

  const onRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    thresholdReachedAtRef.current = null;
    setRefreshing(true);
    const refreshingPullState = evaluatePullToRefreshGesture({
      pullDeltaY: 0,
      isRefreshing: true,
      threshold: PULL_REFRESH_THRESHOLD,
      maxPull: PULL_REFRESH_MAX,
      deadzone: PULL_REFRESH_DEADZONE,
      holdMs: PULL_REFRESH_HOLD_MS
    });
    pullStateRef.current = refreshingPullState;
    setPullState(refreshingPullState);

    try {
      // 1. Flush currently visible top cards into seen impressions & Chronik so fresh unseen items rise to Slot #1
      if (
        activeFeedOption !== 'live_news' &&
        activeFeedOption !== 'classics' &&
        activeFeedOption !== 'history'
      ) {
        const visible = cardLayoutsRef.current;
        const visibleTopIds = currentFeedItemsRef.current
          .filter((item, index) => visible ? visible.has(item.id) : index === 0)
          .map(item => item.id);
        if (visibleTopIds.length > 0) {
          for (const id of visibleTopIds) {
            recordedViewportIdsRef.current.add(id);
            refreshRotatedIdsRef.current.add(id);
          }
          void recordCardAppearances(visibleTopIds);
          await seenImpressionsService.recordSeen(visibleTopIds);
          scheduleCloudSyncPush();
        }
      }

      // 2. Clear viewport lock & scroll-freeze state
      sessionStartedAt.current = Date.now();
      lockedTopItemIdsRef.current = null;
      hasCommittedInitialViewportRef.current = false;
      hasUnlockedFallbackOnceRef.current = false;
      committedSessionIdsRef.current.clear();
      sessionFrozenRenderedRef.current = [];
      newArrivalsQueueRef.current = [];
      frozenRenderedFreshRef.current = [];
      revealScrollGraceUntilRef.current = Date.now() + 1000;
      setPendingStreamArrivals([]);
      setPendingNewItemIds([]);
      arrivalsBannerStateRef.current = INITIAL_ARRIVALS_BANNER_STATE;
      setArrivalsBannerState(INITIAL_ARRIVALS_BANNER_STATE);
      setHorizonBarVisibility(true);
      lastClampedScrollYRef.current = 0;

      const isChannelRefresh =
        selectedFilter !== 'all' &&
        activeFeedOption !== 'live_news' &&
        activeFeedOption !== 'classics' &&
        activeFeedOption !== 'history';

      if (isChannelRefresh) {
        // 3a. Context-aware channel refresh: sync snapshot/reservoir + flourish active channel (no global HN dump)
        await Promise.allSettled([
          Promise.resolve(
            (feedRepository as any).hydrateFromPublicSnapshot?.(undefined, { forceRefresh: true })
          ),
          Promise.resolve(
            feedRepository.hydrateFromReservoir?.()
          )
        ]);
        const addedCount = await handleFlourishActiveChannel(false);
        await recomputeFeed();
        await loadSubchannels();

        const [updatedSeen, updatedRecords] = await Promise.all([
          seenImpressionsService.getSeenIds(),
          seenImpressionsService.getSeenRecordMap()
        ]);
        setSeenIds(updatedSeen);
        setSeenRecordMap(updatedRecords);
        scrollToFeedTop(true);
        if (addedCount === 0) {
          showTransientToast('✓ Kanal mit frischen Inhalten aktualisiert', 3000);
        }
      } else {
        // 3b. Global feed refresh: force-refresh public snapshot alongside live feeds
        await Promise.allSettled([
          Promise.resolve(
            (feedRepository as any).hydrateFromPublicSnapshot?.(undefined, { forceRefresh: true })
          ),
          refreshLiveFeed()
        ]);
        await recomputeFeed();
        await loadSubchannels();

        // 4. Refresh seen sets & mode-specific feeds
        const [updatedSeen, updatedRecords] = await Promise.all([
          seenImpressionsService.getSeenIds(),
          seenImpressionsService.getSeenRecordMap()
        ]);
        setSeenIds(updatedSeen);
        setSeenRecordMap(updatedRecords);
        if (activeFeedOption === 'live_news') {
          await loadLiveNews(true);
        } else if (activeFeedOption === 'classics') {
          setClassicsItems(ContinuousLiveNewsService.getEvergreenClassics());
        }

        scrollToFeedTop(true);
        showTransientToast('✓ Feed mit frischen Inhalten aktualisiert', 3000);
      }
    } finally {
      refreshingRef.current = false;
      thresholdReachedAtRef.current = null;
      setRefreshing(false);
      const idlePullState = evaluatePullToRefreshGesture({
        pullDeltaY: 0,
        isRefreshing: false,
        threshold: PULL_REFRESH_THRESHOLD,
        maxPull: PULL_REFRESH_MAX,
        deadzone: PULL_REFRESH_DEADZONE,
        holdMs: PULL_REFRESH_HOLD_MS
      });
      pullStateRef.current = idlePullState;
      setPullState(idlePullState);
    }
  }, [
    activeFeedOption,
    selectedFilter,
    recordCardAppearances,
    scheduleCloudSyncPush,
    setHorizonBarVisibility,
    handleFlourishActiveChannel,
    refreshLiveFeed,
    recomputeFeed,
    loadSubchannels,
    loadLiveNews,
    scrollToFeedTop,
    showTransientToast
  ]);

  const onRefreshRef = React.useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const handleGenerateEmptyPocket = async () => {
    const targetSpace = selectedFilter === 'all'
      ? (searchQuery ? `c/${searchQuery.toLowerCase().replace(/[^a-z0-9_]/g, '_')}` : 'c/serendipity')
      : selectedFilter;

    setProgressSpaceName(targetSpace);
    setStreamProgress(10);
    setStreamStatusText('Live-Forschung & Primärquellen abfragen…');
    setStreamError(null);
    setStreamFinished(false);
    setShowProgressModal(true);
    setIsGeneratingPocket(true);

    try {
      const { OnTheFlyStreamService } = await import('../../core/synthesis/onTheFlyStreamService');
      const creds = await loadAiCredentials().catch(() => undefined);
      await OnTheFlyStreamService.generateStreamForPocket({
        space: targetSpace,
        topic: activeTopic,
        searchTerm: searchQuery.trim() || undefined,
        includeAiSynthesis: Boolean(creds && hasAiConfiguration(creds)),
        includeMemes: false,
        count: 10,
        onProgress: (p, label) => {
          setStreamProgress(p);
          setStreamStatusText(label);
        }
      });
      setStreamFinished(true);
      await refreshFeed();
      await loadSubchannels();
      if (selectedFilter !== targetSpace) {
        setSelectedFilter(targetSpace);
      }
    } catch (e: any) {
      console.error('Error generating pocket stream:', e);
      setStreamError(e?.message || 'Fehler beim Generieren des Streams.');
    } finally {
      setIsGeneratingPocket(false);
    }
  };

  const handleFilterChange = useCallback((filter: string | 'all') => {
    sessionStartedAt.current = Date.now();
    lockedTopItemIdsRef.current = null;
    hasCommittedInitialViewportRef.current = false;
    hasUnlockedFallbackOnceRef.current = false;
    committedSessionIdsRef.current.clear();
    sessionFrozenRenderedRef.current = [];
    frozenRenderedFreshRef.current = [];
    newArrivalsQueueRef.current = [];
    setSelectedFilter(filter);
    scrollToFeedTop(true);
    React.startTransition(() => {
      setActiveHivemindTrackId(null);
      setVisibleInfiniteCount(16);
      setPendingStreamArrivals([]);
      if (filter !== 'all' && (activeFeedOption === 'live_news' || activeFeedOption === 'classics')) {
        setActiveFeedOption('infinite');
      }
    });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        React.startTransition(() => {
          syncSeenStateFromService();
        });
      });
    } else {
      React.startTransition(() => {
        syncSeenStateFromService();
      });
    }
  }, [activeFeedOption, setActiveFeedOption, setSelectedFilter, scrollToFeedTop, syncSeenStateFromService]);

  const handleInvestigateTopic = useCallback((topicOrSpace: TopicTag | string) => {
    const raw = String(topicOrSpace || '').trim();
    if (!raw) return;
    if (raw.toLowerCase().startsWith('c/')) {
      setSelectedFilter(canonicalSpaceHandle(raw));
      return;
    }
    const mappedSpace = TOPIC_SPACE_MAP[raw as TopicTag]?.space;
    setSelectedFilter(canonicalSpaceHandle(mappedSpace || `c/${raw}`));
  }, [setSelectedFilter]);

  // Keep latest interactions in a ref so upvoting/saving NEVER triggers full feed re-filtering or re-ranking
  const interactionsRef = React.useRef(interactions);
  interactionsRef.current = interactions;

  // Immutable item references distinguish corrections of identical length.
  // Weak keys release expired articles without waiting for the screen to unmount.
  const scoredItemCacheRef = React.useRef(new WeakMap<FeedItem, {
    profile: UserProfile;
    interaction: ReadingInteraction | undefined;
    scored: ScoredFeedItem;
  }>());

  const getCachedScoredItem = useCallback((item: FeedItem, targetProfile: UserProfile): ScoredFeedItem => {
    const cache = scoredItemCacheRef.current;
    const interaction = interactionsRef.current[item.id];
    const existing = cache.get(item);
    if (existing?.profile === targetProfile && existing.interaction === interaction) return existing.scored;
    const scored = scoreFeedItem(item, targetProfile, interactionsRef.current);
    cache.set(item, { profile: targetProfile, interaction, scored });
    return scored;
  }, []);

  const sanitizedItemCacheRef = React.useRef(new WeakMap<FeedItem, {
    item: FeedItem;
    strictStandardOk: boolean;
    bodyContractOk: boolean;
    resolvedSpace: string | null;
  }>());

  const getCachedSanitizedEntry = useCallback((rawItem: FeedItem) => {
    const existing = sanitizedItemCacheRef.current.get(rawItem);
    if (existing) return existing;
    const cleaned = sanitizeCuratedFeedItem(rawItem);
    const entry = {
      item: cleaned,
      strictStandardOk: satisfiesDefaultCuratedStandard(cleaned),
      bodyContractOk: satisfiesCuratedBodyContract(cleaned),
      resolvedSpace: resolveItemSpaceHandle(cleaned)
    };
    sanitizedItemCacheRef.current.set(rawItem, entry);
    return entry;
  }, []);

  // Helper to filter items by search query
  const filterByQuery = useCallback((items: ScoredFeedItem[]) => {
    if (!searchQuery.trim()) return items;
    const q = searchQuery.toLowerCase().trim();
    return items.filter(item =>
      item.title.toLowerCase().includes(q) ||
      (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
      (item.feedText && item.feedText.toLowerCase().includes(q)) ||
      (item.sourceReferences[0]?.publisher && item.sourceReferences[0].publisher.toLowerCase().includes(q)) ||
      (item.space && item.space.toLowerCase().includes(q)) ||
      item.topics.some(t => t.toLowerCase().includes(q))
    );
  }, [searchQuery]);

  const dismissedSet = useMemo(() => new Set(dismissedItemIds), [dismissedItemIds]);

  const latestProfileRef = React.useRef<UserProfile>(profile);
  latestProfileRef.current = profile;

  // Decouple Feed Ranking Memoization from visual preferences (theme, palette, fontSize, externalBrowser)
  const rankingProfile = useMemo<UserProfile>(() => {
    const base = latestProfileRef.current;
    return {
      ...base,
      explicitInterests: profile.explicitInterests,
      derivedWeights: profile.derivedWeights,
      explicitGoals: profile.explicitGoals,
      editorialTargets: profile.editorialTargets,
      feedbackMemory: profile.feedbackMemory,
      feedMixRatio: profile.feedMixRatio,
      behavioralSignals: profile.behavioralSignals,
      readingPreferences: {
        ...base.readingPreferences,
        preferredDuration: profile.readingPreferences.preferredDuration,
        languageMix: profile.readingPreferences.languageMix
      },
      editionPreferences: base.editionPreferences
        ? {
            ...base.editionPreferences,
            weatherCity: profile.editionPreferences?.weatherCity ?? base.editionPreferences.weatherCity
          }
        : base.editionPreferences,
      language: profile.language,
      region: profile.region,
      mutedSources: profile.mutedSources
    };
  }, [
    profile.explicitInterests,
    profile.derivedWeights,
    profile.explicitGoals,
    profile.feedbackMemory,
    profile.feedMixRatio,
    profile.behavioralSignals,
    profile.readingPreferences.preferredDuration,
    profile.readingPreferences.languageMix,
    profile.editionPreferences?.weatherCity,
    profile.editorialTargets,
    profile.language,
    profile.region,
    profile.mutedSources
  ]);

  const latestScoredLiveItems = useMemo(() => {
    let items = liveNewsItems.filter(item => !dismissedSet.has(item.id));
    if (newsSearchQuery.trim()) {
      const q = newsSearchQuery.toLowerCase().trim();
      items = items.filter(item =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
        (item.feedText && item.feedText.toLowerCase().includes(q)) ||
        (item.sourceReferences[0]?.publisher && item.sourceReferences[0].publisher.toLowerCase().includes(q))
      );
    }
    if (liveNewsWindowMode === 'chronological') {
      // In chronological mode, strictly preserve publication timestamp order without user interest re-sorting
      return items.map(item => {
        const scored = getCachedScoredItem(item, rankingProfile);
        return {
          ...scored,
          score: 1.0
        };
      });
    }
    return items.map(item => getCachedScoredItem(item, rankingProfile));
  }, [liveNewsItems, dismissedSet, newsSearchQuery, liveNewsWindowMode, rankingProfile, getCachedScoredItem]);
  const scoredLiveItems = useReadingStableFeed(latestScoredLiveItems, isScrolledDown, `${presentationScope}:${liveNewsCategory}:${liveNewsWindowMode}:${newsSearchQuery}`);

  const scoredClassicsItems = useMemo(() => {
    if (activeFeedOption !== 'classics') return [];
    const scored = classicsItems
      .filter(item => !dismissedSet.has(item.id))
      .filter(matchesSelectedSpace)
      .map(item => getCachedScoredItem(item, rankingProfile));
    return filterByQuery(scored);
  }, [activeFeedOption, classicsItems, dismissedSet, matchesSelectedSpace, rankingProfile, filterByQuery, getCachedScoredItem]);

  // OpenWeb harvested candidates scored once on ingest/load (decoupled from filter/sort switches and interactions)
  const scoredOpenWebItems = useMemo(() => {
    return openWebItems
      .filter(item => !dismissedSet.has(item.id))
      .map(item => getCachedScoredItem(item, rankingProfile));
  }, [openWebItems, dismissedSet, rankingProfile, getCachedScoredItem]);

  // Pre-sanitized, pre-scored, and space-indexed master pool (runs ONLY when raw pools change, NEVER on space/sort switch or upvote)
  const preSanitizedMasterPool = useMemo(() => {
    const rawCombined = [
      ...dailyEdition,
      ...scoredOpenWebItems,
      ...discoveryItems,
      ...scoredLiveItems
    ];
    const seen = new Set<string>();
    const seenCanon = new Set<string>();
    const seenTitle = new Set<string>();
    const allEntries: {
      scoredItem: ScoredFeedItem;
      strictStandardOk: boolean;
      bodyContractOk: boolean;
      resolvedSpace: string | null;
    }[] = [];
    const bySpaceHandle = new Map<string, typeof allEntries>();

    for (const raw of rawCombined) {
      if (!geminiScoutEnabled && raw.scoutMeta) continue;
      if (dismissedSet.has(raw.id)) continue;
      if (seen.has(raw.id)) continue;
      const canon = raw.canonicalUrl?.toLowerCase().trim().replace(/\/+$/, '');
      if (canon && seenCanon.has(canon)) continue;
      const normTitle = (raw.title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (normTitle.length >= 12 && seenTitle.has(normTitle)) continue;
      seen.add(raw.id);
      if (canon) seenCanon.add(canon);
      if (normTitle.length >= 12) seenTitle.add(normTitle);

      const cached = getCachedSanitizedEntry(raw);
      const scoredItem = getCachedScoredItem(cached.item, rankingProfile);
      const entry = {
        scoredItem,
        strictStandardOk: cached.strictStandardOk,
        bodyContractOk: cached.bodyContractOk,
        resolvedSpace: cached.resolvedSpace
      };
      allEntries.push(entry);
      if (cached.resolvedSpace) {
        const list = bySpaceHandle.get(cached.resolvedSpace);
        if (list) {
          list.push(entry);
        } else {
          bySpaceHandle.set(cached.resolvedSpace, [entry]);
        }
      }
      if (geminiScoutEnabled && raw.scoutMeta) {
        const scoutList = bySpaceHandle.get('c/scout');
        if (scoutList) {
          scoutList.push(entry);
        } else {
          bySpaceHandle.set('c/scout', [entry]);
        }
      }
    }

    return { allEntries, bySpaceHandle };
  }, [dailyEdition, scoredOpenWebItems, discoveryItems, scoredLiveItems, dismissedSet, rankingProfile, getCachedSanitizedEntry, getCachedScoredItem, geminiScoutEnabled]);

  // Combined endless stream with O(1) Space Lookup, Always-On "Frisch kuratiert" Quality Gate & Sliding-Window Bloom-Ranking
  const latestInfiniteInterleavedBase = useMemo(() => {
    if (lastCommittedScopeRef.current !== presentationScope) {
      lastCommittedScopeRef.current = presentationScope;
      committedSessionIdsRef.current.clear();
      hasUnlockedFallbackOnceRef.current = false;
      sessionFrozenRenderedRef.current = [];
      frozenRenderedFreshRef.current = [];
    }

    // Fast O(1) space slice when a specific c/... handle is selected
    const targetSpaceHandle = selectedFilter !== 'all' ? selectedSpaceContext?.targetHandle : null;
    const candidateEntries = targetSpaceHandle
      ? (preSanitizedMasterPool.bySpaceHandle.get(targetSpaceHandle) ?? [])
      : preSanitizedMasterPool.allEntries;

    const strictMatches: ScoredFeedItem[] = [];
    const fallbackMatches: ScoredFeedItem[] = [];

    for (const entry of candidateEntries) {
      if (!matchesSelectedSpace(entry.scoredItem)) continue;
      if (isDeprecatedShowcaseStarterItem(entry.scoredItem)) continue;
      if (sortMode === 'today' && isHivemindLearningCard(entry.scoredItem)) continue;
      if (entry.strictStandardOk) {
        strictMatches.push(entry.scoredItem);
      }
      if (entry.bodyContractOk) {
        fallbackMatches.push(entry.scoredItem);
      }
    }

    const baseCuratedPool =
      strictMatches.length >= 3 || selectedFilter === 'all' ? strictMatches : fallbackMatches;
    const curatedPool = filterByQuery(baseCuratedPool);

    // Strict 100% Unseen Guarantee (Pillar 3 & 4):
    // Any article already seen in a prior session/view (> 60s before current active scroll window)
    // is strictly excluded from the main stream (accessible anytime in Chronik & Bibliothek) — zero silent recycling!
    const cutoffMs = sessionStartedAt.current - 60_000;

    const unseenCandidates: ScoredFeedItem[] = [];

    for (const item of curatedPool) {
      if (dismissedSet.has(item.id) || refreshRotatedIdsRef.current.has(item.id)) {
        continue;
      }
      const isCommittedSessionItem = committedSessionIdsRef.current.has(item.id);
      if (!isCommittedSessionItem) {
        const rec = seenRecordMap.get(item.id);
        const isAlreadySeen = seenIds.has(item.id);

        if (rec || isAlreadySeen) {
          const firstSeen = rec ? new Date(rec.firstSeenAt).getTime() : 0;
          if (!rec || isNaN(firstSeen) || firstSeen < cutoffMs) {
            continue;
          }
        }
      }
      unseenCandidates.push(item);
    }

    const combinedSorted = sortFeedForDisplay(unseenCandidates, sortMode, {
      pinnedIds,
      interleave: true,
      seenItemIds: seenIds,
      seenRecords: seenRecordMap
    });

    // Mode 2 — Beiläufig im Haupt-Stream (Ambient Drip Interleaving):
    // When viewing "Alle Spaces" in "Für dich" mode, weave the next 1-2 unread cards from active learning tracks
    // with mixIntoMainFeed === true into the stream every ~5th card.
    if (
      selectedFilter === 'all' &&
      !searchQuery.trim() &&
      !activeHivemindTrackId &&
      (sortMode === 'for_you' || sortMode === 'hot') &&
      hivemindTracks.length > 0
    ) {
      return hivemindLearningService.interleaveAmbientDripCards(
        combinedSorted,
        hivemindTracks,
        it => getCachedScoredItem(it, rankingProfile),
        5
      );
    }

    return combinedSorted;
  }, [preSanitizedMasterPool, selectedSpaceContext, matchesSelectedSpace, filterByQuery, rankingProfile, getCachedScoredItem, selectedFilter, searchQuery, activeHivemindTrackId, sortMode, pinnedIds, seenIds, seenRecordMap, hivemindTracks, presentationScope, dismissedSet]);
  const infiniteInterleavedBase = useReadingStableFeed(latestInfiniteInterleavedBase, isScrolledDown, presentationScope);

  // Viewport Top-Lock (Zero-Flicker Boot): Lock the visible top 12 cards immediately on frame 1
  // (EVEN when scrollOffsetYRef.current === 0). Incoming background items are kept in
  // pendingStreamArrivals via useEffect instead of replacing or jumping the screen!
  const lockedInfiniteResult = useMemo(() => {
    if (previousScopeRef.current !== presentationScope) {
      previousScopeRef.current = presentationScope;
      hasUnlockedFallbackOnceRef.current = false;
      sessionFrozenRenderedRef.current = [];
      if (infiniteInterleavedBase.length > 0) {
        lockedTopItemIdsRef.current = infiniteInterleavedBase.slice(0, 12).map(i => i.id);
        hasCommittedInitialViewportRef.current = true;
      } else {
        lockedTopItemIdsRef.current = null;
        hasCommittedInitialViewportRef.current = false;
      }
      return {
        items: infiniteInterleavedBase,
        resetArrivals: true,
        validIncoming: [] as ScoredFeedItem[]
      };
    }

    if (
      !hasCommittedInitialViewportRef.current ||
      !lockedTopItemIdsRef.current ||
      lockedTopItemIdsRef.current.length === 0
    ) {
      if (infiniteInterleavedBase.length > 0) {
        lockedTopItemIdsRef.current = infiniteInterleavedBase.slice(0, 12).map(i => i.id);
        hasCommittedInitialViewportRef.current = true;
      }
      return {
        items: infiniteInterleavedBase,
        resetArrivals: false,
        validIncoming: [] as ScoredFeedItem[]
      };
    }

    const lockedIds = lockedTopItemIdsRef.current;
    const lockedSet = new Set(lockedIds);
    const itemMap = new Map(infiniteInterleavedBase.map(i => [i.id, i]));

    const lockedSurvivingCount = lockedIds.filter(id => itemMap.has(id)).length;
    const rawShouldUnlockFallback = shouldUnlockFallbackTopLock(
      lockedIds,
      infiniteInterleavedBase
    );
    const shouldUnlockVaultFallback =
      rawShouldUnlockFallback &&
      scrollOffsetYRef.current <= 2 &&
      !hasUnlockedFallbackOnceRef.current;
    if (
      infiniteInterleavedBase.length > 0 &&
      (shouldUnlockVaultFallback ||
        lockedSurvivingCount < Math.min(6, lockedIds.length))
    ) {
      if (shouldUnlockVaultFallback) {
        hasUnlockedFallbackOnceRef.current = true;
        sessionFrozenRenderedRef.current = [];
        frozenRenderedFreshRef.current = [];
        committedSessionIdsRef.current.clear();
      }
      lockedTopItemIdsRef.current = infiniteInterleavedBase.slice(0, 12).map(i => i.id);
      return {
        items: infiniteInterleavedBase,
        resetArrivals: false,
        validIncoming: [] as ScoredFeedItem[]
      };
    }

    // Identify new items arriving in the top 12 of infiniteInterleavedBase after initial boot has settled
    const incomingTop12New = infiniteInterleavedBase.slice(0, 12).filter(i => !lockedSet.has(i.id));
    let validIncoming: ScoredFeedItem[] = [];
    const bootSettled =
      hydratedAtRef.current !== null && Date.now() >= hydratedAtRef.current + 3500;
    if (incomingTop12New.length > 0 && bootSettled && Date.now() >= revealScrollGraceUntilRef.current) {
      const existingTitlesNormalized = new Set(
        infiniteInterleavedBase
          .filter(i => lockedSet.has(i.id))
          .map(c => c.title.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))
      );
      validIncoming = incomingTop12New.filter(item => {
        if (lockedSet.has(item.id)) return false;
        const normTitle = item.title.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        if (existingTitlesNormalized.has(normTitle)) return false;
        if (seenIds.has(item.id)) return false;
        if (surfacedArrivalIdsRef.current.has(item.id)) return false;
        return true;
      });
    }

    const lockedCards: ScoredFeedItem[] = [];
    for (const id of lockedIds) {
      const item = itemMap.get(id);
      if (item) lockedCards.push(item);
    }
    const remainingCards = infiniteInterleavedBase.filter(i => !lockedSet.has(i.id));
    return {
      items: [...lockedCards, ...remainingCards],
      resetArrivals: false,
      validIncoming
    };
  }, [infiniteInterleavedBase, presentationScope, seenIds]);

  const lockedInfiniteBase = lockedInfiniteResult.items;

  React.useEffect(() => {
    if (lockedInfiniteResult.resetArrivals) {
      newArrivalsQueueRef.current = [];
      frozenRenderedFreshRef.current = [];
      setPendingStreamArrivals([]);
      setPendingNewItemIds([]);
    }
    const validIncoming = lockedInfiniteResult.validIncoming;
    if (validIncoming.length > 0) {
      for (const it of validIncoming) {
        surfacedArrivalIdsRef.current.add(it.id);
      }
      void appStorage.setItem(
        '@atem:surfaced_arrival_ids:v1',
        JSON.stringify(Array.from(surfacedArrivalIdsRef.current).slice(-200))
      );

      setPendingStreamArrivals(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const added = validIncoming.filter(n => !existingIds.has(n.id));
        return added.length > 0 ? [...prev, ...added] : prev;
      });
    }
  }, [lockedInfiniteResult]);

  // Evergreen & Archive fallback items when fresh items are exhausted (strictly unseen only — never recycles seen classics)
  const evergreenFallbackItems = useMemo(() => {
    if (sortMode === 'today') return []; // Never append old evergreen items under ⚡ Heute!
    const freshIds = new Set(lockedInfiniteBase.map(i => i.id));
    const rawClassics = ContinuousLiveNewsService.getEvergreenClassics();
    const scored = rawClassics
      .filter(item => !freshIds.has(item.id) && !dismissedSet.has(item.id) && !seenIds.has(item.id))
      .map(item => getCachedSanitizedEntry(item))
      .filter(entry => entry.strictStandardOk && matchesSelectedSpace(entry.item))
      .map(entry => getCachedScoredItem(entry.item, rankingProfile));
    return filterByQuery(scored);
  }, [sortMode, lockedInfiniteBase, dismissedSet, seenIds, rankingProfile, getCachedSanitizedEntry, getCachedScoredItem, matchesSelectedSpace, filterByQuery]);

  const scoredRevealedItems = useMemo(() => {
    if (revealedNewItems.length === 0) return [];
    const nowMs = Date.now();
    const scored = revealedNewItems
      .filter(item => {
        if (dismissedSet.has(item.id) || isDeprecatedShowcaseStarterItem(item)) return false;
        if (sortMode === 'today') {
          if (isHivemindLearningCard(item) || item.isEvergreenGem || item.sourceTrustLevel === 'peer_reviewed') return false;
          if (item.publicationDateReliable === false) return false;
          const pubMs = new Date(item.publishedAt).getTime();
          if (isNaN(pubMs) || nowMs - pubMs > 36 * 3600 * 1000) return false;
        }
        return true;
      })
      .map(item => getCachedSanitizedEntry(item))
      .filter(entry => entry.strictStandardOk && matchesSelectedSpace(entry.item))
      .map(entry => getCachedScoredItem(entry.item, rankingProfile));
    return filterByQuery(scored);
  }, [revealedNewItems, dismissedSet, sortMode, getCachedSanitizedEntry, getCachedScoredItem, matchesSelectedSpace, filterByQuery, rankingProfile]);

  const renderedInfiniteFreshItems = useMemo(() => {
    if (lastScopeForFreezeRef.current !== presentationScope) {
      sessionFrozenRenderedRef.current = [];
      frozenRenderedFreshRef.current = [];
      newArrivalsQueueRef.current = [];
      committedSessionIdsRef.current.clear();
      hasUnlockedFallbackOnceRef.current = false;
      lastScopeForFreezeRef.current = presentationScope;
    }

    const freshBatch = lockedInfiniteBase.slice(0, Math.min(visibleInfiniteCount, lockedInfiniteBase.length));
    const frozen = applyImmutableSessionLock(
      sessionFrozenRenderedRef.current,
      freshBatch,
      pendingStreamArrivals,
      {
        preserveRenderedContent: true,
        dismissedIds: dismissedSet
      }
    );
    newArrivalsQueueRef.current = frozen.queuedArrivals;
    sessionFrozenRenderedRef.current = frozen.items;
    frozenRenderedFreshRef.current = frozen.items;
    for (const dismissedId of dismissedSet) {
      committedSessionIdsRef.current.delete(dismissedId);
    }
    for (const item of frozen.items) {
      committedSessionIdsRef.current.add(item.id);
    }
    return frozen.items;
  }, [lockedInfiniteBase, visibleInfiniteCount, pendingStreamArrivals, presentationScope, dismissedSet]);

  React.useEffect(() => {
    registerRenderedFeedIds?.(Array.from(committedSessionIdsRef.current));
  }, [renderedInfiniteFreshItems, registerRenderedFeedIds]);

  React.useEffect(() => {
    if (newArrivalsQueueRef.current.length > pendingStreamArrivals.length) {
      setPendingStreamArrivals(newArrivalsQueueRef.current);
    }
  }, [renderedInfiniteFreshItems, pendingStreamArrivals.length]);

  const renderedInfiniteEvergreenItems = useMemo(() => {
    if (visibleInfiniteCount <= lockedInfiniteBase.length) return [];
    const needed = visibleInfiniteCount - lockedInfiniteBase.length;
    return evergreenFallbackItems.slice(0, needed);
  }, [lockedInfiniteBase.length, evergreenFallbackItems, visibleInfiniteCount]);

  const renderedInfiniteItems = useMemo(() => {
    const base = [...renderedInfiniteFreshItems, ...renderedInfiniteEvergreenItems];
    return prependRevealedItems(base, scoredRevealedItems);
  }, [renderedInfiniteFreshItems, renderedInfiniteEvergreenItems, scoredRevealedItems]);
  const currentFeedItems = useMemo((): ScoredFeedItem[] => {
    if (activeFeedOption === 'live_news') return scoredLiveItems;
    if (activeFeedOption === 'classics') return scoredClassicsItems;
    if (activeFeedOption === 'history') {
      return historyItems.map(h => getCachedScoredItem(h.item, rankingProfile));
    }
    if (activeHivemindTrack) return activeHivemindTrack.items.map(item => getCachedScoredItem(item, rankingProfile));
    if (curatedSelection && curatedSelection.items.length > 0) {
      return curatedSelection.items
        .filter(item => !dismissedSet.has(item.id))
        .map(item => getCachedScoredItem(item, rankingProfile));
    }
    return renderedInfiniteItems;
  }, [activeHivemindTrack, curatedSelection, dismissedSet, activeFeedOption, renderedInfiniteItems, scoredLiveItems, scoredClassicsItems, historyItems, rankingProfile, getCachedScoredItem]);
  currentFeedItemsRef.current = currentFeedItems;

  // Lightweight, ref-throttled lookahead image preloader (zero React setState on scroll)
  const lastImagePreloadAtRef = React.useRef<number>(0);
  const preloadUpcomingImagesAtScroll = useCallback((scrollY: number) => {
    if (Platform.OS !== 'web') return;
    const sourceItems = currentFeedItemsRef.current;
    if (sourceItems.length === 0) return;
    const startIdx = Math.max(0, Math.floor(scrollY / 420));
    const slice = sourceItems.slice(startIdx, startIdx + 7);
    const urls: string[] = [];
    for (const item of slice) {
      const resolvedUrl = resolveFeedCardPreloadImageUrl(item);
      if (resolvedUrl) {
        urls.push(resolvedUrl);
      }
    }
    if (urls.length > 0) {
      preloadUpcomingFeedImages(urls, 6);
    }
  }, []);

  React.useEffect(() => {
    if (Platform.OS !== 'web' || currentFeedItems.length === 0) return;
    lastImagePreloadAtRef.current = Date.now();
    preloadUpcomingImagesAtScroll(scrollYRef.current);
  }, [currentFeedItems, preloadUpcomingImagesAtScroll]);

  // 1-Tap "🚫 Weniger davon" state & Undo handler
  const [lastDismissedItem, setLastDismissedItem] = useState<{ id: string; title: string } | null>(null);
  const dismissToastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleDismissCard = useCallback(async (item: FeedItem) => {
    if (dismissToastTimerRef.current) {
      clearTimeout(dismissToastTimerRef.current);
    }
    await dismissItem(item.id);
    setLastDismissedItem({ id: item.id, title: item.title });
    dismissToastTimerRef.current = setTimeout(() => {
      setLastDismissedItem(null);
    }, 5500);
  }, [dismissItem]);

  const handleUndoDismissCard = useCallback(async () => {
    if (!lastDismissedItem) return;
    if (dismissToastTimerRef.current) {
      clearTimeout(dismissToastTimerRef.current);
    }
    const idToRestore = lastDismissedItem.id;
    setLastDismissedItem(null);
    await undoDismissItem(idToRestore);
  }, [lastDismissedItem, undoDismissItem]);

  // Automatic subchannel flourishing during reading disabled (Task 2: manual on-demand flourish only)
  // to prevent unprompted background network requests and UI reordering.

  // Manual Research Pipeline Runner ("🔄 Recherche jetzt starten" - Work Package 5)
  const [isRunningManualPipeline, setIsRunningManualPipeline] = useState<boolean>(false);
  const [manualPipelineStageLabel, setManualPipelineStageLabel] = useState<string>('');

  const handleRunManualResearchPipeline = useCallback(async () => {
    if (isRunningManualPipeline || isFlourishingChannel) return;
    if (selectedFilter !== 'all') {
      await handleFlourishActiveChannel(false);
      return;
    }
    setIsRunningManualPipeline(true);
    setManualPipelineStageLabel('Multi-Lane Internet-Recherche…');
    const startedAt = Date.now();
    const initialOp = defaultFeedOperationManager.startOperation('manual_refresh');
    const operationId = initialOp.operationId;
    try {
      const repoAll = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
      const existingIds = new Set(repoAll.map(i => i.id));
      const existingTitles = new Set(
        repoAll
          .map(i => (i.title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))
          .filter(t => t.length >= 6)
      );
      const seenIds = await seenImpressionsService.getSeenIds();
      const creds = await loadAiCredentials().catch(() => undefined);

      const topicHint = activeTopic || undefined;

      const { OpenWebHarvester } = await import('../../core/ingestion/openWebHarvester');
      const discoveryResult = await OpenWebHarvester.harvestMultiLaneInternetDiscovery({
        existingIds,
        existingTitles,
        seenIds,
        targetNewCount: 18,
        topicHint,
        credentials: creds,
        onStageChange: (_stage: string) => setManualPipelineStageLabel(_stage)
      });

      const elapsedMs = Math.max(discoveryResult.durationMs || 0, Date.now() - startedAt, 100);
      const telemetry = {
        candidateCount: discoveryResult.fetchedCount,
        approvedCount: discoveryResult.approvedCount,
        rejectedCount: discoveryResult.rejectedCount,
        duplicateCount: discoveryResult.duplicateCount,
        usedAI: discoveryResult.usedAI,
        usedFallback: discoveryResult.usedFallback,
        cacheHits: discoveryResult.cacheHits,
        errorClass: discoveryResult.errorClass,
        errorMessage: discoveryResult.errorMessage,
        modelUsed: discoveryResult.modelUsed,
        durationMs: elapsedMs
      };

      if (feedRepository.executeContentOperation) {
        const opResult = await feedRepository.executeContentOperation('manual_refresh', discoveryResult.items, {
          pinInserted: true,
          pinUpdated: false,
          operationId,
          telemetry
        });
        setLastOperationResult(opResult);
      } else if (discoveryResult.items.length > 0) {
        feedRepository.addItems?.(discoveryResult.items, {
          operationType: 'manual_refresh',
          pinInserted: true,
          telemetry
        });
      }

      if (sortMode === 'today') {
        const refreshedToday = await ContinuousLiveNewsService.refreshLiveFeeds(true).catch(() => [] as FeedItem[]);
        const repoAll = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
        const repoIdSet = new Set(repoAll.map(i => i.id));
        const missingLiveToday = refreshedToday.filter(it => !repoIdSet.has(it.id));
        if (missingLiveToday.length > 0 && feedRepository.addItems) {
          feedRepository.addItems(missingLiveToday, { operationType: 'background_sync', pinInserted: false });
        }
      }

      if (discoveryResult.items.length > 0 || sortMode === 'today') {
        revealScrollGraceUntilRef.current = Date.now() + 1400;
        lockedTopItemIdsRef.current = null;
        hasCommittedInitialViewportRef.current = false;
        hasUnlockedFallbackOnceRef.current = false;
        committedSessionIdsRef.current.clear();
        sessionFrozenRenderedRef.current = [];
        frozenRenderedFreshRef.current = [];
        newArrivalsQueueRef.current = [];
        setPendingStreamArrivals([]);
        setPendingNewItemIds([]);
        arrivalsBannerStateRef.current = INITIAL_ARRIVALS_BANNER_STATE;
        setArrivalsBannerState(INITIAL_ARRIVALS_BANNER_STATE);
        if (discoveryResult.items.length > 0) {
          const nowRevealMs = Date.now();
          const immediateReveal = sortMode === 'today'
            ? discoveryResult.items.filter(it =>
                !isHivemindLearningCard(it) &&
                !it.isEvergreenGem &&
                it.sourceTrustLevel !== 'peer_reviewed' &&
                it.publicationDateReliable !== false &&
                nowRevealMs - new Date(it.publishedAt).getTime() <= 36 * 3600 * 1000
              )
            : discoveryResult.items;
          setRevealedNewItems(immediateReveal);
          for (const it of discoveryResult.items) {
            surfacedArrivalIdsRef.current.add(it.id);
          }
        }
        setPinnedIds(defaultFeedOperationManager.getPinnedItemIds());
        await recomputeFeed();
        scrollToFeedTop(true);
        if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          try {
            window.scrollTo({ top: 0, behavior: 'smooth' });
          } catch {
            window.scrollTo(0, 0);
          }
        }
      }

      const modeText = discoveryResult.usedAI
        ? `KI (${discoveryResult.modelUsed || 'Gemini'})`
        : discoveryResult.usedFallback
          ? 'Lokal (Fallback)'
          : 'Lokal';
      setSimToast(`${discoveryResult.insertedCount} neu · ${discoveryResult.rejectedCount} aussortiert · ${modeText}`);
      setTimeout(() => setSimToast(null), 4500);
    } catch (e: any) {
      console.warn('Manual research pipeline failed:', e);
      defaultFeedOperationManager.failOperation(e?.message || 'Fehler beim Quellenabruf.');
      setSimToast('Recherche abgeschlossen.');
      setTimeout(() => setSimToast(null), 3000);
    } finally {
      setIsRunningManualPipeline(false);
      setManualPipelineStageLabel('');
    }
  }, [isRunningManualPipeline, isFlourishingChannel, handleFlourishActiveChannel, recomputeFeed, activeTopic, selectedFilter, sortMode, scrollToFeedTop]);

  // Viewport-Accurate Chronik Tracking: only records cards that have genuinely entered the visible viewport
  const cardLayoutsRef = React.useRef<Set<string> | null>(null);
  const viewportHeightRef = React.useRef<number>(820);

  const [curationStage, setCurationStage] = useState<string>('');
  const [showReportModal, setShowReportModal] = useState<boolean>(false);
  const isReplenishingRef = React.useRef<boolean>(false);
  const reservoirHydratedInFeedRef = React.useRef<boolean>(false);
  const lastAutoReplenishAtRef = React.useRef<number>(0);
  const [isReplenishingStream, setIsReplenishingStream] = useState<boolean>(false);

  const curateNextStreamBatch = useCallback(async (reason: 'scroll' | 'today' = 'scroll') => {
    if (isReplenishingRef.current) return;
    const nowMs = Date.now();
    if (reason === 'scroll' && nowMs - lastAutoReplenishAtRef.current < 4500) return;
    isReplenishingRef.current = true;
    lastAutoReplenishAtRef.current = nowMs;
    try {
      let addedMatchingCount = 0;
      let reservoirInsertedCount = 0;

      // Stage 1: Hydrate rolling 900-item Deep Endless Reservoir if not yet loaded
      if (!reservoirHydratedInFeedRef.current && feedRepository.hydrateFromReservoir) {
        reservoirHydratedInFeedRef.current = true;
        const resHyd = await feedRepository.hydrateFromReservoir().catch(() => null);
        if (resHyd?.success && resHyd.insertedCount > 0) {
          reservoirInsertedCount = resHyd.insertedCount;
          addedMatchingCount += resHyd.insertedCount;
        }
      }

      const repoAfterStage1 = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
      const seenIdsNow = await seenImpressionsService.getSeenIds().catch(() => seenImpressionsService.getSeenIdsSync());

      // Critical scroll-hitch guard: never trigger live network fetches, enrichment, or harvesting
      // while 15+ unseen local items remain ready for the active space.
      if (reason === 'scroll') {
        let localUnseenCount = 0;
        for (const item of repoAfterStage1) {
          if (dismissedSet.has(item.id)) continue;
          if (seenIdsNow.has(item.id)) continue;
          if (refreshRotatedIdsRef.current.has(item.id)) continue;
          if (isDeprecatedShowcaseStarterItem(item)) continue;
          if (sortMode === 'today' && isHivemindLearningCard(item)) continue;
          if (!matchesSelectedSpace(item)) continue;
          localUnseenCount += 1;
          if (localUnseenCount >= 15) break;
        }

        if (localUnseenCount >= 15) {
          if (reservoirInsertedCount > 0) {
            await recomputeFeed();
          }
          return;
        }
      }

      setIsReplenishingStream(true);

      // Stage 2: Force-refresh live news & rotating CORS-safe RSS streams
      const freshLive = await ContinuousLiveNewsService.getLiveStream({
        limit: 36,
        forceRefresh: true
      }).catch(() => [] as FeedItem[]);
      if (freshLive.length > 0) {
        setLiveNewsItems(freshLive);
      }
      const repoSnapshot = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
      const existingIds = new Set(repoSnapshot.map(i => i.id));
      const unseenIds = seenIdsNow;

      const unseenLiveCandidates = freshLive
        .filter(i => !existingIds.has(i.id) && !unseenIds.has(i.id))
        .map(sanitizeCuratedFeedItem)
        .filter(satisfiesDefaultCuratedStandard);

      if (unseenLiveCandidates.length > 0) {
        const curated = await defaultBatchEditionEnricher.gatekeepAndEnrichBatch(unseenLiveCandidates.slice(0, 12));
        const validCurated = [
          ...curated.map(sanitizeCuratedFeedItem).filter(satisfiesDefaultCuratedStandard),
          ...unseenLiveCandidates.slice(12)
        ];
        if (validCurated.length > 0) {
          feedRepository.addItems?.(validCurated, { operationType: 'background_sync', pinInserted: false });
          addedMatchingCount += validCurated.filter(matchesSelectedSpace).length;
        }
      }

      // Stage 3: Multi-Lane Open-Web Harvester with rotating page cursor when pool needs deeper discoveries
      if (addedMatchingCount < 10 && sortMode !== 'today') {
        const updatedRepo = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
        const allIds = new Set(updatedRepo.map(i => i.id));
        const allTitles = new Set(
          updatedRepo
            .map(i => (i.title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))
            .filter(t => t.length >= 6)
        );
        const creds = await loadAiCredentials().catch(() => undefined);
        const topicHint =
          activeTopic ||
          (selectedFilter !== 'all'
            ? selectedFilter.replace(/^c\//i, '').replace(/[_-]+/g, ' ').trim()
            : undefined);

        const { OpenWebHarvester } = await import('../../core/ingestion/openWebHarvester');
        const multiLane = await OpenWebHarvester.harvestMultiLaneInternetDiscovery({
          existingIds: allIds,
          existingTitles: allTitles,
          seenIds: unseenIds,
          targetNewCount: 18,
          topicHint,
          credentials: creds
        }).catch(() => null);

        if (multiLane && multiLane.items.length > 0) {
          const tailReady = multiLane.items.map(it => {
            const { pinnedManualRunAt, ...rest } = it;
            return rest;
          });
          feedRepository.addItems?.(tailReady, { operationType: 'background_sync', pinInserted: false });
          addedMatchingCount += tailReady.length;
        }
      } else if (addedMatchingCount === 0 && reason === 'today') {
        await refreshLiveFeed();
      }

      if (addedMatchingCount > 0) {
        await recomputeFeed();
      }
    } catch {
      // Non-blocking background replenishment
    } finally {
      isReplenishingRef.current = false;
      setIsReplenishingStream(false);
    }
  }, [recomputeFeed, refreshLiveFeed, matchesSelectedSpace, sortMode, activeTopic, selectedFilter, dismissedSet]);

  // Automatic harvest on today switch disabled to prevent background reorders (Task 2: manual refresh only)

  const chronikFlushTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const chronikFlushDirtyRef = React.useRef<boolean>(false);
  const lastScrollBatchAtRef = React.useRef<number>(0);
  React.useEffect(() => {
    return () => {
      if (chronikFlushTimerRef.current) {
        clearTimeout(chronikFlushTimerRef.current);
      }
    };
  }, []);

  const flushVisibleCardsToChronik = useCallback(() => {
    if (activeFeedOption === 'history' || activeTab !== 'feed' || selectedArticle ||
        (typeof document !== 'undefined' && document.hidden)) return;
    const visible = cardLayoutsRef.current;
    const hasAnyMeasuredLayout = visible !== null;
    const newlyVisibleIds: string[] = [];
    const newlyVisibleItems: ScoredFeedItem[] = [];
    if (visible?.size) {
      for (const item of currentFeedItems) {
        if (!visible.has(item.id) || recordedViewportIdsRef.current.has(item.id)) continue;
        recordedViewportIdsRef.current.add(item.id);
        newlyVisibleIds.push(item.id);
        newlyVisibleItems.push(item);
      }
    }

    // Only estimate if this renderer cannot provide actual visibility.
    if (!hasAnyMeasuredLayout && currentFeedItems.length > 0) {
      const vTop = Math.max(0, scrollYRef.current);
      const vBottom = vTop + Math.max(320, viewportHeightRef.current);
      const EST_CARD_HEIGHT = 380;
      const startIdx = Math.max(0, Math.floor(vTop / EST_CARD_HEIGHT));
      const endIdx = Math.min(currentFeedItems.length - 1, Math.floor((vBottom - 45) / EST_CARD_HEIGHT));
      for (let idx = startIdx; idx <= endIdx; idx++) {
        const item = currentFeedItems[idx];
        if (!item || recordedViewportIdsRef.current.has(item.id)) continue;
        recordedViewportIdsRef.current.add(item.id);
        newlyVisibleIds.push(item.id);
        newlyVisibleItems.push(item);
      }
    }

    if (newlyVisibleIds.length > 0) {
      void recordCardAppearances(newlyVisibleIds);
      void seenImpressionsService.recordSeen(newlyVisibleIds);
      RecursiveLearningEngine.recordPassiveImpressions(newlyVisibleItems);
      scheduleCloudSyncPush();
    }
  }, [activeTab, selectedArticle, activeFeedOption, currentFeedItems, recordCardAppearances, scheduleCloudSyncPush]);

  const flushVisibleCardsToChronikRef = React.useRef(flushVisibleCardsToChronik);
  flushVisibleCardsToChronikRef.current = flushVisibleCardsToChronik;

  const scheduleChronikFlush = useCallback(() => {
    if (chronikFlushTimerRef.current !== null) {
      chronikFlushDirtyRef.current = true;
      return;
    }
    chronikFlushDirtyRef.current = false;
    const runThrottledFlush = () => {
      chronikFlushTimerRef.current = null;
      flushVisibleCardsToChronikRef.current();
      if (chronikFlushDirtyRef.current) {
        chronikFlushDirtyRef.current = false;
        chronikFlushTimerRef.current = setTimeout(runThrottledFlush, 400);
      }
    };
    chronikFlushTimerRef.current = setTimeout(runThrottledFlush, 400);
  }, []);

  const nativeVisibility = React.useRef({ itemVisiblePercentThreshold: 10, minimumViewTime: 350 }).current;
  const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<FeedFlatListRow>[] }) => {
    const visible = new Set<string>();
    for (const { item } of viewableItems) {
      if (item.kind === 'card') visible.add(item.item.id);
    }
    cardLayoutsRef.current = visible;
    scheduleChronikFlush();
  }, [scheduleChronikFlush]);

  // A single observer avoids per-card layout handlers and synchronous measurements
  // on the scroll path. Reconnect only when the rendered list actually changes.
  const visibleListKey = useMemo(() => JSON.stringify(currentFeedItems.map(item => item.id)), [currentFeedItems]);
  React.useEffect(() => {
    if (!isHydrated || Platform.OS !== 'web' || typeof IntersectionObserver === 'undefined') return;
    const column = feedColumnRef.current as unknown as HTMLElement | null;
    const root = column?.querySelector('[data-testid="feed-flatlist"]');
    const cards = root?.querySelectorAll('[data-testid^="feed-card-"]');
    if (!root || !cards?.length) return;
    const visible = new Set<string>();
    cardLayoutsRef.current = visible;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = entry.target.getAttribute('data-testid')?.slice('feed-card-'.length);
        if (!id) continue;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.1) visible.add(id);
        else visible.delete(id);
      }
      scheduleChronikFlush();
    }, { root, threshold: 0.1 });
    cards.forEach(card => observer.observe(card));
    document.addEventListener('visibilitychange', scheduleChronikFlush);
    return () => {
      observer.disconnect();
      cardLayoutsRef.current = null;
      document.removeEventListener('visibilitychange', scheduleChronikFlush);
    };
  }, [isHydrated, visibleListKey, activeFeedOption, scheduleChronikFlush]);

  React.useEffect(() => {
    if (!isHydrated || activeFeedOption === 'history' || currentFeedItems.length === 0) return;
    const timer = setTimeout(() => {
      flushVisibleCardsToChronik();
    }, 650);
    return () => clearTimeout(timer);
  }, [isHydrated, activeFeedOption, currentFeedItems.length, flushVisibleCardsToChronik]);

  const totalInfiniteAvailable = infiniteInterleavedBase.length + evergreenFallbackItems.length;

  // Auto-replenish proactively if unseen pool in the active view drops below 12 cards
  React.useEffect(() => {
    if (!isHydrated || activeFeedOption === 'history' || activeFeedOption === 'classics' || activeFeedOption === 'live_news') {
      return;
    }
    if (searchQuery.trim() || activeHivemindTrack || curatedSelection) return;
    if (totalInfiniteAvailable > 0 && totalInfiniteAvailable < 12 && !isReplenishingRef.current) {
      void curateNextStreamBatch('scroll');
    }
  }, [isHydrated, activeFeedOption, searchQuery, activeHivemindTrack, curatedSelection, totalInfiniteAvailable, curateNextStreamBatch]);

  // One-time non-blocking reservoir hydration when entering a channel with < 12 matching items (e.g. c/youtube)
  React.useEffect(() => {
    if (!isHydrated || selectedFilter === 'all' || reservoirHydratedInFeedRef.current) {
      return;
    }
    const repoItems = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
    const matchingCount = repoItems.filter(matchesSelectedSpace).length;
    if (matchingCount < 12 && feedRepository.hydrateFromReservoir) {
      reservoirHydratedInFeedRef.current = true;
      void feedRepository
        .hydrateFromReservoir()
        .then(res => {
          if (res?.success && res.insertedCount > 0) {
            void recomputeFeed();
          }
        })
        .catch(() => {
          // Non-blocking channel reservoir hydration
        });
    }
  }, [isHydrated, selectedFilter, matchesSelectedSpace, recomputeFeed]);

  // Track last scroll timestamp and latest recomputeFeed ref so idle background hydration never interrupts active scrolling
  const lastScrollEventAtRef = React.useRef<number>(0);
  const recomputeFeedRef = React.useRef(recomputeFeed);
  recomputeFeedRef.current = recomputeFeed;

  // Quiet one-time post-hydration idle reservoir hydration (decoupled from handleScroll to eliminate mid-scroll recompute hitches)
  React.useEffect(() => {
    if (!isHydrated || reservoirHydratedInFeedRef.current || !feedRepository.hydrateFromReservoir) {
      return;
    }

    let cancelled = false;
    let initialTimer: ReturnType<typeof setTimeout> | null = null;
    let idleRecomputeTimer: ReturnType<typeof setTimeout> | null = null;
    let idleCallbackId: number | null = null;

    const scheduleIdleRecompute = () => {
      if (cancelled) return;
      const msSinceScroll = Date.now() - lastScrollEventAtRef.current;
      const isActivelyScrolling = lastScrollEventAtRef.current > 0 && msSinceScroll < 1000;
      if (isActivelyScrolling) {
        idleRecomputeTimer = setTimeout(scheduleIdleRecompute, 1000);
        return;
      }
      const commitRecompute = () => {
        if (cancelled) return;
        React.startTransition(() => {
          void recomputeFeedRef.current();
        });
      };
      if (
        Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        typeof (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number }).requestIdleCallback === 'function'
      ) {
        idleCallbackId = (
          window as unknown as { requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number }
        ).requestIdleCallback(commitRecompute, { timeout: 1500 });
      } else {
        commitRecompute();
      }
    };

    const runIdleHydration = () => {
      if (cancelled || reservoirHydratedInFeedRef.current || !feedRepository.hydrateFromReservoir) return;
      reservoirHydratedInFeedRef.current = true;
      void feedRepository
        .hydrateFromReservoir()
        .then((res) => {
          if (!cancelled && res?.success && res.insertedCount > 0) {
            scheduleIdleRecompute();
          }
        })
        .catch(() => {
          // Non-blocking background reservoir hydration
        });
    };

    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (cancelled) return;
      if (
        Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        typeof (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number }).requestIdleCallback === 'function'
      ) {
        idleCallbackId = (
          window as unknown as { requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number }
        ).requestIdleCallback(runIdleHydration, { timeout: 2000 });
      } else {
        runIdleHydration();
      }
    }, 1800);

    return () => {
      cancelled = true;
      if (initialTimer) clearTimeout(initialTimer);
      if (idleRecomputeTimer) clearTimeout(idleRecomputeTimer);
      if (
        idleCallbackId !== null &&
        Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        typeof (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback === 'function'
      ) {
        (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(idleCallbackId);
      }
    };
  }, [isHydrated]);

  // Seamless infinite mind-scroll listener (triggers next items & background auto-replenishment well ahead of bottom)
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
    scrollOffsetYRef.current = contentOffset.y;
    scrollYRef.current = contentOffset.y;
    lastScrollEventAtRef.current = Date.now();
    if (layoutMeasurement.height > 0) {
      viewportHeightRef.current = layoutMeasurement.height;
    }

    const isNowAtTop = contentOffset.y <= 2;
    if (isNowAtTop && !wasAtTopRef.current) {
      wasAtTopRef.current = true;
      reachedTopAtRef.current = Date.now();
    } else if (!isNowAtTop && wasAtTopRef.current) {
      wasAtTopRef.current = false;
    }

    // Keep Horizon Bar calmly visible during scroll (zero mid-scroll React re-render on trackpad/flick jitter)
    const horizonDecision = evaluateHorizonBarVisibility({
      currentY: contentOffset.y,
      lastY: lastClampedScrollYRef.current,
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
      currentlyVisible: true,
      hasFocusWithin: true
    });
    lastClampedScrollYRef.current = horizonDecision.clampedY;

    const isDown = contentOffset.y > 80;
    if (isScrolledDownRef.current !== isDown) {
      isScrolledDownRef.current = isDown;
      setIsScrolledDown(isDown);
    }

    // Quiet arrivals badge: only show after scrolling >= 520px, auto-hide after scrolling +780px further
    const nextBanner = evaluateArrivalsBannerVisibility(
      arrivalsBannerStateRef.current,
      pendingBannerTotalRef.current,
      contentOffset.y
    );
    if (
      nextBanner.isVisible !== arrivalsBannerStateRef.current.isVisible ||
      nextBanner.dismissedAtCount !== arrivalsBannerStateRef.current.dismissedAtCount
    ) {
      arrivalsBannerStateRef.current = nextBanner;
      setArrivalsBannerState(nextBanner);
    } else {
      arrivalsBannerStateRef.current = nextBanner;
    }

    scheduleChronikFlush();

    // Throttled lookahead image preloader (~350ms, strictly ref-based, zero React setState)
    const nowPreloadMs = Date.now();
    if (nowPreloadMs - lastImagePreloadAtRef.current >= 350) {
      lastImagePreloadAtRef.current = nowPreloadMs;
      preloadUpcomingImagesAtScroll(contentOffset.y);
    }

    const scrollBottom = layoutMeasurement.height + contentOffset.y;
    const reachedThreshold = contentSize.height > 0 && (
      scrollBottom >= contentSize.height * 0.65 ||
      scrollBottom >= contentSize.height - 1600
    );

    if (reachedThreshold && !curatedSelection && activeFeedOption === 'infinite') {
      const nowMs = Date.now();
      if (nowMs - lastScrollBatchAtRef.current >= 180) {
        lastScrollBatchAtRef.current = nowMs;
        setVisibleInfiniteCount(prev => {
          if (prev >= totalInfiniteAvailable) {
            void curateNextStreamBatch('scroll');
            return prev;
          }
          const next = Math.min(prev + 10, totalInfiniteAvailable);
          if (next >= totalInfiniteAvailable - 15) {
            void curateNextStreamBatch('scroll');
          }
          return next;
        });
      }
    }
  }, [curatedSelection, activeFeedOption, scheduleChronikFlush, preloadUpcomingImagesAtScroll, totalInfiniteAvailable, curateNextStreamBatch]);

  // Interactive Pull-to-Refresh for Web (Touch Pull on iOS/iPadOS PWA only; wheel disabled to prevent macOS trackpad inertia jumps)
  React.useEffect(() => {
    if (Platform.OS !== 'web' || !isHydrated || typeof window === 'undefined') return;
    const node = feedColumnRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return;

    let touchActive = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let lockedAxis: 'none' | 'vertical' | 'horizontal' = 'none';
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;
    let pendingPullDelta: number | null = null;
    let lastPullDelta = 0;

    const clearHoldTimer = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    const isAtFeedTop = (): boolean => {
      if (scrollOffsetYRef.current > 2) return false;
      const scrollEl = node.querySelector('[data-testid="feed-flatlist"]') as HTMLElement | null;
      if (scrollEl && typeof scrollEl.scrollTop === 'number' && scrollEl.scrollTop > 2) {
        return false;
      }
      return true;
    };

    const applyPullDeltaImmediate = (deltaY: number) => {
      lastPullDelta = deltaY;
      const preview = evaluatePullToRefreshGesture({
        pullDeltaY: deltaY,
        isRefreshing: refreshingRef.current,
        threshold: PULL_REFRESH_THRESHOLD,
        maxPull: PULL_REFRESH_MAX,
        deadzone: PULL_REFRESH_DEADZONE,
        holdMs: PULL_REFRESH_HOLD_MS
      });

      if (refreshingRef.current) {
        thresholdReachedAtRef.current = null;
        clearHoldTimer();
        pullStateRef.current = preview;
        setPullState(preview);
        return;
      }

      let next: PullToRefreshState;
      if (preview.pullDistance >= PULL_REFRESH_THRESHOLD) {
        const now = Date.now();
        if (thresholdReachedAtRef.current === null) {
          thresholdReachedAtRef.current = now;
        }
        const holdElapsedMs = now - thresholdReachedAtRef.current;
        next = evaluatePullToRefreshGesture({
          pullDeltaY: deltaY,
          isRefreshing: false,
          holdElapsedMs,
          threshold: PULL_REFRESH_THRESHOLD,
          maxPull: PULL_REFRESH_MAX,
          deadzone: PULL_REFRESH_DEADZONE,
          holdMs: PULL_REFRESH_HOLD_MS
        });

        if (next.phase === 'holding' && holdTimer === null) {
          const remainingMs = Math.max(16, PULL_REFRESH_HOLD_MS - holdElapsedMs);
          holdTimer = setTimeout(() => {
            holdTimer = null;
            if (!refreshingRef.current && thresholdReachedAtRef.current !== null) {
              applyPullDeltaImmediate(lastPullDelta);
            }
          }, remainingMs);
        }
      } else {
        thresholdReachedAtRef.current = null;
        clearHoldTimer();
        next = preview;
      }

      const prev = pullStateRef.current;
      if (
        prev.phase !== next.phase ||
        prev.readyToRelease !== next.readyToRelease ||
        Math.abs(prev.pullDistance - next.pullDistance) >= 1
      ) {
        pullStateRef.current = next;
        setPullState(next);
      }
    };

    const schedulePullDelta = (deltaY: number) => {
      pendingPullDelta = deltaY;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (pendingPullDelta !== null) {
          const value = pendingPullDelta;
          pendingPullDelta = null;
          applyPullDeltaImmediate(value);
        }
      });
    };

    const resetPull = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingPullDelta = null;
      lastPullDelta = 0;
      thresholdReachedAtRef.current = null;
      clearHoldTimer();
      if (!refreshingRef.current) {
        applyPullDeltaImmediate(0);
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (refreshingRef.current || e.touches.length !== 1) return;
      if (!isAtFeedTop() || Date.now() - reachedTopAtRef.current < PULL_REFRESH_TOP_SETTLE_MS) {
        touchActive = false;
        return;
      }
      touchActive = true;
      lockedAxis = 'none';
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!touchActive || refreshingRef.current || e.touches.length !== 1) return;
      if (!isAtFeedTop()) {
        touchActive = false;
        lockedAxis = 'none';
        resetPull();
        return;
      }

      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;

      if (lockedAxis === 'none') {
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
          if (dy > 0 && Math.abs(dy) > Math.abs(dx)) {
            lockedAxis = 'vertical';
          } else {
            lockedAxis = 'horizontal';
            touchActive = false;
            return;
          }
        } else {
          return;
        }
      }

      if (lockedAxis !== 'vertical') return;

      if (dy <= 0) {
        schedulePullDelta(0);
        return;
      }

      if (dy > 8 && Math.abs(dy) > Math.abs(dx) && e.cancelable) {
        e.preventDefault();
      }
      schedulePullDelta(dy);
    };

    const handleTouchEndOrCancel = () => {
      if (!touchActive) return;
      touchActive = false;
      lockedAxis = 'none';
      if (pendingPullDelta !== null) {
        const latestDelta = pendingPullDelta;
        pendingPullDelta = null;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        applyPullDeltaImmediate(latestDelta);
      }
      if (
        pullStateRef.current.phase === 'ready' &&
        pullStateRef.current.readyToRelease &&
        !refreshingRef.current
      ) {
        thresholdReachedAtRef.current = null;
        clearHoldTimer();
        void onRefreshRef.current();
      } else {
        resetPull();
      }
    };

    node.addEventListener('touchstart', handleTouchStart, { passive: true });
    node.addEventListener('touchmove', handleTouchMove, { passive: false });
    node.addEventListener('touchend', handleTouchEndOrCancel, { passive: true });
    node.addEventListener('touchcancel', handleTouchEndOrCancel, { passive: true });

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      clearHoldTimer();
      node.removeEventListener('touchstart', handleTouchStart);
      node.removeEventListener('touchmove', handleTouchMove);
      node.removeEventListener('touchend', handleTouchEndOrCancel);
      node.removeEventListener('touchcancel', handleTouchEndOrCancel);
    };
  }, [isHydrated]);

  React.useEffect(() => {
    if (
      activeFeedOption !== 'live_news' &&
      activeFeedOption !== 'classics' &&
      activeFeedOption !== 'history'
    ) {
      setHorizonBarVisibility(true);
    }
  }, [activeFeedOption, setHorizonBarVisibility]);

  const [isCuratingLiveAi, setIsCuratingLiveAi] = useState<boolean>(false);

  const handleLiveAiCurate = async () => {
    if (isCuratingLiveAi) return;
    setIsCuratingLiveAi(true);

    const isNewsMode = sortMode === 'new' || sortMode === 'today' || activeFeedOption === 'live_news';
    const isChannelCurating = selectedFilter !== 'all';
    const activeSpaceHandle = isChannelCurating ? normalizeSpaceHandle(selectedFilter) : 'all';
    const activeChannel = isChannelCurating
      ? subchannels.find(s => s.handle.toLowerCase() === activeSpaceHandle.toLowerCase())
      : undefined;
    const activeTopicTitle = activeChannel?.title || activeChannel?.flair || (isChannelCurating ? activeSpaceHandle.replace(/^c\//, '').replace(/_/g, ' ') : undefined);
    const activePrimaryTopic = activeChannel?.primaryTopic || (isChannelCurating ? inferTopicFromSpaceLocal(activeSpaceHandle) : undefined);

    setCurationStage(
      isChannelCurating
        ? `1/3: Fundstücke für ${activeTopicTitle || activeSpaceHandle} scannen …`
        : (isNewsMode ? '1/3: Verifizierte News & Ticker durchsuchen …' : '1/3: Zeitlose Vertiefungsbeiträge scannen …')
    );

    const initialOp = defaultFeedOperationManager.startOperation('ai_curation');
    const operationId = initialOp.operationId;

    try {
      const creds = await loadAiCredentials();
      const existingIds = new Set(
        (feedRepository.getAllItems ? feedRepository.getAllItems() : []).map(i => i.id)
      );
      const seenIds = await seenImpressionsService.getSeenIds();

      const { OpenWebHarvester } = await import('../../core/ingestion/openWebHarvester');
      const discoveryResult = await OpenWebHarvester.harvestMultiLaneInternetDiscovery({
        existingIds,
        seenIds,
        targetNewCount: 20,
        credentials: creds,
        onStageChange: (stage: string) => setCurationStage(stage)
      });

      const itemsToPresent = discoveryResult.items;

      if (isChannelCurating) {
        for (const item of itemsToPresent) {
          item.space = activeSpaceHandle;
          if (activePrimaryTopic) {
            item.primaryTopic = activePrimaryTopic;
            if (!item.topics.includes(activePrimaryTopic)) {
              item.topics.push(activePrimaryTopic);
            }
          }
        }
      }

      setCurationStage(`3/3: Deine persönliche Auswahl (${itemsToPresent.length} neue Beiträge) zusammenstellen …`);

      if (feedRepository.executeContentOperation) {
        const opResult = await feedRepository.executeContentOperation('ai_curation', itemsToPresent, {
          pinInserted: true,
          pinUpdated: false,
          operationId,
          telemetry: {
            candidateCount: discoveryResult.fetchedCount,
            approvedCount: discoveryResult.approvedCount,
            rejectedCount: discoveryResult.rejectedCount,
            duplicateCount: discoveryResult.duplicateCount,
            usedAI: discoveryResult.usedAI,
            usedFallback: discoveryResult.usedFallback,
            cacheHits: discoveryResult.cacheHits,
            errorClass: discoveryResult.errorClass,
            errorMessage: discoveryResult.errorMessage,
            modelUsed: discoveryResult.modelUsed,
            durationMs: discoveryResult.durationMs
          }
        });
        setLastOperationResult(opResult);
      } else {
        feedRepository.addItems?.(itemsToPresent, {
          operationType: 'ai_curation',
          pinInserted: true
        });
      }

      if (itemsToPresent.length > 0) {
        setCuratedSelection({
          items: itemsToPresent,
          timestamp: new Date().toISOString(),
          returnFilter: selectedFilter,
          mode: isNewsMode ? 'news' : 'evergreen',
          topicTitle: activeTopicTitle
        });
      }

      await recomputeFeed();
      scrollToFeedTop(true);
    } catch (e: any) {
      console.warn('Live AI Curation failed:', e);
      defaultFeedOperationManager.failOperation(e?.message || 'Fehler bei der Live-KI-Kuration.');
      setSimToast('Fehler bei der Live-KI-Kuration.');
      setTimeout(() => setSimToast(null), 3000);
    } finally {
      setIsCuratingLiveAi(false);
      setCurationStage('');
    }
  };

  const [activeCardIndex, setActiveCardIndex] = useState<number>(0);
  const [expandedCardIds, setExpandedCardIds] = useState<Record<string, boolean>>({});

  // Reddit Web Keyboard Navigation: j/k to navigate, x for Kurz-Check, Enter to read, s to bookmark
  React.useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        setActiveCardIndex(prev => Math.min(prev + 1, Math.max(0, currentFeedItems.length - 1)));
      } else if (e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        setActiveCardIndex(prev => Math.max(prev - 1, 0));
      } else if (e.key === 'x' || e.key === 'X') {
        e.preventDefault();
        const activeItem = currentFeedItems[activeCardIndex];
        if (activeItem) {
          setExpandedCardIds(prev => ({
            ...prev,
            [activeItem.id]: !prev[activeItem.id]
          }));
        }
      } else if (e.key === 'Enter') {
        const activeItem = currentFeedItems[activeCardIndex];
        if (activeItem) {
          e.preventDefault();
          openArticle(activeItem.id);
        }
      } else if (e.key === 's' || e.key === 'S') {
        const activeItem = currentFeedItems[activeCardIndex];
        if (activeItem) {
          e.preventDefault();
          toggleSaveItem(activeItem.id);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [currentFeedItems, activeCardIndex, openArticle, toggleSaveItem]);

  const activeSpace = subchannels.find(
    s => s.handle.toLowerCase() === selectedFilter.toLowerCase() || s.primaryTopic === selectedFilter
  );
  const activeSpaceName = selectedFilter === 'all'
    ? 'Alle Spaces'
    : (activeSpace?.title || activeSpace?.handle || selectedFilter);

  const renderSpacePills = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.filterScroll}
    >
      {/* All Spaces Tab */}
      <TouchableOpacity
        onPress={() => handleFilterChange('all')}
        style={[
          styles.spacePill,
          {
            backgroundColor: selectedFilter === 'all' ? colors.accent : colors.surfaceSecondary,
            borderColor: selectedFilter === 'all' ? colors.accent : colors.borderSubtle
          }
        ]}
      >
        <Ionicons
          name="compass-outline"
          size={13}
          color={selectedFilter === 'all' ? '#FFFFFF' : colors.textSecondary}
          style={{ marginRight: 5 }}
        />
        <Text
          style={[
            styles.spacePillText,
            { color: selectedFilter === 'all' ? '#FFFFFF' : colors.textSecondary }
          ]}
        >
          Alle Spaces
        </Text>
      </TouchableOpacity>

      {/* Subchannels from Space Repository */}
      {subchannels.map(s => {
        const isSelected = selectedFilter === s.handle || selectedFilter === s.primaryTopic;

        return (
          <TouchableOpacity
            key={s.id}
            onPress={() => handleFilterChange(s.handle)}
            style={[
              styles.spacePill,
              {
                backgroundColor: isSelected ? s.accentColor : colors.surfaceSecondary,
                borderColor: isSelected ? s.accentColor : colors.borderSubtle
              }
            ]}
          >
            <Ionicons
              name={(s.icon as any) || 'planet-outline'}
              size={13}
              color={isSelected ? '#FFFFFF' : s.accentColor}
              style={{ marginRight: 5 }}
            />
            <Text
              style={[
                styles.spacePillText,
                { color: isSelected ? '#FFFFFF' : colors.textPrimary }
              ]}
            >
              {s.handle}
            </Text>
          </TouchableOpacity>
        );
      })}

      {/* Persistent "Neuer Raum" Button */}
      <TouchableOpacity
        onPress={() => {
          setMasterModalTab('channels');
          setShowMasterModal(true);
        }}
        style={[
          styles.spacePill,
          {
            backgroundColor: '#F59E0B' + '20',
            borderColor: '#F59E0B'
          }
        ]}
      >
        <Ionicons
          name="add-circle-outline"
          size={13}
          color="#F59E0B"
          style={{ marginRight: 5 }}
        />
        <Text style={[styles.spacePillText, { color: '#F59E0B' }]}>
          Neuer Raum
        </Text>
      </TouchableOpacity>

      {/* Persistent "🧠 Lernen (Hivemind)" Pill */}
      <TouchableOpacity
        onPress={() => setShowHivemindModal(true)}
        style={[
          styles.spacePill,
          {
            backgroundColor: 'rgba(139, 92, 246, 0.16)',
            borderColor: '#8B5CF6'
          }
        ]}
        accessibilityRole="button"
        accessibilityLabel="Lernen (Hivemind) öffnen"
      >
        <Text style={{ fontSize: 12, marginRight: 5 }}>🧠</Text>
        <Text style={[styles.spacePillText, { color: '#8B5CF6', fontWeight: '700' }]}>
          Lernen (Hivemind)
        </Text>
      </TouchableOpacity>

      {geminiScoutEnabled && (
        <TouchableOpacity
          onPress={() => handleFilterChange('c/scout')}
          style={[
            styles.spacePill,
            {
              backgroundColor:
                selectedFilter.toLowerCase() === 'c/scout'
                  ? colors.accent
                  : colors.surfaceSecondary,
              borderColor:
                selectedFilter.toLowerCase() === 'c/scout'
                  ? colors.accent
                  : colors.borderSubtle
            }
          ]}
          accessibilityRole="button"
          accessibilityLabel="Autonomer Lern-Scout öffnen"
        >
          <Ionicons
            name="compass-outline"
            size={13}
            color={selectedFilter.toLowerCase() === 'c/scout' ? '#FFFFFF' : colors.accent}
            style={{ marginRight: 5 }}
          />
          <Text
            style={[
              styles.spacePillText,
              {
                color:
                  selectedFilter.toLowerCase() === 'c/scout'
                    ? '#FFFFFF'
                    : colors.textPrimary
              }
            ]}
          >
            Lern-Scout
          </Text>
        </TouchableOpacity>
      )}
    </ScrollView>
  );

  const renderEmptyCustomSpaceCard = (channel: Subchannel) => (
    <View style={[styles.emptyPocketCard, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
      <View style={[styles.emptyPocketBadge, { backgroundColor: colors.accentSubtle }]}>
        <Ionicons name="folder-outline" size={15} color={colors.accent} />
        <Text style={[styles.emptyPocketBadgeText, { color: colors.accent }]}>
          Eigener Channel • {channel.handle}
        </Text>
      </View>

      <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
        {channel.title || channel.handle}
      </Text>

      <Text style={[styles.emptySubtitle, { color: colors.textMuted }]}>
        Dieser Wissensraum enthält noch keine Beiträge. Du kannst ihn direkt mit kuratierten Inhalten füllen, passende Quellen zuordnen oder den bestehenden Bestand durchsuchen.
      </Text>

      <View style={{ flexDirection: 'column', gap: 10, marginTop: 12 }}>
        <TouchableOpacity
          onPress={handleLiveAiCurate}
          disabled={isCuratingLiveAi}
          style={[styles.generatePocketButton, { backgroundColor: colors.accent, opacity: isCuratingLiveAi ? 0.6 : 1 }]}
          accessibilityRole="button"
          accessibilityLabel={`Auswahl für ${channel.title || channel.handle} kuratieren`}
        >
          <Ionicons name="sparkles" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
          <Text style={styles.generatePocketButtonText}>
            {isCuratingLiveAi ? 'Kuratiert …' : `Auswahl für ${channel.title || channel.handle} kuratieren`}
          </Text>
        </TouchableOpacity>

        <View style={{ flexDirection: 'row', gap: 10, flexWrap: 'wrap' }}>
          <TouchableOpacity
            onPress={() => {
              setMasterModalTab('channels');
              setShowMasterModal(true);
            }}
            style={[styles.resetFilterButton, { borderColor: colors.borderSubtle, flex: 1, minWidth: 160 }]}
            accessibilityRole="button"
            accessibilityLabel="Passende Quelle zuordnen"
          >
            <Ionicons name="add-outline" size={16} color={colors.textPrimary} style={{ marginRight: 4 }} />
            <Text style={[styles.resetFilterButtonText, { color: colors.textPrimary }]}>
              Passende Quelle zuordnen
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => {
              const rawHandle = channel.handle.replace(/^c\//, '');
              setSearchQuery(rawHandle);
              handleFilterChange('all');
            }}
            style={[styles.resetFilterButton, { borderColor: colors.borderSubtle, flex: 1, minWidth: 160 }]}
            accessibilityRole="button"
            accessibilityLabel="Bestehende Beiträge durchsuchen"
          >
            <Ionicons name="search-outline" size={16} color={colors.textPrimary} style={{ marginRight: 4 }} />
            <Text style={[styles.resetFilterButtonText, { color: colors.textPrimary }]}>
              Bestehende Beiträge durchsuchen
            </Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          onPress={() => {
            handleFilterChange('all');
            setSearchQuery('');
          }}
          style={[styles.resetFilterButton, { borderColor: colors.borderSubtle, alignSelf: 'flex-start', marginTop: 4 }]}
        >
          <Text style={[styles.resetFilterButtonText, { color: colors.textMuted }]}>
            ← Alle Spaces anzeigen
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const handleToggleKurzCheck = useCallback((id: string) => {
    setExpandedCardIds(prev => ({
      ...prev,
      [id]: !prev[id]
    }));
  }, []);

  const kurzCheckHandlersRef = React.useRef<Map<string, () => void>>(new Map());
  const getKurzCheckToggleHandler = useCallback((id: string): (() => void) => {
    let handler = kurzCheckHandlersRef.current.get(id);
    if (!handler) {
      handler = () => handleToggleKurzCheck(id);
      kurzCheckHandlersRef.current.set(id, handler);
    }
    return handler;
  }, [handleToggleKurzCheck]);

  const handleOpenReportModal = useCallback(() => {
    setShowReportModal(true);
  }, []);

  const handleHorizonRefresh = useCallback(() => {
    void onRefresh();
  }, [onRefresh]);

  const handleFlourishBannerPress = useCallback(() => {
    void handleFlourishActiveChannel(false);
  }, [handleFlourishActiveChannel]);

  const handleEditChannelFromBanner = useCallback((space: Subchannel) => {
    setEditingChannel({
      originalHandle: space.handle,
      handle: space.handle,
      title: space.title || space.handle,
      description: space.description || '',
      accentColor: space.accentColor || '#3B82F6'
    });
  }, []);

  const handleResetFilterFromBanner = useCallback(() => {
    handleFilterChange('all');
  }, [handleFilterChange]);

  const flatListData = useMemo<FeedFlatListRow[]>(() => {
    if (activeFeedOption === 'live_news') {
      if (liveNewsLoading && liveNewsItems.length === 0) return [];
      return scoredLiveItems.map((item, index) => ({
        kind: 'card',
        key: item.id,
        cardIndex: index,
        item,
        isHero: index === 0 && !searchQuery,
        isFocused: index === activeCardIndex
      }));
    }

    if (activeFeedOption === 'classics') {
      return scoredClassicsItems.map((item, index) => ({
        kind: 'card',
        key: item.id,
        cardIndex: index,
        item,
        isHero: index === 0,
        isFocused: index === activeCardIndex
      }));
    }

    if (activeFeedOption === 'history') {
      return historyItems.map(({ item, record }, index) => {
        const seenDate = new Date(record.lastSeenAt || record.firstSeenAt);
        const formattedDate = seenDate.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
        const formattedTime = seenDate.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        const scoredItem = getCachedScoredItem(item, rankingProfile);
        return {
          kind: 'card',
          key: `${item.id}-hist-${index}`,
          cardIndex: index,
          item: scoredItem,
          isHero: false,
          isFocused: index === activeCardIndex,
          historyBadgeText: `Gesehen ${formattedDate}, ${formattedTime} Uhr • #${record.sequenceNumber} deiner Lesereise`
        };
      });
    }

    if (activeHivemindTrack) {
      return activeHivemindTrack.items.map((rawItem, index) => {
        const item = getCachedScoredItem(rawItem, rankingProfile);
        const isDone = activeHivemindTrack.completedItemIds.includes(item.id);
        return {
          kind: 'card',
          key: item.id,
          cardIndex: index,
          item,
          isHero: index === 0,
          isFocused: index === activeCardIndex,
          trackProgressPercent: activeHivemindTrack.progressPercent,
          isTrackStepCompleted: isDone,
          allowDismiss: true,
          enableHivemindActions: true
        };
      });
    }

    if (curatedSelection && curatedSelection.items.length > 0) {
      return currentFeedItems.map((item, index) => ({
        kind: 'card',
        key: item.id,
        cardIndex: index,
        item,
        isHero: index === 0,
        isFocused: index === activeCardIndex,
        allowDismiss: true
      }));
    }

    const freshAndRevealed = prependRevealedItems(renderedInfiniteFreshItems, scoredRevealedItems);
    const shouldInsertBloomCheckpoints =
      selectedFilter === 'all' &&
      !searchQuery.trim() &&
      totalInfiniteAvailable >= 14;
    let articleCount = 0;
    let checkpointCount = 0;
    const rows: FeedFlatListRow[] = [];

    const maybeInsertBloomCheckpoint = () => {
      if (
        shouldInsertBloomCheckpoints &&
        checkpointCount < 3 &&
        articleCount > 0 &&
        articleCount % 12 === 0
      ) {
        checkpointCount += 1;
        rows.push({
          kind: 'bloom_checkpoint',
          type: 'bloom_checkpoint',
          key: `bloom-checkpoint-${articleCount}`,
          exploredCount: articleCount
        });
      }
    };

    freshAndRevealed.forEach((item, index) => {
      const itemTrackId = item.hivemindMeta?.trackId || item.memeMeta?.trackId;
      const itemTrack = itemTrackId ? trackByIdMap.get(itemTrackId) : undefined;
      rows.push({
        kind: 'card',
        key: item.id,
        cardIndex: index,
        item,
        isHero: index === 0 && selectedFilter === 'all' && !searchQuery,
        isFocused: index === activeCardIndex,
        trackProgressPercent: itemTrack?.progressPercent,
        isTrackStepCompleted: itemTrack ? itemTrack.completedItemIds.includes(item.id) : false,
        allowDismiss: true,
        enableHivemindActions: true
      });
      articleCount += 1;
      maybeInsertBloomCheckpoint();
    });

    if (renderedInfiniteEvergreenItems.length > 0) {
      rows.push({ kind: 'evergreen_divider', key: 'evergreen-divider' });
      renderedInfiniteEvergreenItems.forEach((item, idx) => {
        const cardIdx = freshAndRevealed.length + idx;
        rows.push({
          kind: 'card',
          key: item.id,
          cardIndex: cardIdx,
          item,
          isHero: false,
          isFocused: cardIdx === activeCardIndex,
          allowDismiss: true
        });
        articleCount += 1;
        maybeInsertBloomCheckpoint();
      });
    }

    return rows;
  }, [
    activeFeedOption,
    liveNewsLoading,
    liveNewsItems.length,
    scoredLiveItems,
    scoredClassicsItems,
    historyItems,
    activeHivemindTrack,
    curatedSelection,
    currentFeedItems,
    renderedInfiniteFreshItems,
    scoredRevealedItems,
    renderedInfiniteEvergreenItems,
    totalInfiniteAvailable,
    trackByIdMap,
    selectedFilter,
    searchQuery,
    activeCardIndex,
    rankingProfile,
    getCachedScoredItem
  ]);

  const renderFlatListItem = useCallback(
    ({ item: row }: { item: FeedFlatListRow }) => {
      if (row.kind === 'evergreen_divider') {
        return (
          <View style={[styles.streamDividerCard, { backgroundColor: colors.surface, borderColor: '#D97706' }]}>
            <View style={[styles.sparkleIconBox, { backgroundColor: 'rgba(217, 119, 6, 0.14)' }]}>
              <Ionicons name="library" size={20} color="#D97706" />
            </View>
            <Text style={[styles.streamDividerTitle, { color: colors.textPrimary }]}>
              Frische Beiträge gelesen • Zeitlose Klassiker & Archiv
            </Text>
            <Text style={[styles.streamDividerText, { color: colors.textSecondary }]}>
              Kein künstliches Recycling bereits gezeigter Karten: Hier geht es nahtlos weiter mit zeitlosen Ur-Essays und Archiv-Schätzen.
            </Text>
          </View>
        );
      }

      if (row.kind === 'bloom_checkpoint') {
        return (
          <View
            style={[
              styles.bloomCheckpointCard,
              { backgroundColor: colors.surface, borderColor: colors.borderSubtle }
            ]}
            accessibilityRole="summary"
          >
            <View style={styles.bloomCheckpointTopRow}>
              <View style={[styles.bloomCheckpointIconBox, { backgroundColor: colors.accentSubtle }]}>
                <Ionicons name="leaf-outline" size={16} color={colors.accent} />
              </View>
              <Text style={[styles.bloomCheckpointText, { color: colors.textSecondary }]}>
                {`✦ ${row.exploredCount} Perlen erkundet — kurz durchatmen oder in Ruhe weiterblättern`}
              </Text>
            </View>
            <View style={styles.bloomCheckpointActions}>
              <TouchableOpacity
                onPress={() => scrollToFeedTop(true)}
                style={[
                  styles.bloomCheckpointPill,
                  { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
                ]}
                accessibilityRole="button"
                accessibilityLabel="Nach oben scrollen"
              >
                <Ionicons name="arrow-up-outline" size={13} color={colors.textPrimary} style={{ marginRight: 5 }} />
                <Text style={[styles.bloomCheckpointPillText, { color: colors.textPrimary }]}>
                  Nach oben
                </Text>
              </TouchableOpacity>
              {uiSortMode !== 'today' && (
                <TouchableOpacity
                  onPress={() => handleSortChange('today')}
                  style={[
                    styles.bloomCheckpointPill,
                    { backgroundColor: colors.accentSubtle, borderColor: colors.accent }
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Zum Heute-Überblick wechseln"
                >
                  <Text style={[styles.bloomCheckpointPillText, { color: colors.accent }]}>
                    ⚡ Heute-Überblick
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        );
      }

      if (row.historyBadgeText) {
        return (
          <View style={styles.historyItemWrapper}>
            <View style={[styles.historyItemBadge, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
              <Ionicons name="checkmark-circle-outline" size={12} color={colors.accent} style={{ marginRight: 5 }} />
              <Text style={[styles.historyItemBadgeText, { color: colors.textMuted }]}>
                {row.historyBadgeText}
              </Text>
            </View>
            <FeedCard
              item={row.item}
              interaction={interactions[row.item.id]}
              isDark={isDark}
              palette={palette}
              enableSoundGrounding={soundGroundingEnabled}
              enableQuickTakeaways={quickTakeawaysEnabled}
              cardIndex={row.cardIndex}
              isHero={row.isHero}
              isEagerImage={row.cardIndex < 10}
              isFocused={row.isFocused}
              isExpanded={Boolean(expandedCardIds[row.item.id])}
              onToggleKurzCheck={getKurzCheckToggleHandler(row.item.id)}
              onInvestigateTopic={handleInvestigateTopic}
              cardWidth={feedCardWidth}
              viewportWidth={width}
            />
          </View>
        );
      }

      const cardElement = (
        <FeedCard
          item={row.item}
          interaction={interactions[row.item.id]}
          isDark={isDark}
          palette={palette}
          enableSoundGrounding={soundGroundingEnabled}
          enableQuickTakeaways={quickTakeawaysEnabled}
          enableWhyThis={whyThisEnabled && (uiSortMode === 'for_you' || uiSortMode === 'hot') && activeFeedOption === 'infinite' && !curatedSelection && !activeHivemindTrack}
          cardIndex={row.cardIndex}
          isHero={row.isHero}
          isEagerImage={row.cardIndex < 10}
          isFocused={row.isFocused}
          isExpanded={Boolean(expandedCardIds[row.item.id])}
          onToggleKurzCheck={getKurzCheckToggleHandler(row.item.id)}
          onInvestigateTopic={handleInvestigateTopic}
          onDismissItem={row.allowDismiss ? handleDismissCard : undefined}
          onOpenHivemindTrack={row.enableHivemindActions ? handleStartFocusTrack : undefined}
          onCompleteHivemindStep={row.enableHivemindActions ? handleCompleteHivemindStep : undefined}
          hivemindTrackProgressPercent={row.trackProgressPercent}
          isHivemindStepCompleted={row.isTrackStepCompleted}
          cardWidth={feedCardWidth}
          viewportWidth={width}
        />
      );

      return cardElement;
    },
    [
      colors.surface,
      colors.surfaceSecondary,
      colors.borderSubtle,
      colors.accent,
      colors.accentSubtle,
      colors.textPrimary,
      colors.textSecondary,
      colors.textMuted,
      uiSortMode,
      scrollToFeedTop,
      handleSortChange,
      interactions,
      isDark,
      palette,
      soundGroundingEnabled,
      quickTakeawaysEnabled,
      whyThisEnabled,
      activeFeedOption,
      curatedSelection,
      activeHivemindTrack,
      expandedCardIds,
      getKurzCheckToggleHandler,
      handleInvestigateTopic,
      handleDismissCard,
      handleStartFocusTrack,
      handleCompleteHivemindStep,
      feedCardWidth,
      width
    ]
  );

  if (!isHydrated) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background, justifyContent: 'center', alignItems: 'center' }]}>
        <ActivityIndicator size="small" color={colors.accent} />
      </View>
    );
  }

  const isEndlessStreamMode =
    activeFeedOption !== 'live_news' &&
    activeFeedOption !== 'classics' &&
    activeFeedOption !== 'history';
  const stickyHorizonBarHeight = isDesktop ? 56 : 64;

  const feedListHeaderElement = (
              <>
            {/* Global Active Space / Channel Header (Clean Subchannel Header + Single Flourish Button) */}
            {selectedFilter !== 'all' && selectedFilter.toLowerCase() !== 'c/scout' && (
              <FeedChannelBanner
                selectedFilter={selectedFilter}
                activeSpace={activeSpace}
                activeSpaceName={activeSpaceName}
                isFlourishingChannel={isFlourishingChannel}
                flourishStageText={flourishStageText}
                onFlourishChannel={handleFlourishBannerPress}
                onEditChannel={handleEditChannelFromBanner}
                onResetFilter={handleResetFilterFromBanner}
                colors={colors}
              />
            )}

            {geminiScoutEnabled && selectedFilter.toLowerCase() === 'c/scout' && (
              <GeminiScoutCard
                profile={profile}
                savedArticles={savedArticles}
                interactions={interactions}
                scoutItemCount={renderedInfiniteItems.length}
                isRunningOnDemand={isRunningScoutOnDemand}
                statusMessage={scoutStatusMessage}
                colors={colors}
                defaultExpanded={true}
                onDirectiveSaved={() => scheduleCloudSyncPush()}
                onResetFilter={handleResetFilterFromBanner}
                onRunNow={customDirective => {
                  if (isRunningScoutOnDemand) return;
                  setIsRunningScoutOnDemand(true);
                  setScoutStatusMessage(null);
                  void (async () => {
                    try {
                      const creds = await loadAiCredentials().catch(() => undefined);
                      const existingPool = feedRepository.getAllItems ? feedRepository.getAllItems() : [];
                      const res = await runGeminiLearningScout({
                        profile,
                        savedArticles,
                        interactions,
                        existingItems: existingPool,
                        customDirective,
                        credentials: creds
                      });
                      if (res.missionsAttempted === 0) {
                        setScoutStatusMessage(
                          'Kein lokaler Gemini-Schlüssel hinterlegt. Geplante Hintergrundläufe bleiben aktiv; für eine sofortige Suche auf diesem Gerät kannst du in den Einstellungen einen Gemini-Schlüssel eintragen.'
                        );
                        return;
                      }
                      if (res.items.length > 0 && feedRepository.addItems) {
                        feedRepository.addItems(res.items, {
                          operationType: 'manual_refresh',
                          pinInserted: true
                        });
                        lockedTopItemIdsRef.current = null;
                        hasCommittedInitialViewportRef.current = false;
                        hasUnlockedFallbackOnceRef.current = false;
                        committedSessionIdsRef.current.clear();
                        sessionFrozenRenderedRef.current = [];
                        frozenRenderedFreshRef.current = [];
                        await recomputeFeed();
                        setScoutStatusMessage(
                          `${res.items.length} überprüfte ${res.items.length === 1 ? 'Quelle' : 'Quellen'} gefunden und ergänzt.`
                        );
                      } else {
                        setScoutStatusMessage(
                          'In diesem Lauf wurden keine neuen, zweifelsfrei verifizierbaren Primärquellen gefunden.'
                        );
                      }
                    } catch {
                      setScoutStatusMessage('Die Suche konnte gerade nicht abgeschlossen werden.');
                    } finally {
                      setIsRunningScoutOnDemand(false);
                    }
                  })();
                }}
              />
            )}

            {selectedFilter.toLowerCase() === 'c/acceleration' && (
              <AiOverviewCard
                items={lockedInfiniteBase}
                colors={colors}
                onOpenUrl={openExternalInBrowser}
              />
            )}

            {/* MODE: ENDLESS DISCOVERY STREAM (UNIFIED CONTINUOUS STREAM) */}
            {activeFeedOption !== 'live_news' && activeFeedOption !== 'classics' && activeFeedOption !== 'history' && (
              <>
                {searchQuery.trim().length > 0 && (
                  <View style={[styles.searchNoticeCard, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
                    <Ionicons name="search" size={14} color={colors.accent} style={{ marginRight: 6 }} />
                    <Text style={[styles.searchNoticeText, { color: colors.textPrimary }]}>
                      Ergebnisse für „{searchQuery}“ ({renderedInfiniteItems.length} Treffer)
                    </Text>
                    <TouchableOpacity onPress={() => setSearchQuery('')} style={{ marginLeft: 'auto' }}>
                      <Text style={[styles.searchNoticeClear, { color: colors.accent }]}>Filter aufheben</Text>
                    </TouchableOpacity>
                  </View>
                )}

                {/* Visible Curated Selection Header */}
                {curatedSelection && (
                  <View style={[styles.curatedSelectionBanner, { backgroundColor: colors.accentSubtle, borderColor: colors.accent }]}>
                    <View style={styles.curatedSelectionHeaderRow}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 12 }}>
                        <Ionicons name="sparkles" size={20} color={colors.accent} style={{ marginRight: 8 }} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.curatedSelectionTitle, { color: colors.textPrimary }]}>
                            {curatedSelection.mode === 'news'
                              ? `✨ Deine kuratierte News-Recherche (${curatedSelection.items.length} Meldungen)`
                              : `✨ Deine persönliche Auswahl (${curatedSelection.items.length} Beiträge)`}
                          </Text>
                          <Text style={[styles.curatedSelectionSubtitle, { color: colors.textSecondary }]}>
                            Kuratiert {formatCuratedAge(curatedSelection.timestamp)} · {curatedSelection.topicTitle ? `Für ${curatedSelection.topicTitle}` : 'Exklusiv für deinen Horizont'}
                          </Text>
                        </View>
                      </View>
                      <TouchableOpacity
                        onPress={() => setCuratedSelection(null)}
                        style={[styles.curatedSelectionExitButton, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}
                        accessibilityRole="button"
                        accessibilityLabel="Zurück zur Gesamtansicht"
                      >
                        <Text style={[styles.curatedSelectionExitText, { color: colors.textPrimary }]}>
                          ← Zurück zur Gesamtansicht
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}

                {/* MODE 1: HIVEMIND FOCUS TRACK VIEW (Sticky Progress Banner) */}
                {activeHivemindTrack && (
                    <View
                      style={[
                        styles.curatedSelectionBanner,
                        {
                          backgroundColor: colors.surface,
                          borderColor: '#8B5CF6',
                          borderWidth: 1.5,
                          marginBottom: spacing.md
                        }
                      ]}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, minWidth: 220 }}>
                          <View
                            style={{
                              width: 38,
                              height: 38,
                              borderRadius: 12,
                              backgroundColor: 'rgba(139, 92, 246, 0.16)',
                              alignItems: 'center',
                              justifyContent: 'center',
                              marginRight: 10
                            }}
                          >
                            <Ionicons
                              name={
                                activeHivemindTrack.sourceType === 'pdf_document'
                                  ? 'document-text-outline'
                                  : activeHivemindTrack.sourceType === 'book'
                                  ? 'book-outline'
                                  : activeHivemindTrack.sourceType === 'url'
                                  ? 'globe-outline'
                                  : 'school-outline'
                              }
                              size={20}
                              color="#8B5CF6"
                            />
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.curatedSelectionTitle, { color: colors.textPrimary }]}>
                              {activeHivemindTrack.title} · {activeHivemindTrack.progressPercent}% ({activeHivemindTrack.completedItemIds.length}/{activeHivemindTrack.totalItemsCount} Karten)
                            </Text>
                            <Text style={[styles.curatedSelectionSubtitle, { color: colors.textSecondary }]}>
                              {activeHivemindTrack.subtitle}
                            </Text>
                          </View>
                        </View>

                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <TouchableOpacity
                            onPress={async () => {
                              await hivemindLearningService.toggleMixIntoMainFeed(activeHivemindTrack.id);
                              scheduleCloudSyncPush();
                            }}
                            style={[
                              styles.curatedSelectionExitButton,
                              {
                                backgroundColor: activeHivemindTrack.mixIntoMainFeed
                                  ? 'rgba(16, 185, 129, 0.14)'
                                  : colors.surfaceSecondary,
                                borderColor: activeHivemindTrack.mixIntoMainFeed ? '#10B981' : colors.borderSubtle
                              }
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel="Im Haupt-Feed beimischen umschalten"
                          >
                            <Text
                              style={[
                                styles.curatedSelectionExitText,
                                {
                                  color: activeHivemindTrack.mixIntoMainFeed ? '#10B981' : colors.textSecondary,
                                  fontWeight: '700'
                                }
                              ]}
                            >
                              🔀 Beimischen: {activeHivemindTrack.mixIntoMainFeed ? 'An' : 'Aus'}
                            </Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            onPress={() => setShowHivemindModal(true)}
                            style={[
                              styles.curatedSelectionExitButton,
                              { backgroundColor: 'rgba(139, 92, 246, 0.14)', borderColor: '#8B5CF6' }
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel="Alle Lern-Pfade öffnen"
                          >
                            <Text style={[styles.curatedSelectionExitText, { color: '#8B5CF6', fontWeight: '700' }]}>
                              🧠 Lern-Cockpit
                            </Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            onPress={() => setActiveHivemindTrackId(null)}
                            style={[
                              styles.curatedSelectionExitButton,
                              { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel="Zurück zu Alle Spaces"
                          >
                            <Text style={[styles.curatedSelectionExitText, { color: colors.textPrimary }]}>
                              ← Alle Spaces
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>

                      {/* Live Visual Progress Bar (0% - 100%) */}
                      <View
                        style={{
                          height: 8,
                          borderRadius: 4,
                          backgroundColor: colors.surfaceSecondary,
                          overflow: 'hidden',
                          marginTop: 12
                        }}
                      >
                        <View
                          style={{
                            height: '100%',
                            width: `${Math.min(100, Math.max(0, activeHivemindTrack.progressPercent))}%`,
                            backgroundColor: activeHivemindTrack.progressPercent >= 100 ? '#10B981' : '#8B5CF6',
                            borderRadius: 4
                          }}
                        />
                      </View>
                    </View>
                )}
              </>
            )}

            {/* 2. MODE: LIVE NEWS HUB */}
            {activeFeedOption === 'live_news' && (
              <View style={styles.modeSectionContainer}>
                {/* News Hub Sub-Bar: Ticker headline, refresh button, search & transparent status */}
                <View style={[styles.liveNewsSubBar, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
                  <View style={styles.liveNewsTopRow}>
                    <View style={styles.liveNewsTitleRow}>
                      {(() => {
                        const status = ContinuousLiveNewsService.getNewsStatusInfo();
                        const dotColor = status.fetchStatus === 'live'
                          ? '#10B981'
                          : status.fetchStatus === 'snapshot'
                          ? '#0EA5E9'
                          : status.fetchStatus === 'cached'
                          ? '#F59E0B'
                          : '#94A3B8';
                        return (
                          <>
                            <View style={[styles.liveGreenDot, { backgroundColor: dotColor }]} />
                            <Text style={[styles.liveNewsTitle, { color: colors.textPrimary }]}>
                              Echtzeit-Ticker ({scoredLiveItems.length} Meldungen)
                            </Text>
                            <Text style={[styles.liveNewsLastUpdatedText, { color: colors.textMuted }]}>
                              • {status.statusLabel} • Geprüft: {status.lastFetchTimeFormatted}
                            </Text>
                          </>
                        );
                      })()}
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <TouchableOpacity
                        onPress={() => void handleOpenEvolution()}
                        style={[styles.hubRefreshBtn, { backgroundColor: colors.accentSubtle, borderColor: colors.accent }]}
                        accessibilityRole="button"
                        accessibilityLabel="Was hat sich verändert? Analyse öffnen"
                      >
                        <Ionicons name="compass-outline" size={13} color={colors.accent} style={{ marginRight: 4 }} />
                        <Text style={[styles.hubRefreshBtnText, { color: colors.accent, fontWeight: '700' }]}>
                          🧭 Was hat sich verändert?
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        onPress={() => void loadLiveNews(true)}
                        disabled={liveNewsLoading}
                        style={[styles.hubRefreshBtn, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
                        accessibilityRole="button"
                        accessibilityLabel="Live-Feeds jetzt aktualisieren"
                      >
                        <Ionicons
                          name={liveNewsLoading ? 'hourglass-outline' : 'refresh'}
                          size={13}
                          color={colors.textPrimary}
                          style={{ marginRight: 4 }}
                        />
                        <Text style={[styles.hubRefreshBtnText, { color: colors.textPrimary }]}>
                          {liveNewsLoading ? 'Lädt…' : '🔄 Aktualisieren'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        onPress={() => setShowNewsHubSettingsModal(true)}
                        style={[styles.hubSettingsBtn, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
                        accessibilityRole="button"
                        accessibilityLabel="Quellen- und Themen-Setup öffnen"
                      >
                        <Ionicons name="options-outline" size={13} color={colors.accent} style={{ marginRight: 4 }} />
                        <Text style={[styles.hubSettingsBtnText, { color: colors.textPrimary }]}>
                          ⚙️ Setup
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  {/* Inline News Search Bar */}
                  <View style={[styles.newsSearchBar, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
                    <Ionicons name="search" size={13} color={colors.textMuted} style={{ marginRight: 6 }} />
                    <TextInput
                      value={newsSearchQuery}
                      onChangeText={setNewsSearchQuery}
                      placeholder="In aktuellen Ticker-Meldungen suchen…"
                      placeholderTextColor={colors.textMuted}
                      style={[styles.newsSearchInput, { color: colors.textPrimary }]}
                      autoCapitalize="none"
                    />
                    {newsSearchQuery.length > 0 && (
                      <TouchableOpacity onPress={() => setNewsSearchQuery('')} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                        <Ionicons name="close-circle" size={14} color={colors.textMuted} />
                      </TouchableOpacity>
                    )}
                  </View>

                  {/* Filter Chips for Live News */}
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.liveNewsCategoriesScroll}>
                    {[
                      { id: 'all', label: '🌟 Alle Meldungen' },
                      { id: 'oerr', label: '🛡 Tagesschau & DLF' },
                      { id: 'tech', label: '⚡️ Tech & KI-Grenzen' },
                      { id: 'science', label: '🔬 Wissenschaft' },
                      { id: 'didactic', label: '🏫 Didaktik-Labor' },
                      { id: 'culture', label: '📚 Philosophie & Bücher' }
                    ].map(cat => {
                      const isSelected = liveNewsCategory === cat.id;
                      return (
                        <TouchableOpacity
                          key={cat.id}
                          onPress={() => setLiveNewsCategory(cat.id as NewsHubFilterCategory)}
                          style={[
                            styles.liveNewsCategoryChip,
                            {
                              backgroundColor: isSelected ? colors.accent : colors.surfaceSecondary,
                              borderColor: isSelected ? colors.accent : colors.borderSubtle
                            }
                          ]}
                        >
                          <Text style={[styles.liveNewsCategoryText, { color: isSelected ? '#FFFFFF' : colors.textSecondary }]}>
                            {cat.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>

                  {/* Window Mode Selector */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6, gap: 4 }}>
                    {[
                      { id: 'chronological' as const, label: '⏱ Chronologisch (Neueste zuerst)' },
                      { id: '48h_fresh' as const, label: '⚡️ 48h Frisch' },
                      { id: '7d_quality' as const, label: '🎯 7-Tage Qualität' }
                    ].map(mode => {
                      const isModeActive = liveNewsWindowMode === mode.id;
                      return (
                        <TouchableOpacity
                          key={mode.id}
                          onPress={() => setLiveNewsWindowMode(mode.id)}
                          style={[
                            styles.liveNewsCategoryChip,
                            {
                              paddingVertical: 3,
                              paddingHorizontal: 8,
                              backgroundColor: isModeActive ? colors.accentSubtle : colors.surfaceSecondary,
                              borderColor: isModeActive ? colors.accent : colors.borderSubtle
                            }
                          ]}
                          accessibilityRole="button"
                          accessibilityLabel={mode.label}
                        >
                          <Text style={[styles.liveNewsCategoryText, { fontSize: 11, color: isModeActive ? colors.accent : colors.textMuted }]}>
                            {mode.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  {/* Strict 24h Window Adherence Button */}
                  {liveNewsWindowMode === 'chronological' && scoredLiveItems.length < 5 && (
                    <View style={{ marginTop: 8, padding: 8, borderRadius: 8, backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.borderSubtle, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text style={{ fontSize: 12, color: colors.textSecondary, flex: 1, marginRight: 8 }}>
                        Im 24-Stunden-Fenster liegen {scoredLiveItems.length} Meldungen vor. Ältere Meldungen laden?
                      </Text>
                      <TouchableOpacity
                        onPress={() => setLiveNewsWindowMode('48h_fresh')}
                        style={{ paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, backgroundColor: colors.accent }}
                        accessibilityRole="button"
                        accessibilityLabel="Letzte 48 Stunden anzeigen"
                      >
                        <Text style={{ fontSize: 11, fontWeight: '700', color: '#FFFFFF' }}>
                          ⚡ Letzte 48 Stunden anzeigen
                        </Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              </View>
            )}

            {/* 3. MODE: EVERGREEN CLASSICS & GEMS */}
            {activeFeedOption === 'classics' && (
              <View style={styles.modeSectionContainer}>
                <View style={[styles.classicsNoticeCard, { backgroundColor: colors.surface, borderColor: '#D97706' }]}>
                  <View style={styles.classicsNoticeHeader}>
                    <Ionicons name="library" size={20} color="#D97706" style={{ marginRight: 8 }} />
                    <Text style={[styles.classicsNoticeTitle, { color: colors.textPrimary }]}>
                      Zeitlose Internet-Klassiker & Ur-Essays
                    </Text>
                  </View>
                  <Text style={[styles.classicsNoticeDesc, { color: colors.textSecondary }]}>
                    Gedanken, die auch in 50 Jahren noch Bestand haben. Von Vannevar Bushs Memex (1945) über Claude Shannons Informationstheorie (1948) bis zu Ted Chiangs scharfsinniger KI-Kritik (2023).
                  </Text>
                </View>
              </View>
            )}

            {/* MODE: CHRONIK (HISTORY) */}
            {activeFeedOption === 'history' && (
              <View style={styles.modeSectionContainer}>
                <View style={[styles.historyHeaderCard, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
                  <View style={styles.historyTopRow}>
                    <View style={styles.historyTitleRow}>
                      <Ionicons name="time" size={20} color={colors.accent} style={{ marginRight: 8 }} />
                      <Text style={[styles.historyMainTitle, { color: colors.textPrimary }]}>
                        Deine Lesereise & Chronik
                      </Text>
                    </View>
                    <View style={styles.historyActionsRow}>
                      <TouchableOpacity
                        onPress={() => setHistorySortOrder(historySortOrder === 'recent' ? 'chronological' : 'recent')}
                        style={[styles.historySortBtn, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
                        accessibilityRole="button"
                        accessibilityLabel="Sortierung der Chronik ändern"
                      >
                        <Ionicons
                          name={historySortOrder === 'recent' ? 'arrow-down' : 'arrow-up'}
                          size={13}
                          color={colors.accent}
                          style={{ marginRight: 4 }}
                        />
                        <Text style={[styles.historySortBtnText, { color: colors.textPrimary }]}>
                          {historySortOrder === 'recent' ? 'Zuletzt gesehen ⬇️' : 'Chronologisch ⬆️'}
                        </Text>
                      </TouchableOpacity>

                      {historyItems.length > 0 && (
                        <TouchableOpacity
                          onPress={async () => {
                            await clearAppearanceHistory();
                          }}
                          style={[styles.historyClearBtn, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
                          accessibilityRole="button"
                          accessibilityLabel="Chronik leeren"
                        >
                          <Ionicons name="trash-outline" size={13} color={colors.textMuted} style={{ marginRight: 4 }} />
                          <Text style={[styles.historyClearBtnText, { color: colors.textMuted }]}>
                            Leeren
                          </Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>
                  <Text style={[styles.historySubText, { color: colors.textSecondary }]}>
                    Jeder Beitrag, den du je gesehen hast, bleibt hier dauerhaft erhalten – ohne algorithmische Manipulation ({historyItems.length} gespeicherte Wegmarken).
                  </Text>
                </View>
              </View>
            )}
              </>
  );

  const feedListEmptyElement = (
              <>
                {activeFeedOption === 'live_news' && (
                  liveNewsLoading && liveNewsItems.length === 0 ? (
                    <View style={[styles.loadingBox, { backgroundColor: colors.surface }]}>
                      <ActivityIndicator size="large" color={colors.accent} />
                      <Text style={[styles.loadingText, { color: colors.textSecondary }]}>
                        Lade verifizierte Echtzeit-Feeds…
                      </Text>
                    </View>
                  ) : scoredLiveItems.length === 0 ? (
                    <View style={[styles.emptyPocketCard, { backgroundColor: colors.surface, borderColor: colors.borderSubtle, marginTop: 12 }]}>
                      <Ionicons name="radio-outline" size={32} color={colors.accent} style={{ marginBottom: 8 }} />
                      <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
                        {selectedFilter !== 'all'
                          ? `Keine aktuellen Ticker-Meldungen in ${activeSpaceName}`
                          : 'Keine Live-Meldungen gefunden'}
                      </Text>
                      <Text style={[styles.emptySubtitle, { color: colors.textMuted }]}>
                        {selectedFilter !== 'all'
                          ? `Im Echtzeit-Nachrichtenticker liegen gerade keine Meldungen für ${activeSpaceName} vor. Im Wissens-Stream findest du zeitlose Primärtexte und Analysen.`
                          : 'Setze die Filter zurück oder aktualisiere die Live-Feeds.'}
                      </Text>

                      <View style={{ flexDirection: 'row', gap: 8, marginTop: 14, flexWrap: 'wrap', justifyContent: 'center' }}>
                        {selectedFilter !== 'all' && (
                          <TouchableOpacity
                            onPress={() => setActiveFeedOption('infinite')}
                            style={[styles.emptyActionBtn, { backgroundColor: colors.accent }]}
                          >
                            <Ionicons name="infinite" size={14} color="#FFFFFF" style={{ marginRight: 6 }} />
                            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>
                              Zu {activeSpaceName} im Stream
                            </Text>
                          </TouchableOpacity>
                        )}

                        <TouchableOpacity
                          onPress={() => handleFilterChange('all')}
                          style={[styles.emptyActionBtn, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle, borderWidth: 1 }]}
                        >
                          <Ionicons name="refresh" size={14} color={colors.textPrimary} style={{ marginRight: 6 }} />
                          <Text style={{ color: colors.textPrimary, fontWeight: '600', fontSize: 13 }}>
                            Alle Live-Nachrichten zeigen
                          </Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  ) : null
                )}

                {activeFeedOption === 'history' && historyItems.length === 0 && (
                  <View style={[styles.emptyBox, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
                    <Ionicons name="compass-outline" size={36} color={colors.textMuted} style={{ marginBottom: 12 }} />
                    <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
                      Noch keine Chronik-Einträge
                    </Text>
                    <Text style={[styles.emptySubtitle, { color: colors.textMuted, textAlign: 'center', marginBottom: 16 }]}>
                      Scrolle durch den Endlos-Stream, um deine persönliche Lesereise aufzuzeichnen.
                    </Text>
                    <TouchableOpacity
                      onPress={() => setActiveFeedOption('infinite')}
                      style={[styles.generatePocketButton, { backgroundColor: colors.accent }]}
                    >
                      <Ionicons name="infinite" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                      <Text style={styles.generatePocketButtonText}>Zum Endlos-Stream</Text>
                    </TouchableOpacity>
                  </View>
                )}

                {activeFeedOption !== 'live_news' &&
                  activeFeedOption !== 'classics' &&
                  activeFeedOption !== 'history' &&
                  !activeHivemindTrack &&
                  !(curatedSelection && curatedSelection.items.length > 0) &&
                  renderedInfiniteItems.length === 0 && (
                    sortMode === 'today' ? (
                      <View style={[styles.emptyPocketCard, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
                        <View style={[styles.emptyPocketBadge, { backgroundColor: colors.accentSubtle }]}>
                          <Ionicons name="flash" size={15} color={colors.accent} />
                          <Text style={[styles.emptyPocketBadgeText, { color: colors.accent }]}>
                            Heute • Aktuelle Tagesmeldungen
                          </Text>
                        </View>

                        <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
                          {isLoadingToday
                            ? 'Frische Meldungen von heute werden geladen…'
                            : 'Noch keine aktuellen Tagesmeldungen bereit'}
                        </Text>

                        <Text style={[styles.emptySubtitle, { color: colors.textMuted }]}>
                          {isLoadingToday
                            ? 'Atmen fragt gerade Tagesschau, Nachrichten-Feeds und aktuelle Berichte ab.'
                            : 'Es wurden in diesem Space noch keine brandaktuellen Nachrichten von heute geladen. Du kannst die Live-Nachrichten jetzt direkt abrufen.'}
                        </Text>

                        <View style={styles.pocketActionsRow}>
                          <TouchableOpacity
                            onPress={() => {
                              setIsLoadingToday(true);
                              void ContinuousLiveNewsService.refreshLiveFeeds(true)
                                .then(fresh => {
                                  if (fresh.length > 0 && feedRepository.addItems) {
                                    for (const it of fresh) injectedLiveNewsIdsRef.current.add(it.id);
                                    feedRepository.addItems(fresh, { operationType: 'background_sync', pinInserted: false });
                                    setLiveNewsItems(fresh);
                                    lockedTopItemIdsRef.current = null;
                                    hasCommittedInitialViewportRef.current = false;
                                    hasUnlockedFallbackOnceRef.current = false;
                                    committedSessionIdsRef.current.clear();
                                    sessionFrozenRenderedRef.current = [];
                                    frozenRenderedFreshRef.current = [];
                                    return recomputeFeed();
                                  }
                                  return handleRunManualResearchPipeline();
                                })
                                .catch(() => handleRunManualResearchPipeline())
                                .finally(() => setIsLoadingToday(false));
                            }}
                            disabled={isLoadingToday || isRunningManualPipeline}
                            style={[styles.generatePocketButton, { backgroundColor: colors.accent, opacity: (isLoadingToday || isRunningManualPipeline) ? 0.65 : 1 }]}
                            accessibilityRole="button"
                            accessibilityLabel="Live-Nachrichten für Heute abrufen"
                          >
                            {isLoadingToday ? (
                              <ActivityIndicator size="small" color="#FFFFFF" style={{ marginRight: 6 }} />
                            ) : (
                              <Ionicons name="refresh" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                            )}
                            <Text style={styles.generatePocketButtonText}>
                              {isLoadingToday ? 'Lade Live-Nachrichten…' : 'Live-Nachrichten für Heute laden'}
                            </Text>
                          </TouchableOpacity>

                          {selectedFilter !== 'all' && (
                            <TouchableOpacity
                              onPress={() => {
                                handleFilterChange('all');
                                setSearchQuery('');
                              }}
                              style={[styles.resetFilterButton, { borderColor: colors.borderSubtle }]}
                            >
                              <Text style={[styles.resetFilterButtonText, { color: colors.textMuted }]}>
                                Alle Spaces zeigen
                              </Text>
                            </TouchableOpacity>
                          )}
                        </View>
                      </View>
                    ) : selectedFilter.toLowerCase() === 'c/scout' ? null : subchannels.find(s => s.handle.toLowerCase() === selectedFilter.toLowerCase() && s.isCustom) ? (
                      renderEmptyCustomSpaceCard(subchannels.find(s => s.handle.toLowerCase() === selectedFilter.toLowerCase() && s.isCustom)!)
                    ) : (
                      <View style={[styles.emptyPocketCard, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
                        <View style={[styles.emptyPocketBadge, { backgroundColor: colors.accentSubtle }]}>
                          <Ionicons name="sparkles" size={15} color={colors.accent} />
                          <Text style={[styles.emptyPocketBadgeText, { color: colors.accent }]}>
                            Epistemischer Raum • On-the-Fly Entdeckung
                          </Text>
                        </View>

                        <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
                          {selectedFilter !== 'all'
                            ? `Raum ${selectedFilter} erschließen`
                            : (searchQuery ? `Erkenntnis-Stream zu „${searchQuery}“ generieren` : 'Neuen Erkenntnis-Stream generieren')}
                        </Text>

                        <Text style={[styles.emptySubtitle, { color: colors.textMuted }]}>
                          Dieser Wissensraum enthält noch keine kuratierten Beiträge. Du kannst hier auf Knopfdruck eine fundierte Recherche aus offenen Primärquellen (Wikipedia REST, OpenAlex & arXiv) generieren.
                        </Text>

                        <View style={styles.pocketActionsRow}>
                          <TouchableOpacity
                            onPress={handleGenerateEmptyPocket}
                            disabled={isGeneratingPocket}
                            style={[styles.generatePocketButton, { backgroundColor: colors.accent, opacity: isGeneratingPocket ? 0.6 : 1 }]}
                            accessibilityRole="button"
                            accessibilityLabel="Stream jetzt generieren"
                          >
                            <Ionicons name="sparkles" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                            <Text style={styles.generatePocketButtonText}>
                              {isGeneratingPocket ? 'Erschließe Primärquellen…' : 'Raum mit Live-Forschung erschließen'}
                            </Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            onPress={() => {
                              handleFilterChange('all');
                              setSearchQuery('');
                            }}
                            style={[styles.resetFilterButton, { borderColor: colors.borderSubtle }]}
                          >
                            <Text style={[styles.resetFilterButtonText, { color: colors.textMuted }]}>
                              Filter zurücksetzen
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    )
                  )}
              </>

  );

  const feedListFooterElement = (
              <>
                {activeFeedOption !== 'live_news' &&
                  activeFeedOption !== 'classics' &&
                  activeFeedOption !== 'history' &&
                  activeHivemindTrack && (() => {
                    const nextPendingChapter = (activeHivemindTrack.chapters || []).find(ch => !ch.isGenerated);
                    const nextChapterTitle = nextPendingChapter
                      ? nextPendingChapter.title
                      : `Kapitel ${(activeHivemindTrack.chapters?.length || 1) + 1}: Weiterführende Vertiefung`;
                    return (
                      <View
                        style={{
                          marginHorizontal: spacing.md,
                          marginTop: spacing.sm,
                          marginBottom: spacing.xl,
                          padding: spacing.md,
                          borderRadius: radius.lg,
                          backgroundColor: colors.surface,
                          borderWidth: 1,
                          borderColor: colors.borderSubtle
                        }}
                      >
                        <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary, marginBottom: 4 }}>
                          Bereit für die nächste Vertiefungsstufe?
                        </Text>
                        <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 12 }}>
                          Erweitere „{activeHivemindTrack.title}“ nahtlos um das nächste aufbauende Kapitel mit 12 neuen Lernkarten.
                        </Text>
                        <TouchableOpacity
                          onPress={() => void handleLoadNextHivemindChapter(activeHivemindTrack.id)}
                          disabled={isLoadingNextHivemindChapter}
                          style={{
                            paddingVertical: 11,
                            paddingHorizontal: 14,
                            borderRadius: radius.md,
                            backgroundColor: colors.accent,
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center'
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`Nächstes Kapitel laden für ${activeHivemindTrack.title}`}
                        >
                          {isLoadingNextHivemindChapter ? (
                            <>
                              <ActivityIndicator size="small" color="#FFFFFF" style={{ marginRight: 8 }} />
                              <Text style={{ fontSize: 13, fontWeight: '700', color: '#FFFFFF' }}>
                                Generiere {nextChapterTitle} (+12 Karten)…
                              </Text>
                            </>
                          ) : (
                            <>
                              <Ionicons name="add-circle-outline" size={16} color="#FFFFFF" style={{ marginRight: 7 }} />
                              <Text style={{ fontSize: 13, fontWeight: '700', color: '#FFFFFF' }}>
                                + Nächstes Kapitel laden ({nextChapterTitle} · +12 Karten)
                              </Text>
                            </>
                          )}
                        </TouchableOpacity>
                      </View>
                    );
                  })()}

                {activeFeedOption !== 'live_news' &&
                  activeFeedOption !== 'classics' &&
                  activeFeedOption !== 'history' &&
                  !activeHivemindTrack &&
                  !(curatedSelection && curatedSelection.items.length > 0) &&
                  renderedInfiniteItems.length > 0 && (
                    <>
                      {isFeatureEnabled(profile, 'breathing_portal') && (
                        <View style={{ marginVertical: spacing.lg }}>
                          <Suspense fallback={<View style={{ height: 380 }} />}>
                            <AtmenBreathingPortal mode="inline" height={380} />
                          </Suspense>
                        </View>
                      )}

                      {isReplenishingStream ? (
                        <View style={[styles.loadingBox, { backgroundColor: colors.surface, paddingVertical: spacing.md }]}>
                          <ActivityIndicator size="small" color={colors.accent} />
                          <Text style={[styles.loadingText, { color: colors.textSecondary, marginTop: 6 }]}>
                            Kuratiere weitere hochrelevante Beiträge im Hintergrund…
                          </Text>
                        </View>
                      ) : visibleInfiniteCount >= totalInfiniteAvailable && !searchQuery.trim() ? (
                        <View
                          style={[
                            styles.streamDividerCard,
                            { backgroundColor: colors.surface, borderColor: colors.borderSubtle, marginTop: spacing.md }
                          ]}
                        >
                          <Text style={[styles.streamDividerTitle, { color: colors.textPrimary }]}>
                            Alle aktuellen ungesehenen Beiträge in dieser Ansicht erkundet
                          </Text>
                          <Text style={[styles.streamDividerText, { color: colors.textSecondary, marginBottom: 12 }]}>
                            Bereits gesehene Posts bleiben aus dem Hauptstream ausgeblendet. Starte eine frische Tiefenrecherche oder blättere in deiner Chronik.
                          </Text>
                          <View style={{ flexDirection: 'row', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
                            <TouchableOpacity
                              onPress={handleRunManualResearchPipeline}
                              disabled={isRunningManualPipeline || isFlourishingChannel}
                              style={[styles.generatePocketButton, { backgroundColor: colors.accent, opacity: (isRunningManualPipeline || isFlourishingChannel) ? 0.65 : 1 }]}
                            >
                              <Ionicons name="refresh" size={15} color="#FFFFFF" style={{ marginRight: 6 }} />
                              <Text style={styles.generatePocketButtonText}>
                                {selectedFilter.toLowerCase() === 'c/youtube'
                                  ? (isFlourishingChannel || isRunningManualPipeline)
                                    ? 'Suche spannende Videos…'
                                    : '20 neue Videos recherchieren'
                                  : selectedFilter !== 'all'
                                    ? (isFlourishingChannel || isRunningManualPipeline)
                                      ? 'Recherchiert…'
                                      : 'Neue Beiträge für diesen Kanal recherchieren'
                                    : isRunningManualPipeline
                                      ? 'Recherchiert…'
                                      : '20 neue Beiträge recherchieren'}
                              </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              onPress={() => setActiveFeedOption('history')}
                              style={[styles.resetFilterButton, { borderColor: colors.borderSubtle }]}
                            >
                              <Text style={[styles.resetFilterButtonText, { color: colors.textPrimary }]}>
                                🕓 Chronik öffnen
                              </Text>
                            </TouchableOpacity>
                          </View>
                        </View>
                      ) : null}
                    </>
                  )}

                {activeFeedOption === 'live_news' && !(liveNewsLoading && liveNewsItems.length === 0) && scoredLiveItems.length > 0 && (
                  <TouchableOpacity
                    onPress={() => setLiveNewsLimit(prev => prev + 20)}
                    disabled={liveNewsLoading}
                    style={[styles.loadMoreLiveBtn, { backgroundColor: colors.surface, borderColor: colors.accent }]}
                  >
                    <Ionicons name="arrow-down-circle-outline" size={16} color={colors.accent} style={{ marginRight: 6 }} />
                    <Text style={[styles.loadMoreLiveText, { color: colors.accent }]}>
                      {liveNewsLoading ? 'Lade weitere Meldungen…' : 'Weitere Live-Meldungen laden (+20)'}
                    </Text>
                  </TouchableOpacity>
                )}
              </>

  );

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {/* Top Header: Reddit Desktop Header vs Mobile Header */}
      {isDesktop ? (
        <Suspense
          fallback={
            <View
              style={{
                height: 52,
                backgroundColor: colors.surface,
                borderBottomWidth: 1,
                borderBottomColor: colors.borderSubtle
              }}
            />
          }
        >
          <DesktopRedditHeader
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            activeSpaceName={activeSpaceName}
            selectedFilter={selectedFilter}
            onSelectSpace={handleFilterChange}
            onOpenHivemind={() => setShowHivemindModal(true)}
          />
        </Suspense>
      ) : (
        <Header onOpenHivemind={() => setShowHivemindModal(true)} />
      )}

      {/* Mobile Community Space Selector Bar (Only on mobile as global bar) */}
      {!isDesktop && (
        <View style={[styles.filterBarContainer, { backgroundColor: colors.surface, borderBottomColor: colors.borderSubtle }]}>
          <View style={styles.filterBarInner}>
            {renderSpacePills()}
          </View>
        </View>
      )}

      <View style={styles.operationStatusArea} pointerEvents="box-none">
        <View style={styles.operationStatusOverlay} pointerEvents="box-none">
        <FeedOperationBanner
          isRunning={isCuratingLiveAi}
          currentStage={curationStage}
          lastResult={lastOperationResult}
          pendingChangeCount={arrivalsBannerState.isVisible ? pendingBannerTotal : 0}
          isScrolledDown={isScrolledDown}
          onOpenReport={() => setShowReportModal(true)}
          onScrollToTop={() => {
            arrivalsBannerStateRef.current = INITIAL_ARRIVALS_BANNER_STATE;
            setArrivalsBannerState(INITIAL_ARRIVALS_BANNER_STATE);
            handleRevealPendingArrivals();
          }}
          colors={colors}
          isDark={isDark}
        />
        </View>
      </View>

      {/* Main Virtualized Feed Scroll (Desktop Centered & Two-Column Layout) */}
      <View
        style={[
          styles.mainLayoutWrapper,
          isDesktop && styles.desktopLayoutWrapper,
          { flex: 1, minHeight: 0 },
          Platform.OS === 'web' ? ({ overflow: 'hidden' } as any) : undefined,
          isDesktop && { paddingHorizontal: spacing.pageHorizontal }
        ]}
      >
        {/* Feed Column (Center) */}
        <View
          ref={feedColumnRef}
          style={[
            styles.feedColumn,
            isDesktop && styles.desktopFeedColumn,
            { flex: 1, minHeight: 0, position: 'relative' },
            Platform.OS === 'web' ? ({ overflow: 'hidden' } as any) : undefined
          ]}
        >
          {/* Sticky Auto-Hide / Instant Scroll-Up-Reveal Horizon Switcher (Endless Stream only) */}
          {isEndlessStreamMode && (
            <FeedHorizonBar
              activeSortMode={uiSortMode}
              onSortChange={handleSortChange}
              isDesktop={isDesktop}
              isScrolledDown={isScrolledDown}
              horizonBarVisible={horizonBarVisible}
              horizonBarAnim={horizonBarAnim}
              stickyHorizonBarHeight={stickyHorizonBarHeight}
              onFocus={handleHorizonBarFocus}
              onBlur={handleHorizonBarBlur}
              isRunningManualPipeline={isRunningManualPipeline || isFlourishingChannel}
              manualPipelineStageLabel={manualPipelineStageLabel || flourishStageText}
              onRunManualResearchPipeline={handleRunManualResearchPipeline}
              lastOperationResult={lastOperationResult}
              onOpenReport={handleOpenReportModal}
              refreshing={refreshing}
              onRefresh={handleHorizonRefresh}
              colors={colors}
            />
          )}

          {/* 1-Tap "🚫 Weniger davon" Toast with Undo */}
          {lastDismissedItem && (
            <View
              style={[
                styles.simToastContainer,
                {
                  top: isEndlessStreamMode && horizonBarVisible ? stickyHorizonBarHeight + 10 : 12,
                  backgroundColor: colors.surface,
                  borderWidth: 1,
                  borderColor: colors.accent,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12
                }
              ]}
            >
              <Text style={[styles.simToastText, { color: colors.textPrimary, flex: 1 }]}>
                Verstanden — weniger zu diesem Thema/dieser Quelle
              </Text>
              <TouchableOpacity
                onPress={handleUndoDismissCard}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: radius.pill,
                  backgroundColor: colors.accent
                }}
                accessibilityRole="button"
                accessibilityLabel="Rückgängig"
              >
                <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>
                  Rückgängig
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Crisp Refresh & Status Toast */}
          {simToast && !lastDismissedItem && (
            <View
              pointerEvents="none"
              style={[
                styles.simToastContainer,
                {
                  top: isEndlessStreamMode && horizonBarVisible ? stickyHorizonBarHeight + 10 : 12,
                  backgroundColor: colors.accent
                }
              ]}
            >
              <Text accessibilityLiveRegion="polite" style={styles.simToastText}>
                {simToast}
              </Text>
            </View>
          )}

          {/* Interactive Pull-to-Refresh Indicator (Floating absolute overlay — never shifts feed layout) */}
          {pullState.phase !== 'idle' && (() => {
            const isReady = pullState.phase === 'ready';
            const isHolding = pullState.phase === 'holding';
            const isRefreshingPhase = pullState.phase === 'refreshing';
            const containerHeight = isRefreshingPhase
              ? 60
              : Math.max(52, Math.min(PULL_REFRESH_MAX + 8, Math.round(pullState.pullDistance + 12)));
            const rotationDeg = `${Math.round(Math.max(0, Math.min(1, pullState.progress)) * 180)}deg`;
            const pillOpacity =
              isRefreshingPhase || isReady || isHolding
                ? 1
                : Math.min(1, 0.45 + pullState.progress * 0.55);
            const pullLabel = isRefreshingPhase
              ? selectedFilter !== 'all'
                ? 'Kanal wird aktualisiert…'
                : 'Lade frische Inhalte…'
              : isReady
              ? 'Loslassen zum Aktualisieren'
              : isHolding
              ? 'Kurz halten…'
              : 'Weiter ziehen zum Aktualisieren…';
            const pillBackground = isReady
              ? colors.accent
              : isRefreshingPhase || isHolding
              ? colors.accentSubtle
              : colors.surface;
            const pillBorderColor =
              isReady || isHolding || isRefreshingPhase ? colors.accent : colors.border;
            const textColor = isReady
              ? '#FFFFFF'
              : isRefreshingPhase || isHolding
              ? colors.accent
              : colors.textPrimary;
            const iconColor = isReady ? '#FFFFFF' : colors.accent;

            return (
              <View
                pointerEvents="box-none"
                style={{
                  position: 'absolute',
                  top: isEndlessStreamMode ? stickyHorizonBarHeight + 6 : 8,
                  left: 0,
                  right: 0,
                  zIndex: 25,
                  height: containerHeight,
                  alignItems: 'center',
                  justifyContent: 'center',
                  overflow: 'hidden',
                  paddingHorizontal: spacing.pageHorizontal
                }}
              >
                <TouchableOpacity
                  onPress={() => void onRefresh()}
                  disabled={isRefreshingPhase}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={pullLabel}
                  accessibilityState={{ busy: isRefreshingPhase }}
                  style={{
                    opacity: pillOpacity,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    minHeight: 44,
                    paddingHorizontal: 16,
                    paddingVertical: 8,
                    borderRadius: radius.pill,
                    borderWidth: 1,
                    gap: 8,
                    backgroundColor: pillBackground,
                    borderColor: pillBorderColor,
                    shadowColor: isDark ? '#000000' : colors.accent,
                    shadowOffset: { width: 0, height: 3 },
                    shadowRadius: 8,
                    shadowOpacity: isReady ? 0.24 : 0.08,
                    elevation: 3
                  }}
                >
                  {isRefreshingPhase ? (
                    <ActivityIndicator size="small" color={colors.accent} style={{ marginRight: 2 }} />
                  ) : (
                    <View
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 13,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: isReady ? 'rgba(255, 255, 255, 0.2)' : colors.accentSubtle,
                        transform: [{ rotate: rotationDeg }]
                      }}
                    >
                      <Ionicons
                        name={isHolding ? 'time-outline' : 'refresh'}
                        size={16}
                        color={iconColor}
                      />
                    </View>
                  )}
                  <Text
                    accessibilityLiveRegion="polite"
                    numberOfLines={1}
                    style={{
                      fontFamily: typography.fontFamilies.sans,
                      fontSize: typography.sizes.caption + 1,
                      fontWeight: '700',
                      letterSpacing: 0.1,
                      color: textColor
                    }}
                  >
                    {pullLabel}
                  </Text>
                </TouchableOpacity>
              </View>
            );
          })()}

          {Platform.OS === 'web' ? (
            <ScrollView
              ref={webScrollViewRef}
              testID="feed-flatlist"
              style={[
                { flex: 1, minHeight: 0 },
                {
                  touchAction: 'pan-y',
                  WebkitOverflowScrolling: 'touch',
                  overscrollBehavior: 'contain',
                  overflowAnchor: 'auto'
                } as any
              ]}
              contentContainerStyle={[
                styles.scrollContent,
                isDesktop && { paddingHorizontal: 0 },
                {
                  paddingTop: isEndlessStreamMode ? stickyHorizonBarHeight + 10 : 18
                }
              ]}
              onScroll={handleScroll}
              scrollEventThrottle={32}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              {feedListHeaderElement}
              {flatListData.length === 0
                ? feedListEmptyElement
                : flatListData.map((row) => (
                    <React.Fragment key={row.key}>
                      {renderFlatListItem({ item: row })}
                    </React.Fragment>
                  ))}
              {feedListFooterElement}
            </ScrollView>
          ) : (
            <FlatList
              ref={flatListRef}
              testID="feed-flatlist"
              data={flatListData}
              viewabilityConfig={nativeVisibility}
              onViewableItemsChanged={onViewableItemsChanged}
              keyExtractor={(row) => row.key}
              renderItem={renderFlatListItem}
              contentContainerStyle={[
                styles.scrollContent,
                isDesktop && { paddingHorizontal: 0 },
                {
                  paddingTop: isEndlessStreamMode ? stickyHorizonBarHeight + 10 : 18
                }
              ]}
              style={{ flex: 1, minHeight: 0 }}
              showsVerticalScrollIndicator={false}
              onScroll={handleScroll}
              scrollEventThrottle={16}
              keyboardShouldPersistTaps="handled"
              initialNumToRender={6}
              maxToRenderPerBatch={3}
              windowSize={9}
              removeClippedSubviews={false}
              updateCellsBatchingPeriod={24}
              maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.accent}
                />
              }
              ListHeaderComponent={feedListHeaderElement}
              ListEmptyComponent={feedListEmptyElement}
              ListFooterComponent={feedListFooterElement}
            />
          )}
        </View>

        {/* Right Column: Sticky Desktop Community Sidebar */}
        {isDesktop && (
          <View
            style={[
              styles.desktopSidebarColumn,
              { paddingTop: 18, minHeight: 0 },
              Platform.OS === 'web' ? ({ height: '100%', overflow: 'hidden' } as any) : undefined
            ]}
          >
            <ScrollView
              style={[
                { flex: 1, minHeight: 0 },
                Platform.OS === 'web'
                  ? ({ touchAction: 'pan-y', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' } as any)
                  : undefined
              ]}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ paddingBottom: spacing.xxl }}
            >
              <Suspense fallback={<View style={{ width: 300 }} />}>
                <DesktopSidebar
                  articleCount={infiniteInterleavedBase.length}
                  selectedTopicFilter={selectedFilter}
                  onSelectTopicFilter={handleFilterChange}
                />
              </Suspense>
            </ScrollView>
          </View>
        )}
      </View>

      {/* Ultra Master Studio Modal */}
      {showMasterModal && (
        <Suspense fallback={null}>
          <UltraMasterModal
            visible={true}
            initialTab={masterModalTab}
            onClose={() => {
              setShowMasterModal(false);
              void loadSubchannels();
            }}
          />
        </Suspense>
      )}

      {/* Epistemic On-The-Fly Stream Progress Modal */}
      {showProgressModal && (
        <Suspense fallback={null}>
          <StreamGenerationProgressModal
            visible={true}
            spaceName={progressSpaceName}
            progress={streamProgress}
            statusMessage={streamStatusText}
            isFinished={streamFinished}
            error={streamError}
            onCompleted={() => setShowProgressModal(false)}
            onCancel={() => setShowProgressModal(false)}
          />
        </Suspense>
      )}

      {/* Atmen Breathing Portal Modal */}
      {showBreathingModal && (
        <Suspense fallback={null}>
          <AtmenBreathingPortal
            visible={true}
            onClose={() => setShowBreathingModal(false)}
            mode="modal"
          />
        </Suspense>
      )}

      {/* Hivemind Epistemic Stream Modal */}
      {showHivemindModal && (
        <Suspense fallback={null}>
          <HivemindStreamModal
            visible={true}
            onClose={() => setShowHivemindModal(false)}
            onStartFocusTrack={handleStartFocusTrack}
          />
        </Suspense>
      )}

      {/* News-Hub Sources, Gatherer & Settings Modal */}
      {showNewsHubSettingsModal && (
        <Suspense fallback={null}>
          <NewsHubModal
            visible={true}
            onClose={() => {
              setShowNewsHubSettingsModal(false);
              void loadLiveNews();
            }}
          />
        </Suspense>
      )}

      {/* News Evolution 3-Point Briefing Modal */}
      {showEvolutionModal && (
        <Suspense fallback={null}>
          <NewsEvolutionModal
            visible={true}
            onClose={() => setShowEvolutionModal(false)}
            briefing={evolutionBriefing}
            loading={evolutionLoading}
            onRefresh={() => void handleOpenEvolution(true)}
            onOpenArticle={(urlOrId) => {
              setShowEvolutionModal(false);
              if (urlOrId.startsWith('http')) {
                openExternalInBrowser(urlOrId);
              } else {
                void openArticle(urlOrId);
              }
            }}
            colors={colors}
            isDark={isDark}
          />
        </Suspense>
      )}

      {/* Inspectable Curation Operation Telemetry Modal */}
      {showReportModal && (
        <Suspense fallback={null}>
          <FeedOperationReportModal
            visible={true}
            onClose={() => setShowReportModal(false)}
            result={lastOperationResult}
            colors={colors}
            isDark={isDark}
          />
        </Suspense>
      )}

      {/* Channel Edit & Typo-Correction Modal */}
      {editingChannel && (
        <Modal
          visible={Boolean(editingChannel)}
          transparent
          animationType="fade"
          onRequestClose={() => setEditingChannel(null)}
        >
          <View style={styles.channelEditOverlay}>
            <View style={[styles.channelEditDialog, { backgroundColor: colors.surface, borderColor: colors.borderSubtle }]}>
              <View style={styles.channelEditHeader}>
                <Ionicons name="pencil" size={18} color={colors.accent} style={{ marginRight: 8 }} />
                <Text style={[styles.channelEditTitle, { color: colors.textPrimary }]}>
                  Kanal bearbeiten
                </Text>
                <TouchableOpacity
                  onPress={() => setEditingChannel(null)}
                  style={{ marginLeft: 'auto', padding: 4 }}
                  accessibilityLabel="Schließen"
                >
                  <Ionicons name="close" size={20} color={colors.textSecondary} />
                </TouchableOpacity>
              </View>

              <Text style={[styles.channelEditLabel, { color: colors.textSecondary }]}>
                Titel / Name des Channels
              </Text>
              <TextInput
                style={[styles.channelEditInput, { backgroundColor: colors.surfaceSecondary, color: colors.textPrimary, borderColor: colors.borderSubtle }]}
                value={editingChannel.title}
                onChangeText={(text) => setEditingChannel(prev => prev ? { ...prev, title: text } : null)}
                placeholder="z. B. Visible Learning"
                placeholderTextColor={colors.textMuted}
              />

              <Text style={[styles.channelEditLabel, { color: colors.textSecondary }]}>
                Handle (z. B. c/visible_learning)
              </Text>
              <TextInput
                style={[styles.channelEditInput, { backgroundColor: colors.surfaceSecondary, color: colors.textPrimary, borderColor: colors.borderSubtle }]}
                value={editingChannel.handle}
                onChangeText={(text) => setEditingChannel(prev => prev ? { ...prev, handle: text } : null)}
                placeholder="c/handle"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
              />

              <Text style={[styles.channelEditLabel, { color: colors.textSecondary }]}>
                Beschreibung / Fokus
              </Text>
              <TextInput
                style={[styles.channelEditInput, { backgroundColor: colors.surfaceSecondary, color: colors.textPrimary, borderColor: colors.borderSubtle, minHeight: 64 }]}
                value={editingChannel.description}
                onChangeText={(text) => setEditingChannel(prev => prev ? { ...prev, description: text } : null)}
                placeholder="Themenschwerpunkt beschreiben…"
                placeholderTextColor={colors.textMuted}
                multiline
              />

              <View style={styles.channelEditActions}>
                <TouchableOpacity
                  onPress={() => setEditingChannel(null)}
                  style={[styles.channelEditCancelBtn, { borderColor: colors.borderSubtle }]}
                >
                  <Text style={[styles.channelEditBtnText, { color: colors.textSecondary }]}>
                    Abbrechen
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={async () => {
                    if (!editingChannel.title.trim()) return;
                    const cleanHandle = normalizeSpaceHandle(editingChannel.handle || editingChannel.title);
                    const updated = await updateSpace(editingChannel.originalHandle, {
                      title: editingChannel.title.trim(),
                      handle: cleanHandle,
                      description: editingChannel.description.trim(),
                      accentColor: editingChannel.accentColor
                    });
                    if (updated) {
                      if (selectedFilter.toLowerCase() === editingChannel.originalHandle.toLowerCase()) {
                        setSelectedFilter(updated.handle);
                      }
                      setSimToast(`✓ Kanal „${updated.title}“ aktualisiert.`);
                      setTimeout(() => setSimToast(null), 3000);
                    }
                    setEditingChannel(null);
                  }}
                  style={[styles.channelEditSaveBtn, { backgroundColor: colors.accent }]}
                >
                  <Text style={[styles.channelEditBtnText, { color: '#FFFFFF', fontWeight: '700' }]}>
                    Speichern
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1
  },
  operationStatusArea: {
    width: '100%',
    maxWidth: 780,
    alignSelf: 'center',
    zIndex: 20
  },
  operationStatusOverlay: {
    width: '100%'
  },
  channelEditOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.md
  },
  channelEditDialog: {
    width: '100%',
    maxWidth: 480,
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.lg,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 8
  },
  channelEditHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: spacing.md
  },
  channelEditTitle: {
    fontSize: 18,
    fontWeight: '700'
  },
  channelEditLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: spacing.sm,
    marginBottom: 4,
    textTransform: 'uppercase',
    letterSpacing: 0.5
  },
  channelEditInput: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14
  },
  channelEditActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: spacing.lg
  },
  channelEditCancelBtn: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 16,
    paddingVertical: 10
  },
  channelEditSaveBtn: {
    borderRadius: radius.md,
    paddingHorizontal: 20,
    paddingVertical: 10
  },
  channelEditBtnText: {
    fontSize: 14
  },
  filterBarContainer: {
    borderBottomWidth: 0.5,
    paddingVertical: spacing.xs
  },
  filterBarInner: {
    width: '100%',
    alignSelf: 'center',
    maxWidth: 780,
    paddingHorizontal: spacing.pageHorizontal
  },
  desktopSpaceCard: {
    borderRadius: radius.md,
    borderWidth: 0.5,
    paddingVertical: 8,
    paddingHorizontal: 8,
    marginBottom: spacing.sm
  },
  filterScroll: {
    gap: 8,
    alignItems: 'center',
    paddingVertical: 2
  },
  spacePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: 0.5
  },
  spacePillText: {
    fontSize: typography.sizes.caption,
    fontWeight: '700'
  },
  scrollContent: {
    paddingHorizontal: spacing.pageHorizontal,
    paddingTop: 18,
    paddingBottom: spacing.xxl
  },
  mainLayoutWrapper: {
    width: '100%',
    alignSelf: 'center',
    maxWidth: 780,
    minHeight: 0
  },
  desktopLayoutWrapper: {
    maxWidth: 1140,
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 0,
    ...(Platform.OS === 'web' ? ({ height: '100%', overflow: 'hidden' } as any) : {}),
    gap: 24
  },
  feedColumn: {
    width: '100%',
    minHeight: 0,
    alignSelf: 'stretch'
  },
  desktopFeedColumn: {
    flex: 1,
    maxWidth: 760,
    minHeight: 0,
    alignSelf: 'stretch'
  },
  desktopSidebarColumn: {
    width: 310,
    minHeight: 0,
    alignSelf: 'stretch',
    flexShrink: 0
  },
  searchNoticeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 0.5,
    marginBottom: spacing.md
  },
  searchNoticeText: {
    fontSize: typography.sizes.caption,
    fontWeight: '600'
  },
  searchNoticeClear: {
    fontSize: typography.sizes.caption,
    fontWeight: '700'
  },
  emptyPocketCard: {
    padding: spacing.xl,
    borderRadius: radius.lg,
    borderWidth: 1,
    alignItems: 'center',
    marginVertical: spacing.xl
  },
  emptyPocketBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: radius.pill,
    marginBottom: spacing.md,
    gap: 6
  },
  emptyPocketBadgeText: {
    fontSize: 12,
    fontWeight: '700'
  },
  emptyTitle: {
    fontSize: typography.sizes.title2,
    fontWeight: '700',
    marginBottom: 6,
    textAlign: 'center'
  },
  emptySubtitle: {
    fontSize: typography.sizes.bodySmall,
    textAlign: 'center',
    marginBottom: spacing.md,
    maxWidth: 520,
    lineHeight: 20
  },
  pocketFeaturesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'center',
    marginVertical: spacing.md
  },
  pocketFeaturePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.md,
    gap: 6
  },
  pocketFeatureEmoji: {
    fontSize: 13
  },
  pocketFeatureText: {
    fontSize: 12,
    fontWeight: '600'
  },
  pocketActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: spacing.sm,
    flexWrap: 'wrap',
    justifyContent: 'center'
  },
  generatePocketButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: radius.pill
  },
  generatePocketButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700'
  },
  resetFilterButton: {
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  resetFilterButtonText: {
    fontSize: 13,
    fontWeight: '600'
  },
  emptyBox: {
    padding: spacing.xl,
    borderRadius: radius.lg,
    borderWidth: 1,
    alignItems: 'center',
    marginVertical: spacing.xl
  },
  emptyButton: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: radius.pill
  },
  emptyButtonText: {
    color: '#FFFFFF',
    fontSize: typography.sizes.caption,
    fontWeight: '600'
  },
  milestoneCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 0.5,
    marginVertical: spacing.md
  },
  milestoneTitle: {
    fontSize: 13,
    fontWeight: '700'
  },
  milestoneSubtitle: {
    fontSize: 11,
    marginTop: 2
  },
  streamDividerCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.lg,
    alignItems: 'center',
    textAlign: 'center',
    marginVertical: spacing.lg
  },
  sparkleIconBox: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 8
  },
  streamDividerTitle: {
    fontSize: 16,
    fontWeight: '800',
    marginBottom: 4
  },
  streamDividerText: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    maxWidth: 480
  },
  bloomCheckpointCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    marginVertical: spacing.sm,
    gap: 10
  },
  bloomCheckpointTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  bloomCheckpointIconBox: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0
  },
  bloomCheckpointText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500'
  },
  bloomCheckpointActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    paddingLeft: 40
  },
  bloomCheckpointPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  bloomCheckpointPillText: {
    fontSize: 12,
    fontWeight: '600'
  },
  loadMoreButton: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 14,
    borderRadius: radius.md,
    borderWidth: 1,
    marginVertical: spacing.md
  },
  loadMoreButtonText: {
    fontSize: typography.sizes.bodySmall,
    fontWeight: '700'
  },
  allReadBanner: {
    padding: spacing.lg,
    borderRadius: radius.md,
    borderWidth: 0.5,
    alignItems: 'center',
    marginVertical: spacing.lg
  },
  allReadTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 4
  },
  allReadSubtitle: {
    fontSize: 12,
    textAlign: 'center',
    maxWidth: 420
  },
  feedModeSwitcherWrapper: {
    borderRadius: radius.md,
    borderWidth: 1,
    marginBottom: spacing.md,
    overflow: 'hidden'
  },
  feedModeSwitcher: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 4,
    gap: 4
  },
  feedModeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: 'transparent'
  },
  feedModeText: {
    fontSize: 13
  },
  livePulseDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#10B981',
    marginRight: 6
  },
  liveGreenDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#10B981',
    marginRight: 8
  },
  modeSectionContainer: {
    gap: spacing.md,
    marginBottom: spacing.xl
  },
  liveNewsSubBar: {
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: spacing.sm
  },
  liveNewsTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8
  },
  liveNewsTitleRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  liveNewsTitle: {
    fontSize: 14,
    fontWeight: '700'
  },
  liveNewsLastUpdatedText: {
    fontSize: 11,
    marginLeft: 6
  },
  hubRefreshBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  hubRefreshBtnText: {
    fontSize: 12,
    fontWeight: '700'
  },
  historyHeaderCard: {
    padding: spacing.lg,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: spacing.xs
  },
  historyTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8
  },
  historyTitleRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  historyMainTitle: {
    fontSize: 16,
    fontWeight: '700'
  },
  historyActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  historySortBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  historySortBtnText: {
    fontSize: 12,
    fontWeight: '600'
  },
  historyClearBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  historyClearBtnText: {
    fontSize: 12,
    fontWeight: '600'
  },
  historySubText: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 4
  },
  historyItemWrapper: {
    marginBottom: spacing.sm
  },
  historyItemBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    marginBottom: 6,
    marginLeft: 4
  },
  historyItemBadgeText: {
    fontSize: 11,
    fontWeight: '600'
  },
  hubSettingsBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  hubSettingsBtnText: {
    fontSize: 12,
    fontWeight: '600'
  },
  liveNewsCategoriesScroll: {
    flexDirection: 'row',
    marginTop: 4
  },
  liveNewsCategoryChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1,
    marginRight: 8
  },
  liveNewsCategoryText: {
    fontSize: 12,
    fontWeight: '600'
  },
  loadingBox: {
    padding: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    gap: spacing.sm
  },
  loadingText: {
    fontSize: 13,
    fontWeight: '500'
  },
  loadMoreLiveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: radius.md,
    borderWidth: 1,
    marginTop: spacing.xs
  },
  loadMoreLiveText: {
    fontSize: 14,
    fontWeight: '700'
  },
  classicsNoticeCard: {
    padding: spacing.lg,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: spacing.xs
  },
  classicsNoticeHeader: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  classicsNoticeTitle: {
    fontSize: 16,
    fontWeight: '700'
  },
  classicsNoticeDesc: {
    fontSize: 13,
    lineHeight: 19
  },
  editionsContainer: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.md,
    marginBottom: spacing.sm
  },
  editionsHeaderRow: {
    marginBottom: spacing.sm
  },
  editionsTitle: {
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: -0.2
  },
  editionsSubtitle: {
    fontSize: 12,
    marginTop: 2
  },
  editionsPillsRow: {
    flexDirection: 'row',
    gap: 8
  },
  editionPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 8,
    borderRadius: radius.sm,
    borderWidth: 1,
    gap: 5
  },
  editionPillIcon: {
    fontSize: 14
  },
  editionPillText: {
    fontSize: 12
  },
  currentEditionDot: {
    width: 5,
    height: 5,
    borderRadius: 3
  },
  weatherCard: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.md,
    marginBottom: spacing.sm
  },
  weatherMainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  weatherLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1
  },
  weatherEmoji: {
    fontSize: 26
  },
  weatherTemp: {
    fontSize: 18,
    fontWeight: '800'
  },
  weatherCity: {
    fontSize: 13,
    marginLeft: 6
  },
  weatherDesc: {
    fontSize: 12,
    marginTop: 2
  },
  weatherSourceTag: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  weatherSourceText: {
    fontSize: 11
  },
  devSimRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingTop: 8,
    marginTop: 8,
    borderTopWidth: 0.5
  },
  devSimDateText: {
    fontSize: 11,
    fontWeight: '600'
  },
  devSimPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 0.5
  },
  devSimPillText: {
    fontSize: 10
  },
  simToastContainer: {
    position: 'absolute',
    top: 12,
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: radius.pill,
    zIndex: 999
  },
  simToastText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700'
  },
  subchannelTuningHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    marginBottom: 10
  },
  subchannelTuningTitle: {
    fontSize: 13,
    fontWeight: '700'
  },
  tuningBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  tuningBtnText: {
    fontSize: 11
  },
  emptyActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: radius.md
  },
  snapshotSyncBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: 1,
    marginBottom: spacing.sm,
    alignSelf: 'center'
  },
  snapshotSyncText: {
    fontSize: 12,
    fontWeight: '600'
  },
  newsSearchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.md,
    borderWidth: 1,
    marginTop: 4
  },
  newsSearchInput: {
    flex: 1,
    fontSize: 12,
    padding: 0
  },
  finiteEndingCard: {
    padding: 20,
    borderRadius: radius.lg,
    borderWidth: 1,
    marginTop: 16,
    marginBottom: 24,
    gap: 16
  },
  finiteEndingHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14
  },
  finiteEndingIconBox: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center'
  },
  finiteEndingTitle: {
    fontSize: 17,
    fontWeight: '700',
    marginBottom: 4
  },
  finiteEndingSubtitle: {
    fontSize: 13,
    lineHeight: 18
  },
  finiteEndingActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 10
  },
  finiteEndingBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.md,
    borderWidth: 1
  },
  finiteEndingBtnText: {
    fontSize: 13
  },
  curatedSelectionBanner: {
    padding: 16,
    borderRadius: radius.lg,
    borderWidth: 1,
    marginBottom: 16
  },
  curatedSelectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 12
  },
  curatedSelectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    marginBottom: 2
  },
  curatedSelectionSubtitle: {
    fontSize: 12
  },
  curatedSelectionExitButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: 1
  },
  curatedSelectionExitText: {
    fontSize: 12,
    fontWeight: '600'
  }
});

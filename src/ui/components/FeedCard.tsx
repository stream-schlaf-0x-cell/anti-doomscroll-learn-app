import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  View,
  ViewStyle,
  Text,
  StyleSheet,
  TouchableOpacity,
  Image,
  Modal,
  ScrollView,
  Platform,
  ActivityIndicator
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ScoredFeedItem, areFeedCardPropsEqual, formatPersonalVoteLabel } from '../../core/domain/ranking';
import {
  formatVerifiedProvenanceLabel,
  ReadingInteraction,
  TOPIC_SPACE_MAP,
  TopicTag
} from '../../core/domain/types';
import {
  getCardRenderableText,
  stripSyntheticFillerSentences,
  generateReliableCardTakeaways,
  ReliableCardTakeawaysResult
} from '../../core/enrichment/batchEnricher';
import {
  buildYouTubeNoCookieEmbedUrl,
  extractInlineYoutubeVideoId,
  getActiveInlineVideoKey,
  setActiveInlineVideoKey,
  subscribeActiveInlineVideo
} from '../../core/utils/inlineVideoBus';
import { useAppActions } from '../../core/context/AppContext';
import { getThemeColors, ThemePalette, typography, radius, spacing } from '../theme';
import { stripLeadingTitleDuplicate } from '../../core/utils/textUtils';
import { MusicTrackCard } from './MusicTrackCard';
import { CURATED_SOUND_MASTERS, MusicTrackItem } from '../../core/music/musicRecommendationService';
import {
  optimizeImageUrl,
  upgradeImageResolutionUrl,
  assessEditorialImage,
  isTrustedMuseumOrArtDomain,
  isLikelyBannerOrLogoUrl,
  extractLoadedImageDimensions,
  isLowResolutionEditorialImage
} from '../../core/utils/imageQuality';
import { SubchannelBadge } from './SubchannelBadge';
import { formatRelativeTime } from '../../core/feed/feedPresentation';
import { hivemindLearningService } from '../../core/learning/hivemindLearningService';
import { QuizCheckpointCard } from './QuizCheckpointCard';
import { openExternalInBrowser } from '../../core/utils/externalBrowser';
import { RecursiveLearningEngine } from '../../core/recommendations/recursiveLearningEngine';

export { areFeedCardPropsEqual, formatPersonalVoteLabel, stripLeadingTitleDuplicate, formatRelativeTime };

const ESCALATION_VISUAL_THEMES: Record<1 | 2 | 3 | 4, {
  bg: string;
  border: string;
  accent: string;
  glowBg: string;
  icon: string;
  badgeText: string;
  energyTitle: string;
}> = {
  1: {
    bg: '#141833',
    border: '#6366F1',
    accent: '#818CF8',
    glowBg: 'rgba(99, 102, 241, 0.22)',
    icon: 'sparkles-outline',
    badgeText: 'Stufe 1',
    energyTitle: 'Indigo-Funke'
  },
  2: {
    bg: '#092B3A',
    border: '#06B6D4',
    accent: '#22D3EE',
    glowBg: 'rgba(6, 182, 212, 0.24)',
    icon: 'git-network-outline',
    badgeText: 'Stufe 2',
    energyTitle: 'Cyan-Synapse'
  },
  3: {
    bg: '#2A1048',
    border: '#A855F7',
    accent: '#C084FC',
    glowBg: 'rgba(168, 85, 247, 0.26)',
    icon: 'planet-outline',
    badgeText: 'Stufe 3',
    energyTitle: 'Violett-Kortex'
  },
  4: {
    bg: '#3B1A06',
    border: '#F59E0B',
    accent: '#FBBF24',
    glowBg: 'rgba(245, 158, 11, 0.30)',
    icon: 'sunny',
    badgeText: 'Stufe 4',
    energyTitle: 'Supernova-Erwachen'
  }
};

export interface FeedCardProps {
  item: ScoredFeedItem;
  interaction?: ReadingInteraction;
  isDark?: boolean;
  palette?: ThemePalette;
  enableSoundGrounding?: boolean;
  enableWhyThis?: boolean;
  isHero?: boolean;
  isEagerImage?: boolean;
  isFocused?: boolean;
  isExpanded?: boolean;
  cardIndex?: number;
  enableQuickTakeaways?: boolean;
  cardWidth?: number;
  viewportWidth?: number;
  onToggleKurzCheck?(itemId?: string): void;
  onInvestigateTopic?: (topicOrSpace: TopicTag | string) => void;
  onDismissItem?: (item: ScoredFeedItem) => void;
  onOpenHivemindTrack?: (trackId: string) => void;
  onCompleteHivemindStep?: (trackId: string, itemId: string) => void;
  hivemindTrackProgressPercent?: number;
  hivemindProgressPercent?: number;
  isHivemindStepCompleted?: boolean;
  isCompletedHivemindStep?: boolean;
}

const WEB_CARD_CONTAINMENT_IMAGE_STYLE: ViewStyle | undefined =
  Platform.OS === 'web'
    ? ({
        contain: 'layout style'
      } as unknown as ViewStyle)
    : undefined;

const WEB_CARD_CONTAINMENT_TEXT_STYLE: ViewStyle | undefined =
  Platform.OS === 'web'
    ? ({
        contain: 'layout style'
      } as unknown as ViewStyle)
    : undefined;

interface TasteFeedbackBannerState {
  kind: 'up' | 'down';
  label: string;
  domain?: string;
  muted?: boolean;
}

function resolveSourceDomainToMute(item: ScoredFeedItem, fallbackPublisher: string): string {
  const direct = (item.sourceDomain || '').toLowerCase().replace(/^www\./, '').trim();
  if (direct && direct.includes('.')) return direct;
  const rawUrl = item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '';
  if (rawUrl) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '').trim();
      if (host) return host;
    } catch {
      // Fallback below
    }
  }
  if (direct) return direct;
  return fallbackPublisher.toLowerCase().replace(/^www\./, '').trim();
}

export function formatHonestTimeLabel(item: ScoredFeedItem): string {
  if (item.publicationDateReliable === false || item.format === 'art_showcase' || item.format === 'meme' || item.space === 'c/memes') {
    if (item.historicalYearOrEra) return item.historicalYearOrEra;
    if (item.artMeta?.year) return `Werk · ${item.artMeta.year}`;
    if (item.format === 'art_showcase') return 'Meisterwerk';
    if (item.format === 'meme' || item.space === 'c/memes') return 'Klassiker';
    if (item.firstSeenAt) {
      try {
        return `In Atmen seit ${new Date(item.firstSeenAt).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })}`;
      } catch {
        return 'Zeitlos';
      }
    }
    return 'Zeitlos';
  }
  return formatRelativeTime(item.publishedAt);
}

export function formatCuratedLabel(curatedAt?: string): string {
  if (!curatedAt) return 'Frisch kuratiert';
  try {
    const diffMs = Date.now() - new Date(curatedAt).getTime();
    if (diffMs < 0 || diffMs < 1000 * 60 * 2) return 'Frisch kuratiert · gerade eben';
    const diffMinutes = Math.floor(diffMs / (1000 * 60));
    if (diffMinutes < 60) return `Kuratiert vor ${diffMinutes} Min.`;
    const diffHours = Math.floor(diffMinutes / 60);
    if (diffHours < 24) return `Kuratiert vor ${diffHours} Std.`;
    return `Kuratiert am ${new Date(curatedAt).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })}`;
  } catch {
    return 'Frisch kuratiert';
  }
}

function isAuthenticCardImage(item: ScoredFeedItem): boolean {
  if (!item.imageUrl || item.imageUrl.trim().length === 0) return false;
  if (item.hasAuthenticImage === false) return false;
  // Never treat generic Unsplash stock placeholders as authentic article images
  if (item.imageUrl.includes('images.unsplash.com')) return false;
  return true;
}

const FeedCardInner: React.FC<FeedCardProps> = ({
  item,
  interaction: propInteraction,
  isDark = false,
  palette = 'tidalglass',
  enableSoundGrounding = true,
  enableWhyThis = false,
  isHero = false,
  isEagerImage = false,
  isFocused = false,
  isExpanded = false,
  cardIndex,
  enableQuickTakeaways = true,
  cardWidth,
  viewportWidth,
  onToggleKurzCheck,
  onInvestigateTopic,
  onDismissItem,
  onOpenHivemindTrack,
  onCompleteHivemindStep,
  hivemindTrackProgressPercent,
  hivemindProgressPercent,
  isHivemindStepCompleted,
  isCompletedHivemindStep
}) => {
  const resolvedTrackProgress = hivemindTrackProgressPercent ?? hivemindProgressPercent;
  const resolvedStepCompleted = isHivemindStepCompleted ?? isCompletedHivemindStep;
  const effectiveViewportWidth = viewportWidth ?? 1024;
  const cardInnerWidth = Math.max(
    220,
    (cardWidth ?? Math.min(effectiveViewportWidth - 36, 740)) - (isHero ? spacing.xl * 2 : spacing.lg * 2)
  );
  const colors = useMemo(() => getThemeColors(isDark ? 'dark' : 'light', palette), [isDark, palette]);
  const {
    toggleSaveItem,
    openArticle,
    voteItem,
    openWhyModal,
    dismissItem,
    scheduleCloudSyncPush
  } = useAppActions();

  const [imageError, setImageError] = useState(false);
  const [useContainedFallbackFit, setUseContainedFallbackFit] = useState(false);
  const [usedFallbackUrl, setUsedFallbackUrl] = useState(false);
  const [showImageLightbox, setShowImageLightbox] = useState(false);
  const [showSimulatedReplies, setShowSimulatedReplies] = useState(false);
  const [localTakeawaysExpanded, setLocalTakeawaysExpanded] = useState<boolean>(Boolean(isExpanded));
  const [takeawaysResult, setTakeawaysResult] = useState<ReliableCardTakeawaysResult | null>(null);
  const [isLoadingTakeaways, setIsLoadingTakeaways] = useState<boolean>(false);
  const [showCommunityHighlights, setShowCommunityHighlights] = useState<boolean>(false);
  const [markedHivemindDone, setMarkedHivemindDone] = useState<boolean>(Boolean(resolvedStepCompleted));
  const [dynamicTrackProgress, setDynamicTrackProgress] = useState<number | undefined>(resolvedTrackProgress);
  const [tasteFeedbackBanner, setTasteFeedbackBanner] = useState<TasteFeedbackBannerState | null>(null);
  const tasteFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTasteFeedbackBanner = useCallback(() => {
    if (tasteFeedbackTimerRef.current !== null) {
      clearTimeout(tasteFeedbackTimerRef.current);
      tasteFeedbackTimerRef.current = null;
    }
    setTasteFeedbackBanner(null);
  }, []);

  const showTasteFeedbackBanner = useCallback(
    (banner: TasteFeedbackBannerState, durationMs: number) => {
      if (tasteFeedbackTimerRef.current !== null) {
        clearTimeout(tasteFeedbackTimerRef.current);
      }
      setTasteFeedbackBanner(banner);
      tasteFeedbackTimerRef.current = setTimeout(() => {
        tasteFeedbackTimerRef.current = null;
        setTasteFeedbackBanner(null);
      }, durationMs);
    },
    []
  );

  useEffect(() => {
    clearTasteFeedbackBanner();
  }, [item.id, clearTasteFeedbackBanner]);

  useEffect(() => {
    return () => {
      if (tasteFeedbackTimerRef.current !== null) {
        clearTimeout(tasteFeedbackTimerRef.current);
        tasteFeedbackTimerRef.current = null;
      }
    };
  }, []);

  const hivemindTrackId = item.hivemindMeta?.trackId || item.memeMeta?.trackId;
  const hivemindTrackTitle = item.hivemindMeta?.trackTitle || item.sourceBroadcasterName?.replace(/^Lernpfad:\s*/i, '') || 'Lernpfad';
  const hivemindStepIndex = item.hivemindMeta?.stepIndex || item.memeMeta?.stepIndex || 1;
  const hivemindTotalSteps = item.hivemindMeta?.totalSteps || item.memeMeta?.totalSteps || 12;
  const hivemindArchetype = item.hivemindMeta?.cardArchetype || item.memeMeta?.cardArchetype;
  const escalationStages = item.hivemindMeta?.escalationStages || item.memeMeta?.escalationStages;
  const simulatedReplies = item.hivemindMeta?.simulatedReplies || item.memeMeta?.simulatedReplies;

  useEffect(() => {
    setMarkedHivemindDone(Boolean(resolvedStepCompleted));
  }, [resolvedStepCompleted, item.id]);

  useEffect(() => {
    setDynamicTrackProgress(resolvedTrackProgress);
  }, [resolvedTrackProgress]);

  const handleMarkHivemindCompleted = async () => {
    if (!hivemindTrackId) return;
    setMarkedHivemindDone(true);
    if (onCompleteHivemindStep) {
      onCompleteHivemindStep(hivemindTrackId, item.id);
    }
    const updatedTrack = await hivemindLearningService.markItemCompleted(hivemindTrackId, item.id);
    if (updatedTrack) {
      setDynamicTrackProgress(updatedTrack.progressPercent);
    }
    scheduleCloudSyncPush();
  };

  useEffect(() => {
    setImageError(false);
    setUseContainedFallbackFit(false);
    setUsedFallbackUrl(false);
  }, [item.imageUrl, item.artMeta?.highResImageUrl, item.id]);

  const cardTakeawaysCount = item.cardTakeaways?.length ?? 0;

  useEffect(() => {
    setLocalTakeawaysExpanded(Boolean(isExpanded));
  }, [item.id, isExpanded]);

  useEffect(() => {
    setShowCommunityHighlights(false);
  }, [item.id]);

  useEffect(() => {
    setTakeawaysResult(null);
    setIsLoadingTakeaways(false);
  }, [item.id, cardTakeawaysCount]);

  const isQuickTakeawaysExpanded =
    enableQuickTakeaways && (onToggleKurzCheck ? Boolean(isExpanded) : localTakeawaysExpanded);

  useEffect(() => {
    if (!isQuickTakeawaysExpanded || takeawaysResult) return;

    let isMounted = true;
    const hasImmediateTakeaways =
      Array.isArray(item.cardTakeaways) && item.cardTakeaways.length >= 2;
    if (!hasImmediateTakeaways) {
      setIsLoadingTakeaways(true);
    }

    void generateReliableCardTakeaways(item)
      .then((result) => {
        if (!isMounted) return;
        setTakeawaysResult(result);
        setIsLoadingTakeaways(false);
      })
      .catch(() => {
        if (!isMounted) return;
        setTakeawaysResult({
          points: [],
          source: 'insufficient',
          notice:
            'Für diesen Beitrag liegt nur eine kurze Vorschau vor — öffne den Artikel für mehr Tiefe.'
        });
        setIsLoadingTakeaways(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isQuickTakeawaysExpanded, item, takeawaysResult]);

  const handleToggleQuickTakeaways = () => {
    if (onToggleKurzCheck) {
      onToggleKurzCheck(item.id);
    } else {
      setLocalTakeawaysExpanded(prev => !prev);
    }
    RecursiveLearningEngine.recordAttentionEngagement(item);
  };

  // Web Escape key listener to exit fullscreen lightbox effortlessly
  useEffect(() => {
    if (!showImageLightbox || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowImageLightbox(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showImageLightbox]);

  const originalUrl = item.canonicalUrl || item.sourceReferences[0]?.originalUrl;

  // Detect YouTube video ID for inline Click-to-Play facade (0 iframe cost until clicked)
  const youtubeVideoId = useMemo(() => {
    const metaId = item.youtubeMeta?.videoId;
    if (metaId && /^[a-zA-Z0-9_-]{11}$/.test(metaId.trim())) {
      return metaId.trim();
    }
    const isYtCard =
      item.format === 'youtube_gem' ||
      item.space === 'c/youtube' ||
      item.primaryTopic === 'youtube_gems' ||
      Boolean(item.youtubeMeta);
    if (!isYtCard) return null;
    return extractInlineYoutubeVideoId(originalUrl);
  }, [item.youtubeMeta, item.format, item.space, item.primaryTopic, originalUrl]);

  const isYoutubeVideoCard = Boolean(youtubeVideoId);

  const [isPlayingInlineVideo, setIsPlayingInlineVideo] = useState<boolean>(
    () => Boolean(youtubeVideoId) && getActiveInlineVideoKey() === item.id
  );

  useEffect(() => {
    if (!youtubeVideoId) {
      setIsPlayingInlineVideo(false);
      return;
    }
    setIsPlayingInlineVideo(getActiveInlineVideoKey() === item.id);
    const unsubscribe = subscribeActiveInlineVideo((activeKey) => {
      setIsPlayingInlineVideo(activeKey === item.id);
    });
    return () => {
      unsubscribe();
      if (getActiveInlineVideoKey() === item.id) {
        setActiveInlineVideoKey(null);
      }
    };
  }, [item.id, youtubeVideoId]);

  useEffect(() => {
    if (!isYoutubeVideoCard || !isPlayingInlineVideo) return;
    const timer = setTimeout(() => {
      RecursiveLearningEngine.recordReadingDwell(item, 25);
    }, 20_000);
    return () => clearTimeout(timer);
  }, [isYoutubeVideoCard, isPlayingInlineVideo, item]);

  const handlePlayYoutubeInline = () => {
    if (!youtubeVideoId) {
      handleCardPress();
      return;
    }
    if (Platform.OS === 'web') {
      setActiveInlineVideoKey(item.id);
    } else if (originalUrl) {
      openExternalInBrowser(originalUrl);
    } else {
      handleCardPress();
    }
  };

  const handleCloseInlineVideo = () => {
    if (getActiveInlineVideoKey() === item.id) {
      setActiveInlineVideoKey(null);
    }
    setIsPlayingInlineVideo(false);
  };

  // Curated listening tip only on evergreen/vault sound cards — never glued onto live news
  // (e.g. a Yamaha VOCALOID product update must not get a Ram Dass meditation track attached).
  const matchedMusicTrack: MusicTrackItem | undefined =
    item.primaryTopic === 'sound_synthesis' && item.contentOrigin !== 'live_ingested' && !item.id.startsWith('live-')
      ? CURATED_SOUND_MASTERS[
          Math.abs(item.id.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0)) %
            CURATED_SOUND_MASTERS.length
        ]
      : undefined;

  const handleOpenOriginalSource = () => {
    if (!originalUrl) return;
    openExternalInBrowser(originalUrl);
  };

  const interaction = propInteraction;
  const isSaved = interaction?.saved ?? false;
  const progress = interaction?.progressPercent ?? 0;
  const isCompleted = interaction?.completedAt !== undefined || progress >= 95;
  const voteScore = interaction?.voteScore ?? 0;

  // Space metadata (colorful Reddit-like community identity)
  const spaceMeta = TOPIC_SPACE_MAP[item.primaryTopic as TopicTag];
  const spaceName = item.space || spaceMeta?.space || `c/${item.primaryTopic}`;
  const spaceColor = spaceMeta?.color || colors.accent;

  const rawPublisherName =
    item.sourceBroadcasterName ||
    item.sourceReferences[0]?.publisher ||
    item.sourceReferences[0]?.author ||
    'Fachquelle';
  const publisherName = rawPublisherName.replace(/^www\./i, '');
  const timeAgo = formatHonestTimeLabel(item);
  const provenanceLabel = formatVerifiedProvenanceLabel(item);

  const displayFeedText = useMemo(() => {
    const raw = getCardRenderableText(item);
    return stripLeadingTitleDuplicate(raw, item.title);
  }, [item]);

  // Determine whether this card is a 20-second quick card (readable in full right on the card)
  const isMemeCard = item.format === 'meme' || item.space === 'c/memes' || item.primaryTopic === 'memes_satire' || Boolean(item.memeMeta);
  const isTrustedArtImage = isTrustedMuseumOrArtDomain(item.artMeta?.highResImageUrl || item.imageUrl);
  const isArtCard =
    !isMemeCard &&
    (item.format === 'art_showcase' ||
      item.sourceTrustLevel === 'museum_collection' ||
      Boolean(item.artMeta) ||
      isTrustedArtImage);
  const isQuick20sCard =
    !isArtCard &&
    (isMemeCard ||
      item.format === 'concise_insight' ||
      (item.wordCount !== undefined && item.wordCount <= 95) ||
      (displayFeedText.length <= 420 && (item.articleBody || displayFeedText).length <= 460));

  const editorialAssessment = useMemo(() => {
    return assessEditorialImage(item.imageUrl, {
      format: item.format,
      title: item.title,
      isMeme: isMemeCard
    });
  }, [item.imageUrl, item.format, item.title, isMemeCard]);

  const rawArtUri = item.artMeta?.highResImageUrl || item.imageUrl || '';
  const rawItemUri = item.imageUrl || '';
  const upgradedItemUri = useMemo(() => {
    if (!rawItemUri) return undefined;
    return isMemeCard ? optimizeImageUrl(rawItemUri, 800) : upgradeImageResolutionUrl(rawItemUri, 800);
  }, [rawItemUri, isMemeCard]);

  const hasArtVisualSlot = isArtCard && Boolean(rawArtUri);

  const showAuthenticImage =
    !isArtCard &&
    isAuthenticCardImage(item) &&
    editorialAssessment.isValid &&
    !isLikelyBannerOrLogoUrl(item.imageUrl, publisherName, isMemeCard) &&
    Boolean(upgradedItemUri);

  const activeVisualUri = hasArtVisualSlot
    ? (usedFallbackUrl ? rawArtUri : (optimizeImageUrl(rawArtUri, 800) || rawArtUri))
    : showAuthenticImage
    ? (usedFallbackUrl ? rawItemUri : (upgradedItemUri || rawItemUri))
    : '';

  const lightboxVisualUri = useMemo(() => {
    if (!showImageLightbox || !activeVisualUri) return activeVisualUri;
    if (usedFallbackUrl) return isArtCard ? rawArtUri : rawItemUri;
    if (isArtCard) {
      return optimizeImageUrl(rawArtUri, 1600) || activeVisualUri;
    }
    return isMemeCard
      ? (optimizeImageUrl(rawItemUri, 1200) || activeVisualUri)
      : (upgradeImageResolutionUrl(rawItemUri, 1200) || activeVisualUri);
  }, [showImageLightbox, activeVisualUri, usedFallbackUrl, isArtCard, isMemeCard, rawArtUri, rawItemUri]);

  // Frame-1 deterministic visual slot presence: never flips to false on image error so
  // image container height, subtitle visibility, and body line clamping stay 100% height-stable.
  const hasValidImage = hasArtVisualSlot || showAuthenticImage;

  const handleImageError = () => {
    const rawUri = isArtCard ? rawArtUri : rawItemUri;
    if (!usedFallbackUrl && rawUri && activeVisualUri !== rawUri) {
      setUsedFallbackUrl(true);
    } else {
      setImageError(true);
    }
  };

  const handleLoadedImageDimensions = (loadedW: number, loadedH: number) => {
    if (!(loadedW > 0) || !(loadedH > 0)) return;
    if (!isMemeCard && !isArtCard) {
      const ratio = loadedW / loadedH;
      if (
        !isYoutubeVideoCard &&
        !isTrustedArtImage &&
        (isLowResolutionEditorialImage(loadedW, loadedH) || ratio > 2.45)
      ) {
        setUseContainedFallbackFit(true);
      }
      return;
    }
  };

  const isStandardEditorialImage = !isMemeCard && !isArtCard && !isYoutubeVideoCard;

  // 100% fixed stage heights from frame 1 across every card visual type (0px post-load reflow)
  const imageFrameHeight = isYoutubeVideoCard
    ? Math.round(cardInnerWidth / (16 / 9))
    : isStandardEditorialImage
    ? Math.round(Math.min(340, cardInnerWidth / 1.6))
    : isArtCard
    ? Math.round(Math.min(420, cardInnerWidth / (4 / 3)))
    : Math.round(Math.min(380, cardInnerWidth / (4 / 3)));

  const standardImageFitMode: 'contain' | 'cover' = isYoutubeVideoCard
    ? 'cover'
    : isMemeCard || useContainedFallbackFit
    ? 'contain'
    : 'cover';

  const standardImageObjectPosition =
    isYoutubeVideoCard || isMemeCard || useContainedFallbackFit
      ? '50% 50%'
      : editorialAssessment.objectPosition || '50% 18%';

  // Hide boilerplate feedText when it merely repeats HN metadata or comic alt-text punchline
  const shouldShowBodyText = Boolean(displayFeedText);

  // Defensive check: hide subtitle if feedText, title, CSS/digest gibberish, or redundant on image cards
  const isSubtitleRedundant = useMemo(() => {
    if (!item.subtitle) return true;
    const rawSub = item.subtitle.trim();
    const cleanSub = rawSub.replace(/[.…\s]+$/, '').trim().toLowerCase();
    if (cleanSub.length < 15) return true;
    if (isYoutubeVideoCard && /^youtube\s+video-?essay\b/i.test(rawSub)) {
      return true;
    }
    if (
      /\.bh__|{\s*[^}]*:|padding\s*:|background-color\s*:|border\s*:\s*\d+px|in today'?s newsletter/i.test(
        rawSub
      )
    ) {
      return true;
    }
    if (cleanSub.includes('hn-punkte') || cleanSub.includes('hacker news') || cleanSub.includes('redaktion')) {
      return true;
    }
    if (hasValidImage && shouldShowBodyText) return true;
    const cleanTitle = (item.title || '').trim().toLowerCase();
    if (
      cleanTitle.includes(cleanSub.slice(0, Math.min(24, cleanSub.length))) ||
      cleanSub.startsWith(cleanTitle.slice(0, Math.min(24, cleanTitle.length)))
    ) {
      return true;
    }
    if (!displayFeedText) return false;
    const cleanFeed = displayFeedText.trim().toLowerCase();
    const prefixLen = Math.min(36, cleanSub.length);
    return cleanFeed.startsWith(cleanSub.slice(0, prefixLen));
  }, [item.subtitle, item.title, displayFeedText, hasValidImage, shouldShowBodyText, isYoutubeVideoCard]);

  // Essence + Key Takeaway Highlight: Distinct, complete-sentence keyInsight that adds value
  const distinctKeyInsight = useMemo(() => {
    if (!item.keyInsight || typeof item.keyInsight !== 'string') return null;
    if (
      /\b(techpresso|tldr|ben'?s\s*bites|bens-bites|rundown\s*ai|import\s*ai)\b/i.test(
        `${item.id} ${publisherName}`
      )
    ) {
      return null;
    }
    const cleanKey = stripSyntheticFillerSentences(item.keyInsight).trim();
    if (cleanKey.length < 40 || cleanKey.length > 220) return null;
    if (/(\.\.\.|…)$/.test(cleanKey) || !/[.!?»)"]$/.test(cleanKey)) return null;
    if (/^[\u{1F300}-\u{1FAFF}]/u.test(cleanKey)) return null;
    if (
      /\.bh__|{\s*[^}]*:|padding\s*:|background-color\s*:|in today'?s newsletter/i.test(cleanKey) ||
      /^(Begutachtete\s+Open-Access-Studie|Open-Access-Forschungsarbeit|Peer-Reviewed\s+(Open-Access|Study)|Aus\s+(der\s+)?Zeitschrift\b|Originalbeitrag\s+(veröffentlicht\s+)?bei)/i.test(
        cleanKey
      ) ||
      /—\s*Quell-Fundstück im Bereich|&(?:copy|amp|nbsp|quot);|^©/i.test(cleanKey)
    ) {
      return null;
    }
    const normKey = cleanKey.toLowerCase();
    const normTitle = (item.title || '').toLowerCase();
    const normFeed = (displayFeedText || '').toLowerCase();
    if (normTitle.includes(normKey) || normKey.includes(normTitle)) return null;
    if (normFeed.includes(normKey) || (normKey.length > 25 && normFeed.slice(0, 80).includes(normKey.slice(0, 30)))) return null;
    return cleanKey;
  }, [item.id, item.keyInsight, item.title, displayFeedText, publisherName]);

  const handleCardPress = () => {
    void openArticle(item.id, item);
  };

  const handleUpvote = () => {
    if (voteScore === 1) {
      void voteItem(item.id, 'clear');
      clearTasteFeedbackBanner();
    } else {
      void voteItem(item.id, 'up');
      showTasteFeedbackBanner(
        {
          kind: 'up',
          label: `✓ Gemerkt · Mehr von ${publisherName} & ${spaceName}`
        },
        4000
      );
    }
  };

  const handleDownvote = () => {
    if (voteScore === -1) {
      void voteItem(item.id, 'clear');
      clearTasteFeedbackBanner();
    } else {
      void voteItem(item.id, 'down');
      const domainToMute = resolveSourceDomainToMute(item, publisherName);
      showTasteFeedbackBanner(
        {
          kind: 'down',
          label: 'Weniger davon',
          domain: domainToMute,
          muted: false
        },
        6000
      );
    }
  };

  const handleMuteSource = async () => {
    const domainToMute = tasteFeedbackBanner?.domain || resolveSourceDomainToMute(item, publisherName);
    if (domainToMute) {
      try {
        await RecursiveLearningEngine.muteSourceDomain(domainToMute);
      } catch {
        // Non-fatal: still confirm and dismiss locally
      }
    }
    showTasteFeedbackBanner(
      {
        kind: 'down',
        label: `${publisherName} stummgeschaltet`,
        domain: domainToMute,
        muted: true
      },
      3500
    );
    onDismissItem?.(item);
  };

  // Single compact badge only when meaningful (never duplicate "Originalauszug" + "RSS-Originalauszug")
  const compactBadge = useMemo(() => {
    if (item.aiAssisted) {
      return { label: 'KI', icon: 'sparkles-outline' as const, color: '#10B981', bg: 'rgba(16, 185, 129, 0.12)' };
    }
    if (item.sourceTrustLevel === 'peer_reviewed') {
      return { label: 'Studie', icon: 'flask-outline' as const, color: '#3B82F6', bg: 'rgba(59, 130, 246, 0.10)' };
    }
    if (item.sourceTrustLevel === 'museum_collection') {
      return { label: 'Museum', icon: 'library-outline' as const, color: '#D97706', bg: 'rgba(245, 158, 11, 0.12)' };
    }
    return null;
  }, [item.aiAssisted, item.sourceTrustLevel]);

  const realCommunityHighlights =
    Array.isArray(item.communityHighlights) && item.communityHighlights.length > 0
      ? item.communityHighlights.slice(0, 3)
      : null;

  const communityHighlightsChipLabel = realCommunityHighlights
    ? `${item.externalCommunityScore?.platform || realCommunityHighlights[0].platform}${
        item.externalCommunityScore?.points ? ` · ${item.externalCommunityScore.points} Punkte` : ''
      } · ${item.communityHighlights!.length} Top-Kommentare`
    : '';

  return (
    <View
      testID={`feed-card-${item.id}`}
      style={[
        styles.card,
        {
          backgroundColor: isHero ? colors.cardHighlight : colors.surface,
          borderColor: isFocused ? colors.accent : colors.borderSubtle
        },
        isHero && styles.heroCard,
        hasValidImage
          ? WEB_CARD_CONTAINMENT_IMAGE_STYLE
          : WEB_CARD_CONTAINMENT_TEXT_STYLE
      ]}
    >
      {/* 1. SINGLE-LINE REDDIT HEADER: [c/space] (flexShrink: 0) • Publisher • Time */}
      <View style={styles.topHeaderRow}>
        <View style={styles.topLeftMeta}>
          <SubchannelBadge
            space={spaceName}
            primaryTopic={item.primaryTopic as TopicTag}
            accentColor={item.space ? undefined : spaceColor}
            onPress={() => onInvestigateTopic && onInvestigateTopic(spaceName)}
          />

          {!hivemindTrackId && (
            <>
              <Text style={[styles.dotSeparator, { color: colors.textMuted }]}>•</Text>
              <Text style={[styles.publisherText, { color: colors.textPrimary }]} numberOfLines={1}>
                {publisherName}
              </Text>
            </>
          )}
          <Text style={[styles.dotSeparator, { color: colors.textMuted }]}>•</Text>
          <Text style={[styles.timeText, { color: colors.textMuted }]} numberOfLines={1}>
            {timeAgo}
            {!isQuick20sCard && item.estimatedReadingMinutes > 1 ? ` · ${item.estimatedReadingMinutes}m` : ''}
          </Text>

          {(Boolean(item.isNewlyArrived) ||
            (typeof item.pinnedManualRunAt === 'number' && (Date.now() - item.pinnedManualRunAt) <= 30 * 60 * 1000)) && (
            <>
              <Text style={[styles.dotSeparator, { color: colors.textMuted }]}>•</Text>
              <View style={[styles.neuBadge, { backgroundColor: colors.accentSubtle, borderColor: colors.borderSubtle }]}>
                <Ionicons name="sparkles-outline" size={10} color={colors.accent} style={{ marginRight: 3 }} />
                <Text style={[styles.neuBadgeText, { color: colors.accent }]}>Neu</Text>
              </View>
            </>
          )}
        </View>

        {compactBadge && (
          <View style={[styles.provenancePill, { backgroundColor: compactBadge.bg, borderColor: colors.borderSubtle }]}>
            <Ionicons name={compactBadge.icon} size={11} color={compactBadge.color} style={{ marginRight: 4 }} />
            <Text style={[styles.provenancePillText, { color: compactBadge.color }]} numberOfLines={1}>
              {compactBadge.label}
            </Text>
          </View>
        )}
        {enableWhyThis && item.scoreBreakdown && (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Warum sehe ich das?"
            hitSlop={8}
            onPress={() => openWhyModal(item)}
            style={styles.whyButton}
          >
            <Ionicons
              name={item.scoreBreakdown.discoveryReason ? 'compass-outline' : 'information-circle-outline'}
              color={item.scoreBreakdown.discoveryReason ? colors.accent : colors.textMuted}
              size={19}
            />
          </TouchableOpacity>
        )}
      </View>

      {/* Virtual Newsroom / Editorial Origin Badges */}
      {hivemindTrackId && (
        <TouchableOpacity
          activeOpacity={0.82}
          onPress={() => {
            if (onOpenHivemindTrack) {
              onOpenHivemindTrack(hivemindTrackId);
            }
          }}
          style={[
            styles.hivemindTrackPill,
            {
              backgroundColor: markedHivemindDone ? 'rgba(16, 185, 129, 0.14)' : colors.accentSubtle,
              borderColor: markedHivemindDone ? '#10B981' : colors.borderSubtle
            }
          ]}
          accessibilityRole="button"
          accessibilityLabel={`Lernpfad ${hivemindTrackTitle} im Fokus-Modus öffnen`}
        >
          <Ionicons
            name="school-outline"
            size={13}
            color={markedHivemindDone ? '#10B981' : colors.accent}
            style={{ marginRight: 5 }}
          />
          <Text
            style={[
              styles.hivemindTrackPillText,
              { color: markedHivemindDone ? '#10B981' : colors.accent }
            ]}
            numberOfLines={1}
          >
            Lernpfad: {hivemindTrackTitle} · Schritt {hivemindStepIndex}/{hivemindTotalSteps}
            {typeof dynamicTrackProgress === 'number'
              ? ` (${dynamicTrackProgress}%)`
              : ` (${Math.round(((hivemindStepIndex - 1) / Math.max(1, hivemindTotalSteps)) * 100)}%)`}
          </Text>
          <Ionicons
            name="chevron-forward"
            size={12}
            color={markedHivemindDone ? '#10B981' : colors.accent}
            style={{ marginLeft: 4 }}
          />
        </TouchableOpacity>
      )}

      {Boolean(item.recommendedBecauseOfTitle) && (
        <View style={[styles.editorialBadgeRow, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <Ionicons name="link-outline" size={12} color={colors.accent} style={{ marginRight: 5 }} />
          <Text style={[styles.editorialBadgeText, { color: colors.textSecondary }]} numberOfLines={1}>
            Vertiefung zu deinem Upvote: „{item.recommendedBecauseOfTitle}“
          </Text>
        </View>
      )}

      {Boolean(item.scoutMeta?.triggerReason) && (
        <View style={[styles.editorialBadgeRow, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <Ionicons name="compass-outline" size={12} color={colors.accent} style={{ marginRight: 5 }} />
          <Text style={[styles.editorialBadgeText, { color: colors.textSecondary }]} numberOfLines={1}>
            Lern-Scout · {item.scoutMeta?.triggerReason}
          </Text>
        </View>
      )}

      {Boolean(item.isStoryDossier && item.corroboratingSources && item.corroboratingSources.length > 0) && (
        <View
          style={[
            styles.editorialBadgeRow,
            {
              backgroundColor: colors.surfaceSecondary,
              borderColor: colors.borderSubtle,
              maxWidth: '100%',
              flexShrink: 1,
              overflow: 'hidden',
              alignSelf: 'flex-start'
            }
          ]}
        >
          <Ionicons name="newspaper-outline" size={12} color={colors.accent} style={{ marginRight: 4, flexShrink: 0 }} />
          <Text
            style={[styles.editorialBadgeText, { color: colors.textSecondary, flexShrink: 1 }]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            Themen-Dossier · Auch beleuchtet von: {item.corroboratingSources!.map(s => s.publisher).join(', ')}
          </Text>
        </View>
      )}

      {/* 2. HEADLINE & NON-REDUNDANT SUBTITLE */}
      <TouchableOpacity activeOpacity={0.85} onPress={handleCardPress}>
        <Text
          style={[
            styles.title,
            isHero ? styles.heroTitle : styles.standardTitle,
            { color: colors.textPrimary }
          ]}
        >
          {item.title}
        </Text>

        {!isSubtitleRedundant && item.subtitle && (hasValidImage || !shouldShowBodyText) && (
          <Text style={[styles.subtitle, { color: colors.textSecondary }]} numberOfLines={2}>
            {item.subtitle}
          </Text>
        )}
      </TouchableOpacity>

      {/* 3. AUTHENTIC VISUALS: Uncropped Comics, Museum Artworks & High-Res Science/Editorial Photos */}
      {hasArtVisualSlot && (
        <View style={[styles.artContainer, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <TouchableOpacity
            activeOpacity={0.95}
            onPress={() => (imageError ? handleCardPress() : setShowImageLightbox(true))}
            style={[
              styles.artImageWrapper,
              {
                height: imageFrameHeight,
                backgroundColor: colors.surfaceSecondary
              }
            ]}
          >
            {imageError ? (
              <View style={styles.editorialImageFallback}>
                <Ionicons
                  name="color-palette-outline"
                  size={24}
                  color={colors.textMuted}
                  style={styles.editorialImageFallbackIcon}
                />
                <Text
                  style={[styles.editorialImageFallbackText, { color: colors.textMuted }]}
                  numberOfLines={1}
                >
                  {publisherName}
                </Text>
              </View>
            ) : Platform.OS === 'web' ? (
              React.createElement('img', {
                src: activeVisualUri,
                alt: item.title,
                loading: isEagerImage || isHero ? 'eager' : 'lazy',
                decoding: 'async',
                fetchPriority: isHero ? 'high' : isEagerImage ? 'auto' : 'low',
                onError: handleImageError,
                style: {
                  width: '100%',
                  height: '100%',
                  display: 'block',
                  objectFit: 'contain',
                  objectPosition: '50% 50%'
                }
              })
            ) : (
              <Image
                source={{ uri: activeVisualUri }}
                style={styles.artImage}
                resizeMode="contain"
                onError={handleImageError}
              />
            )}
            {!imageError && (
              <View style={styles.zoomBadgeOverlay}>
                <Ionicons name="expand-outline" size={12} color="#FFFFFF" style={{ marginRight: 4 }} />
                <Text style={styles.zoomBadgeText}>Vollbild</Text>
              </View>
            )}
            <View style={styles.artMuseumPlaque}>
              <Ionicons name="color-palette-outline" size={14} color="#F59E0B" style={{ marginRight: 6 }} />
              <Text style={styles.artMuseumPlaqueText} numberOfLines={1}>
                {item.artMeta?.artist || publisherName}{' '}
                {item.artMeta?.year ? `(${item.artMeta.year})` : ''} ·{' '}
                {item.artMeta?.museum || 'Museums-Sammlung'}
              </Text>
            </View>
          </TouchableOpacity>
        </View>
      )}

      {isYoutubeVideoCard && isPlayingInlineVideo && Platform.OS === 'web' && youtubeVideoId ? (
        <View
          style={[
            styles.youtubeInlinePlayerShell,
            { borderColor: colors.borderSubtle, backgroundColor: '#000000' }
          ]}
        >
          <View
            style={[
              styles.youtubeInlineControlBar,
              { backgroundColor: colors.surfaceSecondary, borderBottomColor: colors.borderSubtle }
            ]}
          >
            <View style={styles.youtubeInlineControlLeft}>
              <Ionicons name="play-circle" size={14} color="#EF4444" style={{ marginRight: 5 }} />
              <Text
                style={[styles.youtubeInlineControlTitle, { color: colors.textSecondary }]}
                numberOfLines={1}
              >
                {item.youtubeMeta?.channelTitle || publisherName}
              </Text>
            </View>
            <View style={styles.youtubeInlineControlActions}>
              {originalUrl && (
                <TouchableOpacity
                  onPress={handleOpenOriginalSource}
                  style={styles.youtubeInlineActionBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Video auf YouTube öffnen"
                >
                  <Text style={[styles.youtubeInlineActionText, { color: colors.textSecondary }]}>
                    YouTube ↗
                  </Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity
                onPress={handleCloseInlineVideo}
                style={[
                  styles.youtubeInlineCloseBtn,
                  { backgroundColor: colors.surface, borderColor: colors.borderSubtle }
                ]}
                accessibilityRole="button"
                accessibilityLabel="Video-Player schließen"
              >
                <Ionicons name="close" size={14} color={colors.textPrimary} />
                <Text style={[styles.youtubeInlineCloseText, { color: colors.textPrimary }]}>
                  Schließen
                </Text>
              </TouchableOpacity>
            </View>
          </View>
          <View style={{ width: '100%', height: imageFrameHeight, backgroundColor: '#000000' }}>
            {React.createElement('iframe', {
              src: buildYouTubeNoCookieEmbedUrl(youtubeVideoId),
              title: item.title,
              frameBorder: '0',
              allow:
                'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen',
              allowFullScreen: true,
              referrerPolicy: 'strict-origin-when-cross-origin',
              style: {
                width: '100%',
                height: '100%',
                border: 0,
                display: 'block'
              }
            })}
          </View>
        </View>
      ) : (
        showAuthenticImage && (
          <TouchableOpacity
            activeOpacity={0.92}
            onPress={() =>
              isYoutubeVideoCard
                ? handlePlayYoutubeInline()
                : isMemeCard && !imageError
                ? setShowImageLightbox(true)
                : handleCardPress()
            }
            accessibilityRole="button"
            accessibilityLabel={
              isYoutubeVideoCard
                ? `Video direkt abspielen: ${item.title}`
                : item.title
            }
            style={[
              isMemeCard ? styles.comicStageContainer : styles.imageContainer,
              {
                height: imageFrameHeight,
                backgroundColor: imageError
                  ? colors.surfaceSecondary
                  : isMemeCard
                  ? '#FFFFFF'
                  : isYoutubeVideoCard
                  ? '#0B0F19'
                  : colors.surfaceSecondary
              }
            ]}
          >
            {imageError ? (
              isYoutubeVideoCard ? (
                <View style={styles.youtubeImageFallbackHeader} pointerEvents="none">
                  <Ionicons
                    name="videocam-outline"
                    size={14}
                    color={colors.textMuted}
                    style={{ marginRight: 5, opacity: 0.7 }}
                  />
                  <Text
                    style={[styles.editorialImageFallbackText, { color: colors.textMuted, textAlign: 'left' }]}
                    numberOfLines={1}
                  >
                    {publisherName}
                  </Text>
                </View>
              ) : (
                <View style={styles.editorialImageFallback}>
                  <Ionicons
                    name={isMemeCard ? 'happy-outline' : 'image-outline'}
                    size={24}
                    color={colors.textMuted}
                    style={styles.editorialImageFallbackIcon}
                  />
                  <Text
                    style={[styles.editorialImageFallbackText, { color: colors.textMuted }]}
                    numberOfLines={1}
                  >
                    {publisherName}
                  </Text>
                </View>
              )
            ) : Platform.OS === 'web' ? (
              React.createElement('img', {
                src: activeVisualUri,
                alt: item.title,
                loading: isEagerImage || isHero ? 'eager' : 'lazy',
                decoding: 'async',
                fetchPriority: isHero ? 'high' : isEagerImage ? 'auto' : 'low',
                onLoad: isStandardEditorialImage
                  ? (e: React.SyntheticEvent<HTMLImageElement>) => {
                      const img = e.currentTarget;
                      handleLoadedImageDimensions(img.naturalWidth, img.naturalHeight);
                    }
                  : undefined,
                onError: handleImageError,
                style: {
                  width: '100%',
                  height: '100%',
                  display: 'block',
                  objectFit: standardImageFitMode,
                  objectPosition: standardImageObjectPosition
                }
              })
            ) : (
              <Image
                source={{ uri: activeVisualUri }}
                style={[
                  styles.cardImage,
                  isMemeCard && styles.comicImage
                ]}
                resizeMode={standardImageFitMode}
                onLoad={
                  isStandardEditorialImage
                    ? (e) => {
                        const dims = extractLoadedImageDimensions(e);
                        if (dims) {
                          handleLoadedImageDimensions(dims.width, dims.height);
                        }
                      }
                    : undefined
                }
                onError={handleImageError}
              />
            )}
            {isYoutubeVideoCard && (
              <>
                <View style={styles.youtubePlayScrim} pointerEvents="none">
                  <View style={styles.youtubePlayCircle}>
                    <Ionicons name="play" size={26} color="#FFFFFF" style={{ marginLeft: 3 }} />
                  </View>
                </View>
                <View style={styles.youtubePlayPill} pointerEvents="none">
                  <Ionicons name="play-circle-outline" size={12} color="#FFFFFF" style={{ marginRight: 4 }} />
                  <Text style={styles.youtubePlayPillText}>
                    {Platform.OS === 'web' ? 'Direkt abspielen' : 'Video ansehen'}
                  </Text>
                </View>
              </>
            )}
            {isMemeCard && !imageError && (
              <View style={styles.zoomBadgeOverlay}>
                <Ionicons name="expand-outline" size={12} color="#FFFFFF" style={{ marginRight: 4 }} />
                <Text style={styles.zoomBadgeText}>Comic vergrößern</Text>
              </View>
            )}
            {!imageError && item.imageCredit && (
              <View style={styles.imageCreditOverlay}>
                <Text style={styles.imageCreditText} numberOfLines={1}>
                  {item.imageCredit}
                </Text>
              </View>
            )}
          </TouchableOpacity>
        )
      )}

      {/* Subtle single-line community signal for YouTube cards without authentic description prose */}
      {isYoutubeVideoCard &&
        !displayFeedText &&
        item.externalCommunityScore &&
        (item.externalCommunityScore.points ?? 0) > 0 && (
          <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => {
              if (item.externalCommunityScore?.discussionUrl) {
                openExternalInBrowser(item.externalCommunityScore.discussionUrl);
              } else {
                handleCardPress();
              }
            }}
            style={styles.youtubeCommunityMetaRow}
          >
            <Ionicons
              name="chatbubble-ellipses-outline"
              size={12}
              color={colors.textMuted}
              style={{ marginRight: 5 }}
            />
            <Text style={[styles.youtubeCommunityMetaText, { color: colors.textMuted }]} numberOfLines={1}>
              {item.externalCommunityScore.platform} · {item.externalCommunityScore.points} Punkte
              {(item.externalCommunityScore.commentsCount ?? 0) > 0
                ? ` · ${item.externalCommunityScore.commentsCount} Kommentare`
                : ''}
            </Text>
          </TouchableOpacity>
        )}

      {/* 4. ADAPTIVE CARD BODY: Clean 3-4 line readable excerpt (AI Summary & Deep Tools open on click in ReaderScreen) */}
      {shouldShowBodyText && Boolean(displayFeedText) && (
        <TouchableOpacity activeOpacity={0.92} onPress={handleCardPress}>
          <Text
            style={[
              styles.feedText,
              isQuick20sCard && styles.quick20sFeedText,
              { color: colors.textPrimary }
            ]}
            numberOfLines={isQuick20sCard ? 3 : hasValidImage ? 3 : 4}
          >
            {displayFeedText}
          </Text>
        </TouchableOpacity>
      )}

      {/* Essence + Key Takeaway Highlight Bar */}
      {distinctKeyInsight && (
        <TouchableOpacity
          activeOpacity={0.9}
          onPress={handleCardPress}
          style={[
            styles.keyInsightCallout,
            { backgroundColor: colors.accentSubtle, borderColor: colors.borderSubtle }
          ]}
        >
          <View style={styles.calloutLabelRow}>
            <Ionicons name="bulb-outline" size={12} color={colors.accent} style={{ marginRight: 4 }} />
            <Text style={[styles.keyInsightLabel, { color: colors.accent, marginBottom: 0 }]}>
              Kernaussage
            </Text>
          </View>
          <Text style={[styles.keyInsightText, { color: colors.textPrimary }]} numberOfLines={2}>
            {distinctKeyInsight}
          </Text>
        </TouchableOpacity>
      )}

      {/* Native 4-Stage Visual Concept-Meme Grid (Work Package 2) */}
      {escalationStages && escalationStages.length >= 3 && (
        <View style={[styles.escalationGridContainer, { borderColor: colors.borderSubtle }]}>
          {escalationStages.map((stage, sIdx) => {
            const levelKey = (Math.min(4, Math.max(1, stage.visualLevel || (sIdx + 1))) as 1 | 2 | 3 | 4);
            const vTheme = ESCALATION_VISUAL_THEMES[levelKey];
            return (
              <View
                key={`${item.id}-esc-${sIdx}`}
                style={[
                  styles.escalationRow,
                  {
                    borderBottomWidth: sIdx < escalationStages.length - 1 ? 1 : 0,
                    borderBottomColor: colors.borderSubtle,
                    backgroundColor: colors.surface
                  }
                ]}
              >
                {/* Left Column (62% width): Bold editorial statement */}
                <View style={styles.escalationLeftCol}>
                  <Text style={[styles.escalationStageLabel, { color: vTheme.accent }]}>
                    {stage.stageLabel || `${vTheme.badgeText} · ${vTheme.energyTitle}`}
                  </Text>
                  <Text style={[styles.escalationCaptionText, { color: colors.textPrimary }]}>
                    {stage.caption}
                  </Text>
                </View>

                {/* Right Column (38% width): Luminous Cosmic / Neural Stage Panel */}
                <View
                  style={[
                    styles.escalationRightCol,
                    {
                      backgroundColor: vTheme.bg,
                      borderLeftColor: vTheme.border
                    }
                  ]}
                >
                  <View style={[styles.escalationGlowOrb, { backgroundColor: vTheme.glowBg, borderColor: vTheme.border }]}>
                    <Ionicons name={vTheme.icon as any} size={22} color={vTheme.accent} />
                  </View>
                  <Text style={[styles.escalationVisualBadge, { color: vTheme.accent }]}>
                    {vTheme.badgeText}
                  </Text>
                  <Text style={styles.escalationVisualSubtitle} numberOfLines={1}>
                    {vTheme.energyTitle}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      )}

      {/* Inline Milestone Quiz on Hivemind Milestone Cards */}
      {hivemindArchetype === 'milestone_quiz' && item.quiz && (
        <View style={{ marginVertical: 6 }}>
          <QuizCheckpointCard
            questions={[item.quiz]}
            compact={true}
          />
        </View>
      )}

      {/* Inline Expandable Community Replies */}
      {simulatedReplies && simulatedReplies.length > 0 && (
        <View style={styles.simulatedRepliesWrapper}>
          <TouchableOpacity
            activeOpacity={0.85}
            onPress={() => setShowSimulatedReplies(prev => !prev)}
            style={[
              styles.simulatedRepliesToggleBtn,
              {
                backgroundColor: colors.surfaceSecondary,
                borderColor: showSimulatedReplies ? colors.accent : colors.borderSubtle
              }
            ]}
            accessibilityRole="button"
            accessibilityLabel={`${simulatedReplies.length} Antworten anzeigen`}
          >
            <Ionicons name="chatbubble-outline" size={13} color={colors.accent} style={{ marginRight: 6 }} />
            <Text style={[styles.simulatedRepliesToggleText, { color: colors.textPrimary }]}>
              {simulatedReplies.length} Antworten aus dem Lern-Salon anzeigen
            </Text>
            <Ionicons
              name={showSimulatedReplies ? 'chevron-up' : 'chevron-down'}
              size={15}
              color={colors.accent}
              style={{ marginLeft: 'auto' }}
            />
          </TouchableOpacity>

          {showSimulatedReplies && (
            <View style={styles.simulatedRepliesList}>
              {simulatedReplies.map((rep, rIdx) => (
                <View
                  key={`${item.id}-rep-${rIdx}`}
                  style={[
                    styles.simulatedReplyCard,
                    {
                      backgroundColor: colors.surfaceSecondary,
                      borderColor: colors.borderSubtle
                    }
                  ]}
                >
                  <View style={styles.simulatedReplyHeader}>
                    <Text style={[styles.simulatedReplyHandle, { color: colors.textPrimary }]}>
                      {rep.handle}
                    </Text>
                    <View style={[styles.simulatedReplyBadge, { backgroundColor: colors.accentSubtle }]}>
                      <Text style={[styles.simulatedReplyBadgeText, { color: colors.accent }]}>
                        {rep.roleBadge}
                      </Text>
                    </View>
                    <Text style={[styles.simulatedReplyUpvotes, { color: colors.textMuted }]}>
                      ▲ {rep.upvotes}
                    </Text>
                  </View>
                  <Text style={[styles.simulatedReplyBody, { color: colors.textPrimary }]}>
                    {rep.text}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>
      )}

      {/* Special Format Compact Callout: Comic Alt-Text Bonus Punchline / Book Thesis / Sound Track */}
      {item.memeMeta && !(escalationStages && escalationStages.length >= 3) && (
        <View style={[styles.compactCallout, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <View style={styles.calloutLabelRow}>
            <Ionicons name="gift-outline" size={12} color={colors.accent} style={{ marginRight: 4 }} />
            <Text style={[styles.compactCalloutLabel, { color: colors.accent, marginBottom: 0 }]}>
              {item.memeMeta.satireContext || 'Bonus-Punchline (Alt-Text)'}
            </Text>
          </View>
          <Text style={[styles.compactCalloutText, { color: colors.textPrimary }]}>
            „{item.memeMeta.punchline}“
          </Text>
        </View>
      )}

      {item.bookMeta && (
        <View style={[styles.compactCallout, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <View style={styles.calloutLabelRow}>
            <Ionicons name="book-outline" size={12} color={colors.accent} style={{ marginRight: 4 }} />
            <Text style={[styles.compactCalloutLabel, { color: colors.accent, marginBottom: 0 }]}>
              {item.bookMeta.author} · {item.bookMeta.rating}/5
            </Text>
          </View>
          <Text style={[styles.compactCalloutText, { color: colors.textPrimary, fontStyle: 'italic' }]}>
            „{item.bookMeta.oneSentenceThesis}“
          </Text>
        </View>
      )}

      {matchedMusicTrack && enableSoundGrounding && <MusicTrackCard track={matchedMusicTrack} />}

      {/* 7b. EXPERIMENTAL "AUF EINEN BLICK" & REAL TOP COMMENTS TOGGLES */}
      {(enableQuickTakeaways || realCommunityHighlights) && (
        <View style={styles.cardUtilityChipRow}>
          {enableQuickTakeaways && (
            <TouchableOpacity
              activeOpacity={0.82}
              onPress={handleToggleQuickTakeaways}
              style={[
                styles.utilityToggleChip,
                {
                  backgroundColor: isQuickTakeawaysExpanded ? colors.accentSubtle : colors.surfaceSecondary,
                  borderColor: isQuickTakeawaysExpanded ? colors.accent : colors.borderSubtle
                }
              ]}
              accessibilityRole="button"
              accessibilityState={{ expanded: isQuickTakeawaysExpanded }}
              accessibilityLabel={
                isQuickTakeawaysExpanded ? 'Auf einen Blick schließen' : 'Auf einen Blick öffnen'
              }
            >
              <Ionicons
                name={isQuickTakeawaysExpanded ? 'chevron-up' : 'list-outline'}
                size={13}
                color={isQuickTakeawaysExpanded ? colors.accent : colors.textSecondary}
                style={{ marginRight: 5 }}
              />
              <Text
                style={[
                  styles.utilityToggleChipText,
                  { color: isQuickTakeawaysExpanded ? colors.accent : colors.textPrimary }
                ]}
                numberOfLines={1}
              >
                {isQuickTakeawaysExpanded ? 'Schließen' : 'Auf einen Blick'}
              </Text>
            </TouchableOpacity>
          )}

          {realCommunityHighlights && (
            <TouchableOpacity
              activeOpacity={0.82}
              onPress={() => setShowCommunityHighlights(prev => !prev)}
              style={[
                styles.utilityToggleChip,
                {
                  backgroundColor: showCommunityHighlights ? colors.accentSubtle : colors.surfaceSecondary,
                  borderColor: showCommunityHighlights ? colors.accent : colors.borderSubtle
                }
              ]}
              accessibilityRole="button"
              accessibilityState={{ expanded: showCommunityHighlights }}
              accessibilityLabel={communityHighlightsChipLabel}
            >
              <Ionicons
                name="chatbubble-ellipses-outline"
                size={13}
                color={showCommunityHighlights ? colors.accent : colors.textSecondary}
                style={{ marginRight: 5 }}
              />
              <Text
                style={[
                  styles.utilityToggleChipText,
                  { color: showCommunityHighlights ? colors.accent : colors.textSecondary }
                ]}
                numberOfLines={1}
              >
                {communityHighlightsChipLabel}
              </Text>
              <Ionicons
                name={showCommunityHighlights ? 'chevron-up' : 'chevron-down'}
                size={12}
                color={showCommunityHighlights ? colors.accent : colors.textMuted}
                style={{ marginLeft: 4 }}
              />
            </TouchableOpacity>
          )}
        </View>
      )}

      {isQuickTakeawaysExpanded && (
        <View
          style={[
            styles.kurzCheckBox,
            { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
          ]}
        >
          <View style={styles.kurzCheckHeader}>
            <View style={styles.kurzCheckHeaderLeft}>
              <Ionicons name="list-outline" size={14} color={colors.accent} style={{ marginRight: 6 }} />
              <Text style={[styles.kurzCheckHeaderTitle, { color: colors.accent }]}>
                Auf einen Blick · Experimentell
              </Text>
            </View>
          </View>

          {isLoadingTakeaways && !takeawaysResult ? (
            <View style={styles.takeawaysLoadingRow}>
              <ActivityIndicator size="small" color={colors.accent} style={{ marginRight: 8 }} />
              <Text style={[styles.kurzCheckText, { color: colors.textSecondary }]}>
                Kernaussagen werden geprüft…
              </Text>
            </View>
          ) : takeawaysResult && takeawaysResult.points.length > 0 ? (
            <View style={styles.takeawaysList}>
              {takeawaysResult.points.map((point, idx) => (
                <View key={`${item.id}-takeaway-${idx}`} style={styles.takeawayBulletRow}>
                  <Text style={[styles.takeawayBulletDot, { color: colors.accent }]}>•</Text>
                  <Text style={[styles.kurzCheckText, styles.takeawayBulletText, { color: colors.textPrimary }]}>
                    {point}
                  </Text>
                </View>
              ))}
            </View>
          ) : takeawaysResult?.source === 'insufficient' || takeawaysResult?.notice ? (
            <Text style={[styles.kurzCheckText, { color: colors.textSecondary }]}>
              {takeawaysResult.notice ||
                'Für diesen Beitrag liegt nur eine kurze Vorschau vor — öffne den Artikel für mehr Tiefe.'}
            </Text>
          ) : null}

          <View style={styles.kurzCheckFooterRow}>
            <TouchableOpacity
              onPress={handleCardPress}
              style={[
                styles.quietReaderBtn,
                { backgroundColor: colors.surface, borderColor: colors.borderSubtle }
              ]}
              accessibilityRole="button"
              accessibilityLabel="Im Reader lesen"
            >
              <Ionicons name="book-outline" size={13} color={colors.accent} style={{ marginRight: 5 }} />
              <Text style={[styles.quietReaderBtnText, { color: colors.accent }]}>
                Im Reader lesen
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {showCommunityHighlights && realCommunityHighlights && (
        <View
          style={[
            styles.communityHighlightsBox,
            { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
          ]}
        >
          <View style={styles.communityHighlightsHeader}>
            <Ionicons name="chatbubble-ellipses-outline" size={13} color={colors.accent} style={{ marginRight: 6 }} />
            <Text style={[styles.communityHighlightsTitle, { color: colors.textPrimary }]}>
              Verifizierte Stimmen aus der Original-Diskussion
            </Text>
          </View>

          {realCommunityHighlights.map((highlight, hIdx) => {
            const highlightUrl = highlight.url || item.externalCommunityScore?.discussionUrl;
            return (
              <View
                key={`${item.id}-highlight-${hIdx}`}
                style={[
                  styles.communityHighlightItem,
                  { backgroundColor: colors.surface, borderColor: colors.borderSubtle }
                ]}
              >
                <View style={styles.communityHighlightMetaRow}>
                  <Text style={[styles.communityHighlightAuthor, { color: colors.textPrimary }]} numberOfLines={1}>
                    {highlight.author}
                  </Text>
                  <View style={[styles.communityHighlightPlatformPill, { backgroundColor: colors.accentSubtle }]}>
                    <Text style={[styles.communityHighlightPlatformText, { color: colors.accent }]} numberOfLines={1}>
                      {highlight.platform}
                    </Text>
                  </View>
                  {typeof highlight.score === 'number' && highlight.score > 0 && (
                    <Text style={[styles.communityHighlightScore, { color: colors.textMuted }]}>
                      {highlight.score} Punkte
                    </Text>
                  )}
                </View>
                <Text style={[styles.communityHighlightExcerpt, { color: colors.textSecondary }]}>
                  {highlight.excerpt}
                </Text>
                {highlightUrl && (
                  <TouchableOpacity
                    activeOpacity={0.8}
                    onPress={() => openExternalInBrowser(highlightUrl)}
                    style={styles.communityHighlightLinkBtn}
                    accessibilityRole="link"
                    accessibilityLabel={`Originalkommentar von ${highlight.author} öffnen`}
                  >
                    <Ionicons name="open-outline" size={12} color={colors.accent} style={{ marginRight: 4 }} />
                    <Text style={[styles.communityHighlightLinkText, { color: colors.accent }]}>
                      Originalkommentar öffnen
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            );
          })}
        </View>
      )}

      {/* 8. READING PROGRESS BAR (When partially read) */}
      {progress > 0 && !isCompleted && (
        <View style={[styles.progressTrack, { backgroundColor: colors.surfaceSecondary }]}>
          <View style={[styles.progressBar, { width: `${progress}%`, backgroundColor: spaceColor }]} />
        </View>
      )}

      {/* 8b. TRANSIENT TASTE FEEDBACK CHIP / 1-CLICK SOURCE MUTE */}
      {tasteFeedbackBanner && (
        <View
          style={[
            styles.tasteFeedbackBanner,
            {
              backgroundColor:
                tasteFeedbackBanner.kind === 'up'
                  ? colors.accentSubtle
                  : colors.surfaceSecondary,
              borderColor:
                tasteFeedbackBanner.kind === 'up'
                  ? colors.accent
                  : colors.borderSubtle
            }
          ]}
        >
          <View style={styles.tasteFeedbackLeft}>
            <Ionicons
              name={
                tasteFeedbackBanner.kind === 'up'
                  ? 'sparkles-outline'
                  : tasteFeedbackBanner.muted
                  ? 'volume-mute-outline'
                  : 'options-outline'
              }
              size={13}
              color={tasteFeedbackBanner.kind === 'up' ? colors.accent : colors.textSecondary}
              style={{ marginRight: 6, flexShrink: 0 }}
            />
            <Text
              style={[
                styles.tasteFeedbackText,
                {
                  color:
                    tasteFeedbackBanner.kind === 'up'
                      ? colors.accent
                      : colors.textSecondary
                }
              ]}
              numberOfLines={1}
            >
              {tasteFeedbackBanner.label}
            </Text>
          </View>

          {tasteFeedbackBanner.kind === 'down' && !tasteFeedbackBanner.muted && (
            <TouchableOpacity
              onPress={() => void handleMuteSource()}
              style={[
                styles.muteSourcePill,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.borderSubtle
                }
              ]}
              accessibilityRole="button"
              accessibilityLabel={`${publisherName} stummschalten`}
            >
              <Ionicons
                name="volume-mute-outline"
                size={12}
                color={colors.textPrimary}
                style={{ marginRight: 4 }}
              />
              <Text
                style={[styles.muteSourcePillText, { color: colors.textPrimary }]}
                numberOfLines={1}
              >
                {publisherName} stummschalten
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* 9. SINGLE-ROW CARD FOOTER: [ ↑ Vote ↓ ] · [ domain.de ↗ ] · [ 🚫 Weniger ] · [ 🔖 ] */}
      <View style={[styles.actionBar, { borderTopColor: colors.borderSubtle }]}>
        {/* Left: Compact Vote Pill */}
        <View style={[styles.votePill, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}>
          <TouchableOpacity
            onPress={handleUpvote}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }}
            style={styles.voteBtn}
            accessibilityLabel="Mehr davon (Upvote)"
          >
            <Ionicons
              name={voteScore === 1 ? 'arrow-up-circle' : 'arrow-up-outline'}
              size={17}
              color={voteScore === 1 ? '#FF4500' : colors.textMuted}
            />
          </TouchableOpacity>

          <Text
            style={[
              styles.voteLabel,
              {
                color:
                  voteScore === 1
                    ? '#FF4500'
                    : voteScore === -1
                    ? '#7193FF'
                    : colors.textSecondary
              }
            ]}
            numberOfLines={1}
          >
            {formatPersonalVoteLabel(voteScore)}
          </Text>

          <TouchableOpacity
            onPress={handleDownvote}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
            style={styles.voteBtn}
            accessibilityLabel="Weniger davon (Downvote)"
          >
            <Ionicons
              name={voteScore === -1 ? 'arrow-down-circle' : 'arrow-down-outline'}
              size={17}
              color={voteScore === -1 ? '#7193FF' : colors.textMuted}
            />
          </TouchableOpacity>
        </View>

        {/* Center: Direct Source Domain Link (or Reader fallback) */}
        {originalUrl ? (
          <TouchableOpacity
            onPress={handleOpenOriginalSource}
            style={[styles.domainChip, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
            accessibilityRole="link"
            accessibilityLabel="Originalquelle im Browser öffnen"
          >
            <Text style={[styles.actionChipText, { color: colors.textSecondary }]} numberOfLines={1}>
              {(item.sourceDomain ? item.sourceDomain.replace(/^www\./i, '') : 'Quelle')} ↗
            </Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            onPress={handleCardPress}
            style={[styles.domainChip, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
            accessibilityRole="button"
            accessibilityLabel="Im Reader öffnen"
          >
            <Text style={[styles.actionChipText, { color: colors.textSecondary }]} numberOfLines={1}>
              Lesen →
            </Text>
          </TouchableOpacity>
        )}

        {/* Right: [ ✓ Verstanden (Hivemind) ] + [ 🚫 Weniger ] + [ 🔖 Bookmark ] */}
        <View style={styles.footerRightGroup}>
          {hivemindTrackId && (
            <TouchableOpacity
              onPress={() => void handleMarkHivemindCompleted()}
              style={[
                styles.hivemindDoneChip,
                {
                  backgroundColor: markedHivemindDone ? 'rgba(16, 185, 129, 0.16)' : colors.accent,
                  borderColor: markedHivemindDone ? '#10B981' : colors.accent
                }
              ]}
              accessibilityRole="button"
              accessibilityLabel={markedHivemindDone ? 'Schritt bereits gelernt' : 'Verstanden (+Fortschritt)'}
            >
              <Text
                style={[
                  styles.hivemindDoneChipText,
                  { color: markedHivemindDone ? '#10B981' : '#FFFFFF' }
                ]}
                numberOfLines={1}
              >
                {markedHivemindDone ? '✓ Gelernt' : '✓ Verstanden (+Fortschritt)'}
              </Text>
            </TouchableOpacity>
          )}

          {!hivemindTrackId && (
            <TouchableOpacity
              onPress={() => {
                if (onDismissItem) {
                  onDismissItem(item);
                } else {
                  void dismissItem(item.id, item);
                }
              }}
              style={[styles.wenigerChip, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }]}
              accessibilityRole="button"
              accessibilityLabel="Weniger davon"
            >
              <Ionicons name="ban-outline" size={12} color={colors.textMuted} style={{ marginRight: 4 }} />
              <Text style={[styles.actionChipText, { color: colors.textMuted }]} numberOfLines={1}>
                Weniger
              </Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            onPress={() => toggleSaveItem(item.id)}
            hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
            style={[
              styles.bookmarkBtn,
              {
                backgroundColor: isSaved ? colors.accentSubtle : colors.surfaceSecondary,
                borderColor: isSaved ? colors.accent : colors.borderSubtle
              }
            ]}
            accessibilityLabel={isSaved ? 'Aus Bibliothek entfernen' : 'Merken'}
          >
            <Ionicons
              name={isSaved ? 'bookmark' : 'bookmark-outline'}
              size={15}
              color={isSaved ? colors.accent : colors.textSecondary}
            />
          </TouchableOpacity>

          {isCompleted && (
            <View style={styles.completedBadge}>
              <Ionicons name="checkmark-circle" size={14} color={colors.success} />
            </View>
          )}
        </View>
      </View>

      {/* Fullscreen Comic & Artwork Zoom Lightbox */}
      {Boolean(activeVisualUri) && !imageError && (
        <Modal
          visible={showImageLightbox}
          transparent
          animationType="fade"
          onRequestClose={() => setShowImageLightbox(false)}
        >
          <View style={styles.lightboxBackdrop}>
            {/* Top-Right Reachable Close Pill (well below iPhone Dynamic Island / Status Bar) */}
            <TouchableOpacity
              onPress={() => setShowImageLightbox(false)}
              style={styles.lightboxTopClosePill}
              hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
              accessibilityRole="button"
              accessibilityLabel="Vollbild schließen"
            >
              <Ionicons name="close" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
              <Text style={styles.lightboxClosePillText}>✕ Schließen</Text>
            </TouchableOpacity>

            <View style={styles.lightboxTopBar} pointerEvents="box-none">
              <View style={{ flex: 1, paddingRight: 130 }}>
                <Text style={styles.lightboxTitle} numberOfLines={1}>
                  {item.title}
                </Text>
                <Text style={styles.lightboxSub} numberOfLines={1}>
                  {publisherName} • {provenanceLabel}
                </Text>
              </View>
            </View>

            {/* Tap anywhere on backdrop or image to close */}
            <ScrollView
              contentContainerStyle={styles.lightboxScrollContent}
              maximumZoomScale={3}
              minimumZoomScale={1}
              centerContent
            >
              <TouchableOpacity
                activeOpacity={0.95}
                onPress={() => setShowImageLightbox(false)}
                style={[
                  styles.lightboxCanvas,
                  isMemeCard && { backgroundColor: '#FFFFFF', padding: 16, borderRadius: radius.md }
                ]}
                accessibilityRole="button"
                accessibilityLabel="Vollbild durch Antippen schließen"
              >
                {Platform.OS === 'web' ? (
                  React.createElement('img', {
                    src: lightboxVisualUri,
                    alt: item.title,
                    style: {
                      maxWidth: '100%',
                      maxHeight: '76vh',
                      width: 'auto',
                      height: 'auto',
                      display: 'block',
                      objectFit: 'contain'
                    }
                  })
                ) : (
                  <Image
                    source={{ uri: lightboxVisualUri }}
                    style={[styles.lightboxImage, { height: 540 }]}
                    resizeMode="contain"
                  />
                )}
              </TouchableOpacity>

              {item.memeMeta?.punchline && (
                <View style={styles.lightboxPunchlineBox}>
                  <View style={styles.calloutLabelRow}>
                    <Ionicons name="gift-outline" size={13} color="#38BDF8" style={{ marginRight: 5 }} />
                    <Text style={[styles.lightboxPunchlineLabel, { marginBottom: 0 }]}>Bonus-Punchline (Alt-Text):</Text>
                  </View>
                  <Text style={styles.lightboxPunchlineText}>„{item.memeMeta.punchline}“</Text>
                </View>
              )}
            </ScrollView>

            {/* Prominent Bottom Close Pill (Always thumb-reachable on iPhone) */}
            <View style={styles.lightboxBottomBar} pointerEvents="box-none">
              <TouchableOpacity
                onPress={() => setShowImageLightbox(false)}
                style={styles.lightboxBottomClosePill}
                hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
                accessibilityRole="button"
                accessibilityLabel="Vollbild schließen"
              >
                <Ionicons name="close-circle" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
                <Text style={styles.lightboxBottomCloseText}>✕ Vollbild schließen</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
};

export const FeedCard = React.memo(FeedCardInner, areFeedCardPropsEqual);

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.lg,
    marginBottom: spacing.md
  },
  heroCard: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.xl,
    marginBottom: spacing.lg
  },
  topHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
    gap: 8
  },
  topLeftMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    overflow: 'hidden'
  },
  spacePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  spaceText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.2
  },
  dotSeparator: {
    marginHorizontal: 6,
    fontSize: 11
  },
  publisherText: {
    fontSize: 12,
    fontWeight: '700',
    flexShrink: 1,
    maxWidth: 175
  },
  timeText: {
    fontSize: 11,
    flexShrink: 0
  },
  whyButton: {
    width: 26,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center'
  },
  provenancePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    maxWidth: 185
  },
  provenancePillText: {
    fontSize: 10,
    fontWeight: '700'
  },
  bookmarkBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 0.5,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0
  },
  title: {
    fontFamily: typography.fontFamilies.serif,
    fontWeight: '700',
    letterSpacing: -0.25,
    marginBottom: 8
  },
  heroTitle: {
    fontSize: 23,
    lineHeight: 30
  },
  standardTitle: {
    fontSize: 19,
    lineHeight: 26
  },
  subtitle: {
    fontSize: 14.5,
    lineHeight: 21,
    fontWeight: '500',
    marginBottom: 10
  },
  imageContainer: {
    width: '100%',
    borderRadius: radius.md,
    overflow: 'hidden',
    marginVertical: 10,
    backgroundColor: '#0F172A',
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center'
  },
  comicStageContainer: {
    width: '100%',
    borderRadius: radius.md,
    overflow: 'hidden',
    marginVertical: 10,
    padding: 12,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: 'rgba(148, 163, 184, 0.28)',
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center'
  },
  cardImage: {
    width: '100%',
    height: '100%'
  },
  comicImage: {
    width: '100%',
    height: '100%',
    backgroundColor: '#FFFFFF'
  },
  zoomBadgeOverlay: {
    position: 'absolute',
    top: 8,
    right: 8,
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center'
  },
  zoomBadgeText: {
    color: '#FFFFFF',
    fontSize: 10.5,
    fontWeight: '700'
  },
  imageCreditOverlay: {
    position: 'absolute',
    bottom: 6,
    right: 6,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    maxWidth: '85%'
  },
  imageCreditText: {
    color: '#FFFFFF',
    fontSize: 10
  },
  artContainer: {
    borderRadius: radius.md,
    borderWidth: 1,
    overflow: 'hidden',
    marginVertical: 10
  },
  artImageWrapper: {
    width: '100%',
    position: 'relative',
    backgroundColor: '#0F172A'
  },
  artImage: {
    width: '100%',
    height: '100%'
  },
  neuBadge: {
    flexDirection: 'row',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    alignItems: 'center',
    justifyContent: 'center'
  },
  neuBadgeText: {
    fontSize: 10.5,
    fontWeight: '700',
    letterSpacing: 0.2
  },
  lightboxBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(9, 13, 22, 0.94)',
    position: 'relative'
  },
  lightboxTopClosePill: {
    position: 'absolute',
    top: 56,
    right: 20,
    zIndex: 100,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.88)',
    borderColor: 'rgba(255, 255, 255, 0.25)',
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 8
  },
  lightboxClosePillText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700'
  },
  lightboxBottomBar: {
    position: 'absolute',
    bottom: 48,
    left: 0,
    right: 0,
    zIndex: 100,
    alignItems: 'center',
    justifyContent: 'center'
  },
  lightboxBottomClosePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.92)',
    borderColor: 'rgba(255, 255, 255, 0.3)',
    borderWidth: 1.5,
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: radius.pill,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.5,
    shadowRadius: 10,
    elevation: 10
  },
  lightboxBottomCloseText: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '700',
    letterSpacing: 0.3
  },
  lightboxTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.12)'
  },
  lightboxTitle: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700'
  },
  lightboxSub: {
    color: 'rgba(255, 255, 255, 0.68)',
    fontSize: 12,
    marginTop: 2
  },
  lightboxCloseBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: 12
  },
  lightboxScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20
  },
  lightboxCanvas: {
    width: '100%',
    maxWidth: 1040,
    justifyContent: 'center',
    alignItems: 'center'
  },
  lightboxImage: {
    width: '100%',
    maxHeight: 820
  },
  lightboxPunchlineBox: {
    marginTop: 16,
    maxWidth: 820,
    width: '100%',
    backgroundColor: 'rgba(30, 41, 59, 0.92)',
    borderRadius: radius.md,
    padding: 14,
    borderWidth: 1,
    borderColor: 'rgba(148, 163, 184, 0.25)'
  },
  lightboxPunchlineLabel: {
    color: '#38BDF8',
    fontSize: 11.5,
    fontWeight: '700',
    marginBottom: 4
  },
  lightboxPunchlineText: {
    color: '#F8FAFC',
    fontSize: 14,
    lineHeight: 20,
    fontStyle: 'italic'
  },
  artMuseumPlaque: {
    position: 'absolute',
    bottom: 10,
    left: 10,
    right: 10,
    backgroundColor: 'rgba(15, 23, 42, 0.88)',
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center'
  },
  artMuseumPlaqueText: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '700',
    flex: 1
  },
  editorialBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: radius.sm,
    borderWidth: 1,
    marginBottom: 8
  },
  editorialBadgeText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  feedText: {
    fontSize: 15,
    lineHeight: 23,
    marginBottom: 10
  },
  quick20sFeedText: {
    fontSize: 15.5,
    lineHeight: 24
  },
  calloutLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 3
  },
  keyInsightCallout: {
    borderRadius: radius.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 10
  },
  keyInsightLabel: {
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 2
  },
  keyInsightText: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500'
  },
  compactCallout: {
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 10
  },
  compactCalloutLabel: {
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 2
  },
  compactCalloutText: {
    fontSize: 13,
    lineHeight: 19
  },
  compactCalloutSub: {
    fontSize: 11.5,
    lineHeight: 17,
    marginTop: 3
  },
  kurzCheckBox: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.md,
    marginTop: 4,
    marginBottom: 10
  },
  kurzCheckHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8
  },
  kurzCheckHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  kurzCheckHeaderTitle: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.2
  },
  takeawaysLoadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 4
  },
  takeawaysList: {
    gap: 6
  },
  takeawayBulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start'
  },
  takeawayBulletDot: {
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 19,
    marginRight: 7
  },
  takeawayBulletText: {
    flex: 1
  },
  kurzCheckSection: {
    marginTop: 6
  },
  kurzCheckLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    marginBottom: 2
  },
  kurzCheckText: {
    fontSize: 13,
    lineHeight: 19
  },
  kurzCheckFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10
  },
  quietReaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  quietReaderBtnText: {
    fontSize: 12,
    fontWeight: '600'
  },
  cardUtilityChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginBottom: 10
  },
  utilityToggleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
    maxWidth: '100%'
  },
  utilityToggleChipText: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1
  },
  communityHighlightsBox: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.md,
    marginTop: 2,
    marginBottom: 10,
    gap: 8
  },
  communityHighlightsHeader: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  communityHighlightsTitle: {
    fontSize: 12,
    fontWeight: '700'
  },
  communityHighlightItem: {
    borderRadius: radius.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4
  },
  communityHighlightMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6
  },
  communityHighlightAuthor: {
    fontSize: 12,
    fontWeight: '700',
    maxWidth: 180
  },
  communityHighlightPlatformPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.xs
  },
  communityHighlightPlatformText: {
    fontSize: 10.5,
    fontWeight: '700'
  },
  communityHighlightScore: {
    fontSize: 11,
    fontWeight: '600',
    marginLeft: 'auto'
  },
  communityHighlightExcerpt: {
    fontSize: 12.5,
    lineHeight: 18
  },
  communityHighlightLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    marginTop: 2
  },
  communityHighlightLinkText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  composerContainer: {
    borderRadius: radius.md,
    borderWidth: 1,
    padding: 10,
    marginTop: 4,
    marginBottom: 10
  },
  composerBox: {
    gap: 8
  },
  composerTitle: {
    fontSize: 12.5,
    fontWeight: '700'
  },
  tagSelectorRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6
  },
  tagButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  tagButtonText: {
    fontSize: 11,
    fontWeight: '600'
  },
  composerInput: {
    borderRadius: radius.sm,
    borderWidth: 1,
    padding: 8,
    fontSize: 13,
    minHeight: 60,
    textAlignVertical: 'top'
  },
  composerActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 10
  },
  composerCancelButton: {
    paddingHorizontal: 8,
    paddingVertical: 5
  },
  composerCancelText: {
    fontSize: 12,
    fontWeight: '600'
  },
  composerSaveButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill
  },
  composerSaveText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700'
  },
  savedNotesList: {
    gap: 6,
    marginTop: 6
  },
  userNoteItem: {
    padding: 8,
    borderRadius: radius.sm,
    borderWidth: 0.5
  },
  userNoteHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 3
  },
  userNoteTagText: {
    fontSize: 11,
    fontWeight: '700'
  },
  userNoteDate: {
    fontSize: 10
  },
  userNoteContent: {
    fontSize: 12.5,
    lineHeight: 18
  },
  progressTrack: {
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    marginBottom: 8
  },
  progressBar: {
    height: '100%'
  },
  actionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'nowrap',
    gap: 6,
    paddingTop: 8,
    borderTopWidth: 0.5
  },
  votePill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: 0.5,
    paddingHorizontal: 7,
    paddingVertical: 3,
    gap: 4,
    flexShrink: 0
  },
  voteBtn: {
    padding: 1
  },
  voteLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    minWidth: 26,
    textAlign: 'center'
  },
  domainChip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    flexShrink: 1,
    maxWidth: 175
  },
  footerRightGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0
  },
  wenigerChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    flexShrink: 0
  },
  actionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    maxWidth: 150
  },
  actionChipText: {
    fontSize: 11.5,
    fontWeight: '600',
    maxWidth: 175,
    flexShrink: 1
  },
  completedBadge: {
    marginLeft: 2
  },
  hivemindTrackPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
    marginBottom: 8,
    maxWidth: '100%'
  },
  hivemindTrackPillText: {
    fontSize: 11.5,
    fontWeight: '700',
    letterSpacing: 0.2,
    flexShrink: 1
  },
  escalationGridContainer: {
    width: '100%',
    borderRadius: radius.md,
    borderWidth: 1,
    overflow: 'hidden',
    marginVertical: 8
  },
  escalationRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 88
  },
  escalationLeftCol: {
    width: '62%',
    paddingHorizontal: 12,
    paddingVertical: 10,
    justifyContent: 'center'
  },
  escalationStageLabel: {
    fontSize: 10.5,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginBottom: 4
  },
  escalationCaptionText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '800',
    letterSpacing: 0.15
  },
  escalationRightCol: {
    width: '38%',
    borderLeftWidth: 2,
    paddingHorizontal: 8,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  escalationGlowOrb: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 5
  },
  escalationVisualBadge: {
    fontSize: 10.5,
    fontWeight: '800',
    letterSpacing: 0.4,
    textTransform: 'uppercase'
  },
  escalationVisualSubtitle: {
    color: 'rgba(255, 255, 255, 0.78)',
    fontSize: 9.5,
    fontWeight: '600',
    marginTop: 1
  },
  simulatedRepliesWrapper: {
    marginTop: 4,
    marginBottom: 8
  },
  simulatedRepliesToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: 1
  },
  simulatedRepliesToggleText: {
    fontSize: 12.5,
    fontWeight: '700'
  },
  simulatedRepliesList: {
    marginTop: 8,
    gap: 8
  },
  simulatedReplyCard: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: radius.sm,
    borderWidth: 1
  },
  simulatedReplyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
    flexWrap: 'wrap'
  },
  simulatedReplyHandle: {
    fontSize: 11.5,
    fontWeight: '700'
  },
  simulatedReplyBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill
  },
  simulatedReplyBadgeText: {
    fontSize: 10,
    fontWeight: '700'
  },
  simulatedReplyUpvotes: {
    fontSize: 10.5,
    fontWeight: '600',
    marginLeft: 'auto'
  },
  simulatedReplyBody: {
    fontSize: 13,
    lineHeight: 18.5
  },
  hivemindDoneChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexShrink: 0
  },
  hivemindDoneChipText: {
    fontSize: 11.5,
    fontWeight: '800'
  },
  youtubeInlinePlayerShell: {
    width: '100%',
    borderRadius: radius.md,
    overflow: 'hidden',
    borderWidth: 1,
    marginTop: 6,
    marginBottom: 8
  },
  youtubeInlineControlBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: 1,
    gap: 8
  },
  youtubeInlineControlLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0
  },
  youtubeInlineControlTitle: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1
  },
  youtubeInlineControlActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0
  },
  youtubeInlineActionBtn: {
    paddingHorizontal: 6,
    paddingVertical: 3
  },
  youtubeInlineActionText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  youtubeInlineCloseBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  youtubeInlineCloseText: {
    fontSize: 11.5,
    fontWeight: '700'
  },
  youtubePlayScrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.16)'
  },
  youtubePlayCircle: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.88)',
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
    elevation: 6
  },
  youtubePlayPill: {
    position: 'absolute',
    bottom: 10,
    left: 10,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.78)',
    borderColor: 'rgba(255, 255, 255, 0.22)',
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill
  },
  youtubePlayPillText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.15
  },
  youtubeCommunityMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
    marginBottom: 6
  },
  youtubeCommunityMetaText: {
    fontSize: 12,
    fontWeight: '500'
  },
  tasteFeedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: 1,
    marginBottom: 8
  },
  tasteFeedbackLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0
  },
  tasteFeedbackText: {
    fontSize: 11.5,
    fontWeight: '700',
    flexShrink: 1
  },
  muteSourcePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexShrink: 0,
    maxWidth: 220
  },
  muteSourcePillText: {
    fontSize: 11,
    fontWeight: '700',
    flexShrink: 1
  },
  editorialImageFallback: {
    flex: 1,
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    gap: 6
  },
  editorialImageFallbackIcon: {
    opacity: 0.55
  },
  editorialImageFallbackText: {
    fontSize: 12,
    fontWeight: '600',
    opacity: 0.72,
    textAlign: 'center',
    maxWidth: '85%'
  },
  youtubeImageFallbackHeader: {
    position: 'absolute',
    top: 10,
    left: 12,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center'
  }
});

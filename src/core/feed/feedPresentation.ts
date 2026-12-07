export interface FeedPresentation<T> {
  scope: string;
  items: T[];
}

export function holdFeedPresentation<T>(
  previous: FeedPresentation<T>,
  latest: FeedPresentation<T>,
  reading: boolean
): FeedPresentation<T> {
  return reading && previous.scope === latest.scope ? previous : latest;
}

export function formatCurationLabel(curatedAt?: string): string {
  if (!curatedAt) return 'Kuratiert';
  const date = new Date(curatedAt);
  if (isNaN(date.getTime())) return 'Kuratiert';
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `Kuratiert am ${day}.${month}.`;
}

function normalizePresentationTitle(title?: string): string {
  return (title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizePresentationUrl(url?: string): string {
  return (url || '').trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * Prepends newly revealed items guaranteed at the top of the feed without duplicate IDs,
 * canonical URLs, or normalized titles.
 */
export function prependRevealedItems<T extends { id: string; title?: string; canonicalUrl?: string }>(
  items: T[],
  revealedItems: T[]
): T[] {
  if (revealedItems.length === 0) return items;
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const seenUrls = new Set<string>();
  const uniqueRevealed: T[] = [];

  for (const rev of revealedItems) {
    if (seenIds.has(rev.id)) continue;
    const normTitle = normalizePresentationTitle(rev.title);
    const normUrl = normalizePresentationUrl(rev.canonicalUrl);
    if (normTitle.length >= 12 && seenTitles.has(normTitle)) continue;
    if (normUrl && seenUrls.has(normUrl)) continue;
    seenIds.add(rev.id);
    if (normTitle.length >= 12) seenTitles.add(normTitle);
    if (normUrl) seenUrls.add(normUrl);
    uniqueRevealed.push(rev);
  }

  const remaining = items.filter(i => {
    if (seenIds.has(i.id)) return false;
    const normTitle = normalizePresentationTitle(i.title);
    if (normTitle.length >= 12 && seenTitles.has(normTitle)) return false;
    const normUrl = normalizePresentationUrl(i.canonicalUrl);
    if (normUrl && seenUrls.has(normUrl)) return false;
    return true;
  });

  return [...uniqueRevealed, ...remaining];
}

export interface ScrollFreezeResult<T extends { id: string }> {
  items: T[];
  queuedArrivals: T[];
}

/**
 * Hard Scroll-Freeze:
 * When scrollOffsetY > threshold (default 80px), freezes the visible item order
 * to prevent background re-orders or prepends from shifting the screen.
 * In-place card updates (upvotes, bookmarks) are applied cleanly, while new
 * background arrivals are queued into queuedArrivals.
 */
export function applyScrollFreeze<T extends { id: string }>(
  currentRendered: T[],
  incomingItems: T[],
  scrollOffsetY: number,
  existingQueuedArrivals: T[] = [],
  threshold = 80
): ScrollFreezeResult<T> {
  if (scrollOffsetY <= threshold || currentRendered.length === 0) {
    return {
      items: incomingItems,
      queuedArrivals: []
    };
  }

  // Scrolled down (scrollOffsetY > threshold): FREEZE visible order against top insertions
  const currentIdSet = new Set(currentRendered.map(i => i.id));
  const incomingMap = new Map(incomingItems.map(i => [i.id, i]));

  // Locate the furthest rendered index in incomingItems so pure tail appends (infinite scroll pagination)
  // extend cleanly below the viewport instead of being mistaken for "new top arrivals".
  let maxRenderedIdx = -1;
  for (let i = 0; i < incomingItems.length; i++) {
    if (currentIdSet.has(incomingItems[i].id)) {
      maxRenderedIdx = i;
    }
  }

  // In-place updates for already rendered items (preserves exact order)
  const frozenItems: T[] = currentRendered.map(item => {
    return incomingMap.get(item.id) || item;
  });

  const tailAppends: T[] = [];
  const topArrivals: T[] = [];
  for (let i = 0; i < incomingItems.length; i++) {
    const candidate = incomingItems[i];
    if (currentIdSet.has(candidate.id)) continue;
    if (maxRenderedIdx >= 0 && i > maxRenderedIdx) {
      tailAppends.push(candidate);
    } else {
      topArrivals.push(candidate);
    }
  }

  const existingQueuedIds = new Set(existingQueuedArrivals.map(i => i.id));
  const newlyQueued = topArrivals.filter(item => !existingQueuedIds.has(item.id));

  return {
    items: tailAppends.length > 0 ? [...frozenItems, ...tailAppends] : frozenItems,
    queuedArrivals: [...existingQueuedArrivals, ...newlyQueued]
  };
}

export interface InitialViewportLockResult<T extends { id: string }> {
  lockedOrderIds: string[];
  hasCommittedInitialViewport: boolean;
  orderedItems: T[];
  queuedArrivals: T[];
}

/**
 * Initial Viewport Lock (Zero-Flicker Boot):
 * Commits `lockedOrderIds` immediately on the very first non-empty render (`incomingItems.length > 0`)
 * EVEN when `scrollOffsetY === 0` at the top of the screen.
 * Subsequent background arrivals are queued into `queuedArrivals` instead of replacing or reordering
 * the user's visible top viewport cards.
 */
export function applyInitialViewportLock<T extends { id: string }>(
  currentLockedOrderIds: string[],
  hasCommittedInitialViewport: boolean,
  incomingItems: T[],
  existingQueuedArrivals: T[] = [],
  lockCount: number = 12
): InitialViewportLockResult<T> {
  if (incomingItems.length === 0) {
    return {
      lockedOrderIds: currentLockedOrderIds,
      hasCommittedInitialViewport,
      orderedItems: [],
      queuedArrivals: existingQueuedArrivals
    };
  }

  // First non-empty render in this scope: commit initial viewport order immediately at scrollOffsetY >= 0
  if (!hasCommittedInitialViewport || currentLockedOrderIds.length === 0) {
    const initialIds = incomingItems.slice(0, lockCount).map(item => item.id);
    return {
      lockedOrderIds: initialIds,
      hasCommittedInitialViewport: true,
      orderedItems: incomingItems,
      queuedArrivals: existingQueuedArrivals
    };
  }

  const lockedSet = new Set(currentLockedOrderIds);
  const incomingMap = new Map(incomingItems.map(item => [item.id, item]));

  // Keep locked top cards in their exact committed order (allowing in-place enrichment updates)
  const lockedTopCards: T[] = [];
  for (const id of currentLockedOrderIds) {
    const match = incomingMap.get(id);
    if (match) {
      lockedTopCards.push(match);
    }
  }

  // Any new items that tried to enter the top `lockCount` slots are queued into `queuedArrivals`
  const incomingTopNew = incomingItems.slice(0, lockCount).filter(item => !lockedSet.has(item.id));
  const existingQueuedIds = new Set(existingQueuedArrivals.map(item => item.id));
  const newlyQueued = incomingTopNew.filter(item => !existingQueuedIds.has(item.id));
  const nextQueued = [...existingQueuedArrivals, ...newlyQueued];
  const queuedIdSet = new Set(nextQueued.map(item => item.id));

  // Remaining tail items follow after the locked top viewport
  const tailCards = incomingItems.filter(item => !lockedSet.has(item.id) && !queuedIdSet.has(item.id));

  return {
    lockedOrderIds: currentLockedOrderIds,
    hasCommittedInitialViewport: true,
    orderedItems: [...lockedTopCards, ...tailCards],
    queuedArrivals: nextQueued
  };
}

export interface ImmutableSessionLockOptions {
  preserveRenderedContent?: boolean;
  dismissedIds?: ReadonlySet<string>;
}

export interface ImmutableSessionLockResult<T extends { id: string }> {
  items: T[];
  queuedArrivals: T[];
}

/**
 * Immutable Session Feed Lock:
 * Once cards are rendered in a session, keeps their order and editorial content
 * strictly immutable across background re-ranks, late seenIds hydration, Cloud Sync,
 * or AI newsroom updates — even at scrollOffsetY === 0.
 */
export function applyImmutableSessionLock<T extends {
  id: string;
  upvotesCount?: number;
  cardTakeaways?: string[];
  communityHighlights?: unknown[];
}>(
  sessionRendered: T[],
  incomingItems: T[],
  existingQueuedArrivals: T[] = [],
  options: ImmutableSessionLockOptions = {}
): ImmutableSessionLockResult<T> {
  if (sessionRendered.length === 0) {
    return {
      items: incomingItems,
      queuedArrivals: []
    };
  }

  const preserveRenderedContent = options.preserveRenderedContent !== false;
  const dismissedIds = options.dismissedIds;

  const survivingRendered = dismissedIds
    ? sessionRendered.filter(item => !dismissedIds.has(item.id))
    : sessionRendered;

  const renderedIdSet = new Set(survivingRendered.map(item => item.id));
  const incomingMap = new Map(incomingItems.map(item => [item.id, item]));

  let maxRenderedIdx = -1;
  for (let i = 0; i < incomingItems.length; i++) {
    if (renderedIdSet.has(incomingItems[i].id)) {
      maxRenderedIdx = i;
    }
  }

  const lockedItems: T[] = survivingRendered.map(renderedItem => {
    const incoming = incomingMap.get(renderedItem.id);
    if (!incoming) {
      return renderedItem;
    }
    if (!preserveRenderedContent) {
      return incoming;
    }

    const nextUpvotes = incoming.upvotesCount;
    const upvotesChanged = nextUpvotes !== undefined && nextUpvotes !== renderedItem.upvotesCount;

    const prevTakeawaysEmpty = !renderedItem.cardTakeaways || renderedItem.cardTakeaways.length === 0;
    const incomingTakeawaysPopulated = Array.isArray(incoming.cardTakeaways) && incoming.cardTakeaways.length > 0;
    const takeawaysUpdated = prevTakeawaysEmpty && incomingTakeawaysPopulated;

    const prevHighlightsEmpty = !renderedItem.communityHighlights || renderedItem.communityHighlights.length === 0;
    const incomingHighlightsPopulated = Array.isArray(incoming.communityHighlights) && incoming.communityHighlights.length > 0;
    const highlightsUpdated = prevHighlightsEmpty && incomingHighlightsPopulated;

    if (!upvotesChanged && !takeawaysUpdated && !highlightsUpdated) {
      return renderedItem;
    }

    return {
      ...renderedItem,
      ...(upvotesChanged ? { upvotesCount: nextUpvotes } : {}),
      ...(takeawaysUpdated ? { cardTakeaways: incoming.cardTakeaways } : {}),
      ...(highlightsUpdated ? { communityHighlights: incoming.communityHighlights } : {})
    };
  });

  const tailAppends: T[] = [];
  const topArrivals: T[] = [];
  for (let i = 0; i < incomingItems.length; i++) {
    const candidate = incomingItems[i];
    if (dismissedIds?.has(candidate.id) || renderedIdSet.has(candidate.id)) {
      continue;
    }
    if (maxRenderedIdx >= 0 && i > maxRenderedIdx) {
      tailAppends.push(candidate);
    } else {
      topArrivals.push(candidate);
    }
  }

  const queuedMap = new Map<string, T>();
  for (const existing of existingQueuedArrivals) {
    if (dismissedIds?.has(existing.id) || renderedIdSet.has(existing.id)) continue;
    if (!queuedMap.has(existing.id)) {
      queuedMap.set(existing.id, existing);
    }
  }
  for (const arrival of topArrivals) {
    if (!queuedMap.has(arrival.id)) {
      queuedMap.set(arrival.id, arrival);
    }
  }

  return {
    items: tailAppends.length > 0 ? [...lockedItems, ...tailAppends] : lockedItems,
    queuedArrivals: Array.from(queuedMap.values())
  };
}

export interface ArrivalsBannerState {
  isVisible: boolean;
  anchorScrollY: number | null;
  dismissedAtCount: number;
  lastSeenPendingCount: number;
}

export const INITIAL_ARRIVALS_BANNER_STATE: ArrivalsBannerState = {
  isVisible: false,
  anchorScrollY: null,
  dismissedAtCount: 0,
  lastSeenPendingCount: 0
};

export const ARRIVALS_BANNER_MIN_SCROLL_Y = 520;
export const ARRIVALS_BANNER_AUTO_HIDE_DELTA_Y = 780;

/**
 * Calm, scroll-sensitive visibility state machine for the "neue Beiträge" badge:
 * 1. Hidden near top of stream (< 520px) so the opening viewport stays completely quiet.
 * 2. Appears softly once the user has scrolled into the reading zone (>= 520px).
 * 3. Automatically hides again after scrolling ~780px deeper so it never lingers over reading.
 * 4. Resets when pendingCount drops to 0 (tapped / revealed) or grows for genuinely new arrivals.
 */
export function evaluateArrivalsBannerVisibility(
  prev: ArrivalsBannerState,
  pendingCount: number,
  scrollY: number
): ArrivalsBannerState {
  if (pendingCount <= 0) {
    if (!prev.isVisible && prev.anchorScrollY === null && prev.dismissedAtCount === 0 && prev.lastSeenPendingCount === 0) {
      return prev;
    }
    return { ...INITIAL_ARRIVALS_BANNER_STATE };
  }

  // If more truly new arrivals came in after auto-hiding, allow showing once again
  const effectiveDismissedAtCount = pendingCount > prev.lastSeenPendingCount && prev.dismissedAtCount > 0 && pendingCount > prev.dismissedAtCount
    ? 0
    : prev.dismissedAtCount;

  if (effectiveDismissedAtCount > 0 && pendingCount <= effectiveDismissedAtCount) {
    return prev.isVisible || prev.lastSeenPendingCount !== pendingCount
      ? {
          isVisible: false,
          anchorScrollY: null,
          dismissedAtCount: effectiveDismissedAtCount,
          lastSeenPendingCount: pendingCount
        }
      : prev;
  }

  // User hasn't scrolled meaningfully yet -> keep banner quietly hidden
  if (scrollY < ARRIVALS_BANNER_MIN_SCROLL_Y) {
    if (!prev.isVisible && prev.anchorScrollY === null && prev.lastSeenPendingCount === pendingCount) {
      return prev;
    }
    return {
      isVisible: false,
      anchorScrollY: null,
      dismissedAtCount: effectiveDismissedAtCount,
      lastSeenPendingCount: pendingCount
    };
  }

  // User is in the reading zone (>= 520px): start anchor window or check auto-hide threshold
  const anchorY = prev.anchorScrollY ?? scrollY;
  if (scrollY - anchorY >= ARRIVALS_BANNER_AUTO_HIDE_DELTA_Y) {
    return {
      isVisible: false,
      anchorScrollY: null,
      dismissedAtCount: pendingCount,
      lastSeenPendingCount: pendingCount
    };
  }

  if (prev.isVisible && prev.anchorScrollY === anchorY && prev.lastSeenPendingCount === pendingCount) {
    return prev;
  }

  return {
    isVisible: true,
    anchorScrollY: anchorY,
    dismissedAtCount: 0,
    lastSeenPendingCount: pendingCount
  };
}

export function formatRelativeTime(isoString?: string, referenceNow: Date = new Date()): string {
  if (!isoString) return 'Heute';
  try {
    const pubDate = new Date(isoString);
    if (isNaN(pubDate.getTime())) return 'Heute';
    const diffMs = referenceNow.getTime() - pubDate.getTime();
    if (diffMs < 0) return 'Gerade eben';
    const diffMinutes = Math.floor(diffMs / (1000 * 60));
    if (diffMinutes < 5) return 'Gerade eben';
    if (diffMinutes < 60) return `vor ${diffMinutes} Min.`;
    const diffHours = Math.floor(diffMinutes / 60);
    // Overnight recent (< 16h) outputs "vor X Std."
    if (diffHours < 16) return `vor ${diffHours} Std.`;

    // Compare full local calendar date (never just day-of-month across months)
    const startOfToday = new Date(referenceNow.getFullYear(), referenceNow.getMonth(), referenceNow.getDate()).getTime();
    const startOfPubDay = new Date(pubDate.getFullYear(), pubDate.getMonth(), pubDate.getDate()).getTime();
    const calendarDayDiff = Math.round((startOfToday - startOfPubDay) / (24 * 3600 * 1000));

    if (calendarDayDiff === 0 && diffHours < 24) return `vor ${diffHours} Std.`;
    if (calendarDayDiff === 1 && diffHours < 48) return 'gestern';
    const diffDays = Math.max(1, calendarDayDiff > 0 ? calendarDayDiff : Math.floor(diffHours / 24));
    if (diffDays < 7) return `vor ${diffDays} Tagen`;
    return pubDate.toLocaleDateString('de-DE', {
      day: 'numeric',
      month: 'short',
      ...(pubDate.getFullYear() !== referenceNow.getFullYear() ? { year: 'numeric' as const } : {})
    });
  } catch {
    return 'Heute';
  }
}


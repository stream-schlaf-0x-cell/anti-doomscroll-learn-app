import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { ReadingInteraction } from '../domain/types';
import { libraryRepository } from '../data/libraryRepository';

export interface UseReadingProgressControllerParams {
  latestInteractionsRef: MutableRefObject<Record<string, ReadingInteraction>>;
  setInteractions: Dispatch<SetStateAction<Record<string, ReadingInteraction>>>;
  storageGenerationRef: MutableRefObject<number>;
  onArticleCompleted?: (itemId: string) => void;
}

export interface ReadingProgressController {
  updateReadingProgress: (id: string, percent: number) => Promise<void>;
  flushReadingProgress: () => Promise<void>;
  cancelPendingReadingProgress: () => void;
}

/**
 * Manages optimistic UI updates and 800ms-debounced persistence of article reading progress,
 * guarded by a storage generation counter so full resets cleanly discard stale writes.
 */
export function useReadingProgressController({
  latestInteractionsRef,
  setInteractions,
  storageGenerationRef,
  onArticleCompleted
}: UseReadingProgressControllerParams): ReadingProgressController {
  const pendingProgressRef = useRef<{
    id: string;
    percent: number;
    furthest: number;
    wasEligible: boolean;
    generation: number;
  } | null>(null);
  const progressDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completedNotifiedIdsRef = useRef<Set<string>>(new Set());
  const onArticleCompletedRef = useRef(onArticleCompleted);
  onArticleCompletedRef.current = onArticleCompleted;

  const cancelPendingReadingProgress = useCallback(() => {
    if (progressDebounceTimerRef.current) {
      clearTimeout(progressDebounceTimerRef.current);
      progressDebounceTimerRef.current = null;
    }
    pendingProgressRef.current = null;
    completedNotifiedIdsRef.current.clear();
  }, []);

  // Flush pending reading progress immediately to persistent storage
  const flushReadingProgress = useCallback(async () => {
    if (progressDebounceTimerRef.current) {
      clearTimeout(progressDebounceTimerRef.current);
      progressDebounceTimerRef.current = null;
    }
    const pending = pendingProgressRef.current;
    pendingProgressRef.current = null;
    if (!pending || pending.generation !== storageGenerationRef.current) return;
    const { id, percent, furthest, wasEligible, generation } = pending;
    try {
      const updated = await libraryRepository.updateProgress(id, percent, furthest);
      if (generation !== storageGenerationRef.current) return;
      setInteractions(prev => {
        if (generation !== storageGenerationRef.current) return prev;
        const latest = prev[id] ?? updated;
        const next = {
          ...prev,
          [id]: {
            ...latest,
            furthestPositionPercent: Math.max(latest.furthestPositionPercent ?? 0, updated.furthestPositionPercent ?? 0),
            completedAt: latest.completedAt ?? updated.completedAt
          }
        };
        latestInteractionsRef.current = next;
        return next;
      });
      if (furthest >= 95 && wasEligible && !completedNotifiedIdsRef.current.has(id)) {
        completedNotifiedIdsRef.current.add(id);
        onArticleCompletedRef.current?.(id);
      }
    } catch (err) {
      console.warn('Lesefortschritt konnte nicht persistiert werden', err);
    }
  }, [latestInteractionsRef, setInteractions, storageGenerationRef]);

  const updateReadingProgress = useCallback(
    async (id: string, percent: number) => {
      if (!Number.isFinite(percent)) return;
      const position = Math.max(0, Math.min(100, Math.round(percent)));
      if (pendingProgressRef.current && pendingProgressRef.current.id !== id) {
        void flushReadingProgress();
      }
      const pending = pendingProgressRef.current;
      const previous = latestInteractionsRef.current[id];
      if ((pending?.percent ?? previous?.progressPercent) === position) return;
      pendingProgressRef.current = {
        id,
        percent: position,
        furthest: Math.max(pending?.furthest ?? 0, position),
        wasEligible: pending?.wasEligible ?? (!previous?.completedAt && (previous?.furthestPositionPercent ?? 0) < 95),
        generation: storageGenerationRef.current
      };

      // Track the actual resume point independently from the maximum reached.
      setInteractions(prev => {
        const existing = prev[id] ?? {
          itemId: id,
          saved: false,
          userNotes: [],
          progressPercent: 0,
          furthestPositionPercent: 0
        };
        const next = {
          ...prev,
          [id]: {
            ...existing,
            progressPercent: position,
            furthestPositionPercent: Math.max(existing.furthestPositionPercent ?? 0, position)
          }
        };
        latestInteractionsRef.current = next;
        return next;
      });

      if (progressDebounceTimerRef.current) clearTimeout(progressDebounceTimerRef.current);
      progressDebounceTimerRef.current = setTimeout(() => void flushReadingProgress(), 800);
    },
    [flushReadingProgress, latestInteractionsRef, setInteractions, storageGenerationRef]
  );

  useEffect(() => {
    return () => {
      if (progressDebounceTimerRef.current) {
        clearTimeout(progressDebounceTimerRef.current);
        progressDebounceTimerRef.current = null;
      }
    };
  }, []);

  return {
    updateReadingProgress,
    flushReadingProgress,
    cancelPendingReadingProgress
  };
}

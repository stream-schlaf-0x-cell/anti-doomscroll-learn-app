import { FeedItem, FeedItemSchema } from '../domain/types';
import { FeedOperationResult, defaultFeedOperationManager, FeedOperationType, FeedOperationTelemetry } from './FeedOperationManager';

export interface MergeOptions {
  operationType?: FeedOperationType;
  operationId?: string;
  pinInserted?: boolean;
  pinUpdated?: boolean;
  telemetry?: FeedOperationTelemetry;
  onProgress?: (stage: string, progressFraction: number) => void;
}

export interface MergeExecutionResult {
  mergedItems: FeedItem[];
  operationResult: FeedOperationResult;
}

/**
 * FeedMergeService: Performs atomic, idempotent feed ingestion with strict validation,
 * deduplication, and accurate operation result reporting.
 */
export class FeedMergeService {
  /**
   * Merges incoming candidate items into current items.
   * Guarantees that:
   * 1. Genuinely new items are counted as inserted.
   * 2. Existing identical items are counted as duplicate.
   * 3. Existing items with fresh updates are counted as updated.
   * 4. Corrupted / invalid items are counted as rejected.
   * 5. Newly inserted items appear at the top when pinned.
   */
  public static merge(
    currentItems: FeedItem[],
    candidates: FeedItem[],
    options: MergeOptions = {}
  ): MergeExecutionResult {
    const opType = options.operationType || 'manual_refresh';
    const opManager = defaultFeedOperationManager;
    const trackedOp = opManager.startOperation(opType, options.operationId);

    options.onProgress?.('1/3: Artikelkandidaten prüfen …', 0.33);

    const normalizeTitleKey = (title: string): string =>
      title.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const normalizeUrlKey = (url: string): string =>
      url.trim().toLowerCase().replace(/\/+$/, '');

    const existingMap = new Map<string, FeedItem>();
    const existingUrlMap = new Map<string, string>(); // normalized canonicalUrl -> id
    const existingTitleMap = new Map<string, string>(); // normalized clean title -> id

    for (const item of currentItems) {
      existingMap.set(item.id, item);
      if (item.canonicalUrl) {
        existingUrlMap.set(normalizeUrlKey(item.canonicalUrl), item.id);
      }
      const cleanTitle = normalizeTitleKey(item.title);
      if (cleanTitle.length > 5) {
        existingTitleMap.set(cleanTitle, item.id);
      }
    }

    const insertedIds: string[] = [];
    const updatedIds: string[] = [];
    const rejectedReasons: Record<string, number> = options.telemetry?.rejectedCount
      ? { gatekeeper: options.telemetry.rejectedCount }
      : {};
    let duplicateCount = options.telemetry?.duplicateCount ?? 0;
    let rejectedCount = options.telemetry?.rejectedCount ?? 0;

    options.onProgress?.('2/3: Duplikate und Rauschen filtern …', 0.66);

    for (const cand of candidates) {
      // 1. Schema Validation
      const safeParsed = FeedItemSchema.safeParse(cand);
      if (!safeParsed.success) {
        rejectedCount++;
        rejectedReasons['schema_invalid'] = (rejectedReasons['schema_invalid'] || 0) + 1;
        continue;
      }
      const validatedItem = safeParsed.data;

      // 2. Exact or Canonical Match Check
      const existingById = existingMap.get(validatedItem.id);
      const normUrl = validatedItem.canonicalUrl ? normalizeUrlKey(validatedItem.canonicalUrl) : '';
      const normTitle = normalizeTitleKey(validatedItem.title);
      const existingByUrl = normUrl
        ? existingMap.get(existingUrlMap.get(normUrl) || '')
        : undefined;
      const existingByTitle = normTitle.length > 5
        ? existingMap.get(existingTitleMap.get(normTitle) || '')
        : undefined;

      const existingMatch = existingById || existingByUrl || existingByTitle;

      if (existingMatch) {
        // A reliable publication timestamp can arrive after an undated RSS stub.
        const hasBetterDate = existingMatch.publicationDateReliable === false &&
          validatedItem.publicationDateReliable !== false && Number.isFinite(Date.parse(validatedItem.publishedAt));
        const isContentChanged =
          hasBetterDate ||
          (validatedItem.imageUrl !== undefined && validatedItem.imageUrl !== existingMatch.imageUrl) ||
          (validatedItem.space !== undefined && validatedItem.space !== existingMatch.space) ||
          (validatedItem.cardTakeaways !== undefined &&
            JSON.stringify(validatedItem.cardTakeaways) !== JSON.stringify(existingMatch.cardTakeaways)) ||
          (validatedItem.communityHighlights !== undefined &&
            JSON.stringify(validatedItem.communityHighlights) !== JSON.stringify(existingMatch.communityHighlights)) ||
          validatedItem.articleBody !== existingMatch.articleBody ||
          validatedItem.body !== existingMatch.body ||
          validatedItem.title !== existingMatch.title ||
          validatedItem.subtitle !== existingMatch.subtitle ||
          validatedItem.feedText !== existingMatch.feedText ||
          validatedItem.keyInsight !== existingMatch.keyInsight ||
          validatedItem.didacticTransfer !== existingMatch.didacticTransfer ||
          validatedItem.primaryTopic !== existingMatch.primaryTopic ||
          validatedItem.topics.join('|') !== existingMatch.topics.join('|') ||
          validatedItem.curationScore !== existingMatch.curationScore;

        if (isContentChanged) {
          const firstSeenAt = existingMatch.firstSeenAt || existingMatch.publishedAt;
          const publicationDateReliable = hasBetterDate ? true :
            (existingMatch.publicationDateReliable ?? validatedItem.publicationDateReliable);
          const publishedAt = hasBetterDate ? validatedItem.publishedAt : existingMatch.publishedAt;
          const historicalYearOrEra = existingMatch.historicalYearOrEra || validatedItem.historicalYearOrEra;

          const mergedItem: FeedItem = {
            ...existingMatch,
            ...validatedItem,
            id: existingMatch.id, // Keep established ID
            publishedAt,
            publicationDateReliable,
            firstSeenAt,
            historicalYearOrEra,
            isNewlyCurated: true,
            curatedAt: new Date().toISOString()
          };
          existingMap.set(existingMatch.id, mergedItem);
          if (mergedItem.canonicalUrl) existingUrlMap.set(normalizeUrlKey(mergedItem.canonicalUrl), mergedItem.id);
          if (normTitle.length > 5) existingTitleMap.set(normTitle, mergedItem.id);
          updatedIds.push(existingMatch.id);
        } else {
          duplicateCount++;
        }
      } else {
        // Truly New Item!
        const nowIso = new Date().toISOString();
        const flaggedItem: FeedItem = {
          ...validatedItem,
          firstSeenAt: validatedItem.firstSeenAt || nowIso,
          isNewlyCurated: true,
          curatedAt: nowIso
        };

        existingMap.set(flaggedItem.id, flaggedItem);
        if (flaggedItem.canonicalUrl) {
          existingUrlMap.set(normalizeUrlKey(flaggedItem.canonicalUrl), flaggedItem.id);
        }
        const flaggedTitleKey = normalizeTitleKey(flaggedItem.title);
        if (flaggedTitleKey.length > 5) {
          existingTitleMap.set(flaggedTitleKey, flaggedItem.id);
        }

        insertedIds.push(flaggedItem.id);
      }
    }

    options.onProgress?.('3/3: Ergebnisse bewerten und einfügen …', 1.0);

    // Insertions cannot match an existing ID. Resolve each final value once
    // so a later correction within this batch is reflected at the original position.
    const mergedItems = [
      ...insertedIds.map(id => existingMap.get(id)!),
      ...currentItems.map(item => existingMap.get(item.id) ?? item)
    ];

    const operationResult = opManager.completeOperation(
      {
        operationId: trackedOp.operationId,
        fetchedCount: options.telemetry?.candidateCount ?? candidates.length,
        candidateCount: options.telemetry?.candidateCount ?? candidates.length,
        insertedCount: insertedIds.length,
        updatedCount: updatedIds.length,
        duplicateCount,
        rejectedCount,
        insertedIds,
        updatedIds,
        rejectedReasons,
        usedAI: options.telemetry?.usedAI ?? false,
        usedFallback: options.telemetry?.usedFallback ?? false,
        cacheHits: options.telemetry?.cacheHits ?? 0,
        durationMs: options.telemetry?.durationMs,
        errorClass: options.telemetry?.errorClass,
        errorMessage: options.telemetry?.errorMessage,
        modelUsed: options.telemetry?.modelUsed,
        errors: options.telemetry?.errorMessage ? [options.telemetry.errorMessage] : []
      },
      {
        pinNewItems: options.pinInserted !== false,
        pinUpdatedItems: options.pinUpdated === true
      }
    );

    return {
      mergedItems,
      operationResult
    };
  }
}

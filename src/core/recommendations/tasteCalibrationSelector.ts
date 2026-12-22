import { FeedItem, TOPIC_SPACE_MAP } from '../domain/types';
import { isDoomscrollOrOffTopicNoise, isPaywalledOrUnreadableStub } from '../enrichment/batchEnricher';

export type TasteCalibrationVerdict = 'like' | 'dislike' | 'skip';

export interface TasteCalibrationDecision {
  item: FeedItem;
  verdict: TasteCalibrationVerdict;
}

/**
 * Pure selector picking up to `count` diverse, clean cards across channels & formats
 * so 60-second calibration explores outside any single topic bubble.
 */
export function selectDiverseCalibrationCards(pool: FeedItem[], count = 10): FeedItem[] {
  const cleanPool = pool.filter(
    item =>
      Boolean(item?.id && item?.title && item.title.trim().length >= 12) &&
      !isDoomscrollOrOffTopicNoise(item) &&
      !isPaywalledOrUnreadableStub(item)
  );
  if (cleanPool.length <= count) return [...cleanPool];

  const bySpace = new Map<string, FeedItem[]>();
  const seenTitles = new Set<string>();
  const seenIds = new Set<string>();

  for (const item of cleanPool) {
    const titleKey = item.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (seenIds.has(item.id) || (titleKey.length >= 8 && seenTitles.has(titleKey))) continue;
    seenIds.add(item.id);
    if (titleKey.length >= 8) seenTitles.add(titleKey);

    const sp = item.space || TOPIC_SPACE_MAP[item.primaryTopic]?.space || 'c/serendipity';
    const list = bySpace.get(sp) || [];
    list.push(item);
    bySpace.set(sp, list);
  }

  for (const list of bySpace.values()) {
    list.sort((a, b) => {
      const commA = a.externalCommunityScore?.points ? 2 : 0;
      const commB = b.externalCommunityScore?.points ? 2 : 0;
      if (commB !== commA) return commB - commA;
      return (b.wordCount || 0) - (a.wordCount || 0);
    });
  }

  const selected: FeedItem[] = [];
  const spaceKeys = [...bySpace.keys()];
  let round = 0;
  while (selected.length < count && spaceKeys.length > 0) {
    let addedInRound = false;
    for (const sp of spaceKeys) {
      if (selected.length >= count) break;
      const bucket = bySpace.get(sp);
      if (bucket && bucket[round]) {
        selected.push(bucket[round]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round++;
  }

  return selected.slice(0, count);
}

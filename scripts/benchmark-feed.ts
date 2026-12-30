/** Run offline from the project root with node --import tsx scripts/benchmark-feed.ts. */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { DEFAULT_USER_PROFILE } from '../src/core/data/fixtures';
import { scoreFeedItem, sortFeedForDisplay } from '../src/core/domain/ranking';
import { clusterRelatedStories } from '../src/core/enrichment/batchEnricher';
import { parseReservoirPayload, parseSnapshotPayload } from '../src/core/feed/snapshotPayload';
import { selectBalancedStartupItems, selectCappedReservoirItems } from './run-pipeline';

function measure<T>(label: string, run: () => T[]): T[] {
  const times: number[] = [];
  let result: T[] = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    result = run();
    if (i >= 2) times.push(performance.now() - start);
  }
  const median = times.sort((a, b) => a - b)[3];
  console.log(`${label}  ${median.toFixed(1)} ms  (${result.length} items)`);
  return result;
}

const clock = Date.now;
for (const name of ['snapshot', 'reservoir']) {
  const raw: unknown = JSON.parse(readFileSync(`public/feed-${name}.json`, 'utf8'));
  const parse = name === 'snapshot' ? parseSnapshotPayload : parseReservoirPayload;
  const payload = parse(raw, { skipByteBudget: true });
  const now = Date.parse(payload?.generatedAt ?? '') + 4 * 3600000;
  if (!payload || !Number.isFinite(now)) throw new Error(`Invalid or undated feed-${name}.json`);
  const { items } = payload;
  console.log(name, payload.generatedAt, items.length, 'candidates');
  // Fix freshness at four hours after ingestion for comparisons across revisions.
  try {
    Date.now = () => now;
    const scored = measure('Scoring', () => items.map(item => scoreFeedItem(item, DEFAULT_USER_PROFILE)));
    const sorted = measure('For you', () => sortFeedForDisplay(scored, 'for_you', { interleave: true }));
    const first = sorted.slice(0, 12);
    console.log('First 12', new Set(first.map(i => i.primaryTopic)).size, 'topics',
      new Set(first.map(i => i.sourceDomain).filter(Boolean)).size, 'domains');
    if (name === 'reservoir') {
      measure('Reservoir selection', () => selectCappedReservoirItems(items));
      measure('Startup selection', () => selectBalancedStartupItems(items, now));
      measure('Story clustering', () => clusterRelatedStories(items));
    }
  } finally {
    Date.now = clock;
  }
}

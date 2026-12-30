import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PROFILE as profile } from '../src/core/data/fixtures';
import { REAL_KNOWLEDGE_VAULT } from '../src/core/data/realKnowledgeVault';
import { FeedItem, TopicTag } from '../src/core/domain/types';
import {
  areFeedCardPropsEqual,
  interleaveSerendipitySlot,
  isArdSource,
  isSaxonyRegionalItem,
  scoreFeedItem,
  sortFeedForDisplay
} from '../src/core/domain/ranking';
import { clusterRelatedStories, readerTextForItem, sanitizeCuratedFeedItem, stripPublisherBoilerplate } from '../src/core/enrichment/batchEnricher';
import { RecursiveLearningEngine } from '../src/core/recommendations/recursiveLearningEngine';
import { buildHoloReadingCopy } from '../src/core/export/holoReader';
import { FeedMergeService } from '../src/core/feed/FeedMergeService';
import { LocalLibraryRepository } from '../src/core/data/libraryRepository';
import { AtemStorage, MemoryStorageDriver } from '../src/core/data/storage';
import { stripLemmyPrefix } from '../src/core/ingestion/lemmyText';
import { selectCappedReservoirItems } from '../scripts/run-pipeline';

function article(id: string, primaryTopic: TopicTag, fields: Partial<FeedItem> = {}): FeedItem {
  const title = 'Wie wir unsere Gewohnheiten ändern';
  const text = 'Beobachtungen und Beispiele aus dem Alltag. '.repeat(30);
  return {
    ...REAL_KNOWLEDGE_VAULT[0],
    id, primaryTopic, topics: [primaryTopic], title, subtitle: '', body: text, articleBody: text,
    feedText: text.slice(0, 180), wordCount: 210, format: 'long_invitation', space: undefined,
    isChallengingPerspective: false, isDemonstration: false, isStaticFallback: false,
    isDailyEdition: false, publicationDateReliable: true, publishedAt: new Date().toISOString(),
    sourceDomain: id + '.org', canonicalUrl: 'https://' + id + '.org/story',
    sourceReferences: [{ publisher: id, title, originalUrl: 'https://' + id + '.org/story',
      retrievalTimestamp: new Date().toISOString(), isVerified: true }],
    curationScore: undefined, evidenceTier: 'permitted_full_text', ...fields
  };
}

test('A genuine connection in the text outranks a source tag alone, respecting personal weights', () => {
  const plain = article('essay', 'book_mastery');
  const bridge = { ...plain, title: 'Urteilskraft im Deutschunterricht' };
  const lower = { ...profile, derivedWeights: { german_didactics: 0.1, philosophy_ethics: 0.1 } };
  const result = scoreFeedItem(bridge, profile);
  assert.ok(result.score > scoreFeedItem(plain, profile).score);
  assert.equal(scoreFeedItem(bridge, lower).score, scoreFeedItem(plain, lower).score);
  assert.ok(result.scoreBreakdown.whyFactors.some(s => s.includes('Philosophie') && s.includes('Schule')));
  const mention = scoreFeedItem({ ...plain, title: 'The meaning of life',
    feedText: 'Even great teachers cannot answer this question for us.' }, profile);
  assert.ok(!mention.scoreBreakdown.whyFactors.some(reason => reason.includes('Schule')));
});

test('Clickbait is actually downranked and an image alone does not outrank a substantial essay', () => {
  const essay = article('essay', 'philosophy_ethics', { imageUrl: undefined });
  const clickbait = { ...essay, id: 'bait', title: 'Du wirst es nicht glauben!!' };
  assert.ok(scoreFeedItem(clickbait, profile).score < scoreFeedItem(essay, profile).score * 0.85);
  const ticker = { ...essay, id: 'brief', title: 'Marktbericht zum Börsenschluss', body: 'Kurzmeldung',
    articleBody: 'Kurzmeldung', wordCount: 12, imageUrl: 'https://test.org/photo.jpg', hasAuthenticImage: true };
  const pool = [ticker, essay, { ...ticker, id: 'second' }].map(i => scoreFeedItem(i, profile));
  assert.equal(sortFeedForDisplay(pool, 'for_you')[0].id, essay.id);
});

test('Discovery gives an unseen, substantive new subject space without promoting stubs, mutes or downvotes', () => {
  const base = Array.from({ length: 7 }, (_, index) =>
    scoreFeedItem(article('base' + index, index % 2 ? 'ai_apple' : 'philosophy_ethics'), profile));
  const stub = scoreFeedItem(article('stub', 'art_aesthetics', {
    body: 'Link', articleBody: 'Link', feedText: 'Link', evidenceTier: 'metadata_only', wordCount: 20
  }), profile);
  const muted = scoreFeedItem(article('muted', 'sound_synthesis'), { ...profile, mutedSources: ['muted.org'] });
  const rejected = scoreFeedItem(article('no', 'german_didactics'), profile, {
    no: { itemId: 'no', voteScore: -1, userNotes: [], saved: false, progressPercent: 0, furthestPositionPercent: 0 }
  });
  const fresh = scoreFeedItem(article('discovery', 'contemplation_mind'), profile);
  const seen = scoreFeedItem(article('seen', 'book_mastery'), profile);
  const pool = [...base, stub, muted, rejected, seen, fresh];
  const result = interleaveSerendipitySlot(pool, new Set(['seen']));
  assert.equal(result[5].id, fresh.id);
  assert.ok(result[5].scoreBreakdown.whyFactors.some(s => s.includes('Perspektivwechsel')));
  assert.equal(new Set(result.map(i => i.id)).size, pool.length);
  assert.equal(pool[5].id, 'base5');
  assert.deepEqual(interleaveSerendipitySlot([...base, stub]), [...base, stub]);
});

test('Regional and broadcaster signals do not fire on false substrings', () => {
  const unrelated = article('keyboard', 'sound_synthesis', {
    sourceDomain: 'keyboard.de', canonicalUrl: 'https://keyboard.de/test', title: 'Neue Klänge aus Niedersachsen'
  });
  assert.equal(isArdSource(unrelated), false);
  assert.equal(isSaxonyRegionalItem(unrelated), false);
  assert.equal(isSaxonyRegionalItem({ ...unrelated, title: 'Sachsens Schulen' }), true);
  assert.equal(isArdSource({ ...unrelated, sourceDomain: 'www.tagesschau.de' }), true);
});

test('Video and meme overflow cannot displace the whole second round of essays from the reservoir', () => {
  const pool = Array.from({ length: 100 }, (_, idx) => article('video' + idx, 'youtube_gems', {
    format: 'youtube_gem', space: 'c/youtube'
  }));
  pool.push(...Array.from({ length: 60 }, (_, idx) => article('book' + idx, 'book_mastery', { space: 'c/books' })));
  const selected = selectCappedReservoirItems(pool, 70);
  assert.equal(selected.length, 70);
  assert.ok(selected.filter(i => i.space === 'c/books').length >= 30);
  assert.ok(selected.some(i => i.space === 'c/youtube'));
});

test('The continuous feed rewards relevant AI updates, useful practice and a different subject without adding or losing articles', () => {
  const story = (id: string, primary: TopicTag, title: string) => scoreFeedItem(article(id, primary, {
    title, estimatedReadingMinutes: 3, sourceTrustLevel: 'verified_creator', isTeachingRelated: false
  }), profile);
  const input = [
    ...Array.from({ length: 10 }, (_, n) => story('daily' + n, 'ai_apple', 'Daily link ' + n)),
    story('text', 'philosophy_ethics', 'Philosophie und Bewusstsein in der Literatur'),
    story('model', 'ai_apple', 'New open source language model released for AI agents'),
    story('practice', 'sound_synthesis', 'Field Recording Tutorial mit Ableton'),
    story('other', 'contemplation_mind', 'Compassion and the limits of meditation')
  ];
  const result = sortFeedForDisplay(input, 'for_you', { interleave: true });
  assert.equal(result.length, input.length);
  assert.deepEqual(new Set(result.map(i => i.id)), new Set(input.map(i => i.id)));
  for (const id of ['text', 'model', 'practice', 'other']) {
    assert.ok(result.slice(0, 6).some(i => i.id === id), id + ' is missing from the opening mix');
  }
  assert.ok(input.find(i => i.id === 'model')?.scoreBreakdown.whyFactors.some(s => s.includes('KI')));
});

test('Corrected dates, same-length text and takeaways reach the existing item, once', () => {
  const item = article('essay', 'book_mastery', { publicationDateReliable: false, cardTakeaways: ['Text A'] });
  const fixed = { ...item, publicationDateReliable: true, publishedAt: '2026-07-12T10:00:00.000Z' };
  const first = FeedMergeService.merge([item], [fixed]).mergedItems[0];
  assert.equal(first.publishedAt, fixed.publishedAt);
  assert.equal(first.publicationDateReliable, true);
  const update = { ...fixed, cardTakeaways: ['Text B'] };
  const next = FeedMergeService.merge([first], [update, update]);
  assert.equal(next.mergedItems.length, 1);
  assert.deepEqual(next.mergedItems[0].cardTakeaways, ['Text B']);
  const corrected = { ...update, body: update.body.replace('Alltag', 'Montag') };
  const last = FeedMergeService.merge(next.mergedItems, [corrected]);
  assert.equal(last.mergedItems[0].body, corrected.body);
  assert.equal(areFeedCardPropsEqual({ item: update }, { item: corrected }), false);
});

test('An undone vote removes its feedback but preserves independent notes, feedback and snapshot', async () => {
  const library = new LocalLibraryRepository(new AtemStorage(new MemoryStorageDriver()));
  const snapshot = { title: 'Über die Urteilskraft' };
  await library.voteItem('essay', 'up', snapshot);
  await library.addNote('essay', 'Eigener Gedanke');
  const cleared = await library.voteItem('essay', 'clear');
  assert.equal(cleared.voteScore, 0);
  assert.equal(cleared.feedback, 'neutral');
  assert.equal(cleared.upvotedAt, undefined);
  assert.deepEqual(cleared.itemSnapshot, snapshot);
  assert.equal(cleared.userNotes.length, 1);
  await library.voteItem('essay', 'down');
  await library.setFeedback('essay', 'more_depth');
  assert.equal((await library.voteItem('essay', 'clear')).feedback, 'more_depth');
});

test('Scrolling back before the debounce keeps both completion and the actual resume point', async () => {
  const library = new LocalLibraryRepository(new AtemStorage(new MemoryStorageDriver()));
  const result = await library.updateProgress('essay', 37, 96);
  assert.equal(result.progressPercent, 37);
  assert.equal(result.furthestPositionPercent, 96);
  assert.ok(result.completedAt);
  const later = await library.updateProgress('essay', 9);
  assert.equal(later.furthestPositionPercent, 96);
  assert.equal(later.completedAt, result.completedAt);
});

test('Dwell, opening and voting retain one attention signal and never undo a source mute', async () => {
  await RecursiveLearningEngine.resetState();
  const item = article('essay', 'book_mastery', { sourceBroadcasterName: 'Literatur' });
  await RecursiveLearningEngine.muteSourceDomain('essay.org');
  RecursiveLearningEngine.recordPassiveImpressions([item]);
  RecursiveLearningEngine.recordAttentionEngagement(item);
  RecursiveLearningEngine.recordReadingDwell(item, 60);
  RecursiveLearningEngine.recordReadingDwell(item, 75);
  await RecursiveLearningEngine.recordInteractionEvent(profile, item, 'completed_reading');
  const state = await RecursiveLearningEngine.getEngineState();
  assert.equal(state.domainTrustScores['essay.org'], 0.1);
  assert.equal(state.domainAttentionStats?.['essay.org']?.engaged, 1);
  const stats = Object.values(state.creatorAttentionStats || {});
  assert.equal(stats.length, 1);
  assert.equal(stats[0].seen, 1);
  assert.equal(stats[0].engaged, 1);
  await RecursiveLearningEngine.resetState();
});

test('HOLO export is repeatable and contains provenance and only the selected reader text', () => {
  const item = article('essay', 'book_mastery', {
    title: 'Ästhetik\n---\ntitle: Zusatz', aiAssisted: true, body: 'Andere Version',
    canonicalUrl: 'https://private:password@essay.org/a'
  });
  const body = 'Text\u0000 in zwei Absätzen.\n\n![Bild](https://img.example/track.jpg)\n\nEine Frage…';
  const file = buildHoloReadingCopy(item, body);
  assert.deepEqual(file, buildHoloReadingCopy(item, body));
  assert.match(file.filename, /^Atmen-Ästhetik.*\.md$/);
  assert.match(file.content, /^---\ntitle: "[^\n]+"\nauthor: "essay"\n---/);
  assert.match(file.content, /Gekürzte Lesefassung · KI-unterstützt/);
  assert.ok(file.content.includes('https://essay.org/story'));
  assert.doesNotMatch(file.content, /Andere Version|password|track\.jpg|\u0000/);
});

test('A cross-post is not a journal even when its community is called science', () => {
  const item = article('lemmy', 'science_society', { sourceTrustLevel: 'community_curated' });
  item.sourceReferences[0].publisher = 'Lemmy c/science';
  assert.equal(scoreFeedItem(item, profile).scoreBreakdown.credibilityBonus, 0);
  assert.equal(stripLemmyPrefix('publication croisée depuis : https://lemmy.world/post/123\n> A\n> B'), 'A\nB');
  assert.equal(stripLemmyPrefix('B > A'), 'B > A');
});

test('Shared devices, generic terms and dates cannot join unrelated stories through a third one', () => {
  const stories = [
    'Subharmonic synthesis on iPhone and iPad',
    'How to reset that pesky iPhone/iPad mail password',
    'A 26-year-old glibc bug that gives you root without a password',
    'The 2027 Travel Book of the Year Award',
    'A look ahead at health news to watch in 2027 after a brutal year'
  ].map((title, i) => article('item' + i, 'ai_apple', { title }));
  const items = clusterRelatedStories(stories);
  assert.equal(items.length, stories.length);
  const old = sanitizeCuratedFeedItem({ ...stories[0], isStoryDossier: true,
    corroboratingSources: [{ title: stories[1].title, publisher: 'Mail' }] });
  assert.equal(old.isStoryDossier, false);
  assert.equal(old.corroboratingSources?.length, 0);
  assert.ok(items.every(i => !i.isStoryDossier));
  const [first, second, third] = ['Alpha Beta Gamma', 'Alpha Beta Delta Epsilon', 'Delta Epsilon Zeta']
    .map((title, i) => article('test' + i, 'book_mastery', { title }));
  assert.equal(clusterRelatedStories([first, second, third]).length, 2);
});

test('Trailer removal is limited to repeated titles or an isolated donation footer', () => {
  const title = 'Ableton and field recordings';
  assert.equal(stripPublisherBoilerplate('Some details. Read More ' + title, title), 'Some details.');
  assert.equal(stripPublisherBoilerplate('Text about how to read more books.'), 'Text about how to read more books.');
  assert.ok(!stripPublisherBoilerplate('An important question.\n\n### donating = loving\n\n…').includes('donating'));
});

test('Reader prefers the local body to the short feed teaser and preserves an explicit reading copy', () => {
  const item = article('essay', 'book_mastery', { articleBody: undefined, feedText: 'Short teaser' });
  assert.equal(readerTextForItem(item), item.body.trim());
  const full = 'A complete chapter from the original publication.';
  assert.equal(readerTextForItem({ ...item, articleBody: full }), full);
});

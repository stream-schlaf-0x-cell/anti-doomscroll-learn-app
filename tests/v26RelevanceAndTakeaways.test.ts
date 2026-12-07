import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractGroundedTakeaways,
  generateReliableCardTakeaways,
  clearReaderOnDemandAiCache,
  runBackgroundEditorialNewsroomBatch
} from '../src/core/enrichment/batchEnricher';
import { RecursiveLearningEngine } from '../src/core/recommendations/recursiveLearningEngine';
import { scoreFeedItem, areFeedCardPropsEqual, FeedCardMemoComparableProps } from '../src/core/domain/ranking';
import { AiOverviewService } from '../src/core/news/aiOverviewService';
import { OpenWebHarvester } from '../src/core/ingestion/openWebHarvester';
import { DEFAULT_USER_PROFILE, INITIAL_FIXTURES } from '../src/core/data/fixtures';
import { AtemStorage, MemoryStorageDriver } from '../src/core/data/storage';
import { FeedItem } from '../src/core/domain/types';

const EMOJI_TEST_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D]/u;

function makeTestItem(id: string, overrides: Partial<FeedItem> = {}): FeedItem {
  const base = INITIAL_FIXTURES[0];
  return {
    ...base,
    ...overrides,
    id,
    title: overrides.title ?? 'Sparse Autoencoders legen neuronale Konzepte in Sprachmodellen frei',
    subtitle: overrides.subtitle ?? 'Forschungsanalyse',
    feedText:
      overrides.feedText ??
      'Sparse Autoencoders isolieren interpretierbare Aktivierungsmuster in großen Transformern.',
    body: overrides.body ?? '',
    articleBody: overrides.articleBody,
    keyInsight: overrides.keyInsight ?? 'Interpretierbarkeit schließt die Lücke zwischen Gewichten und Bedeutung.',
    sourceDomain: overrides.sourceDomain ?? 'alignment-lab.example',
    canonicalUrl: overrides.canonicalUrl ?? `https://alignment-lab.example/${id}`,
    publishedAt: overrides.publishedAt ?? new Date().toISOString(),
    publicationDateReliable: overrides.publicationDateReliable ?? true,
    primaryTopic: overrides.primaryTopic ?? 'ai_apple',
    topics: overrides.topics ?? ['ai_apple', 'science_society'],
    sourceReferences: overrides.sourceReferences ?? [
      {
        title: overrides.title ?? 'Sparse Autoencoders',
        publisher: 'Alignment Lab',
        author: 'Dr. Mara Lindner',
        originalUrl: `https://alignment-lab.example/${id}`,
        retrievalTimestamp: new Date().toISOString(),
        isVerified: true
      }
    ]
  };
}

describe('v26 Relevance, Reliable Takeaways, Best-of-Web & Calm AI Overview', () => {
  it('extractGroundedTakeaways filters title repetition, boilerplate, opening feedText, Einwände & emojis, and extracts dense factual sentences', () => {
    const richItem = makeTestItem('takeaway-rich-1', {
      title: 'Sparse Autoencoders legen neuronale Konzepte in Sprachmodellen frei',
      feedText:
        'Sparse Autoencoders isolieren interpretierbare Aktivierungsmuster in großen Transformern. Ein Test über 16 Millionen Features auf Claude Sonnet zeigt, dass sich 78 Prozent der Merkmale eindeutig konkreten Begriffen zuordnen lassen.',
      articleBody: [
        '### Kernaussage & Befund',
        'Sparse Autoencoders isolieren interpretierbare Aktivierungsmuster in großen Transformern.',
        'In diesem Beitrag werden die grundlegenden Ideen ausführlich untersucht.',
        'Der Artikel beleuchtet die Hintergründe der KI-Forschung.',
        'Sparse Autoencoders legen neuronale Konzepte in Sprachmodellen frei.',
        'Ein Test über 16 Millionen Features auf Claude Sonnet zeigt, dass sich 78 Prozent der Merkmale eindeutig konkreten Begriffen zuordnen lassen.',
        'Durch gezieltes Steuern einzelner Vektoren sinkt die Halluzinationsrate im GPQA-Benchmark um 34 Prozent, weil widersprüchliche Aktivierungen unterdrückt werden.',
        '🚀 Im Vergleich zu dichten Repräsentationen halbiert das Verfahren den Speicherbedarf bei 4-Bit-Quantisierung auf 12 GB.',
        '### Kritische Perspektive',
        'Einwand: Isolierte Feature-Analysen erfassen unter Umständen keine verteilten Interaktionen.'
      ].join('\n\n')
    });

    const points = extractGroundedTakeaways(richItem);
    assert.ok(points.length >= 2 && points.length <= 3, `Expected 2-3 takeaways, got ${points.length}`);

    for (const pt of points) {
      assert.equal(EMOJI_TEST_REGEX.test(pt), false, `Takeaway must contain zero emojis: ${pt}`);
      assert.equal(/In diesem Beitrag/i.test(pt), false, 'Must reject boilerplate intro');
      assert.equal(/Der Artikel beleuchtet/i.test(pt), false, 'Must reject boilerplate intro');
      assert.equal(/Einwand:|Kritische Perspektive/i.test(pt), false, 'Must reject Einwände');
      assert.notEqual(
        pt.toLowerCase(),
        richItem.title.toLowerCase(),
        'Must not repeat the title'
      );
      assert.equal(
        pt.startsWith('Sparse Autoencoders isolieren interpretierbare Aktivierungsmuster'),
        false,
        'Must reject opening feedText sentence'
      );
    }

    assert.ok(
      points.some(p => p.includes('GPQA-Benchmark') || p.includes('34 Prozent')),
      'Should select factual benchmark sentence'
    );
    assert.ok(
      points.some(p => p.includes('12 GB') || p.includes('4-Bit-Quantisierung')),
      'Should select factual hardware/quantization sentence without leading emoji'
    );
  });

  it('extractGroundedTakeaways returns [] on thin stubs without padding or repeating title', () => {
    const thinStub = makeTestItem('takeaway-thin-1', {
      title: 'Neues Update für den Sprachassistenten veröffentlicht',
      feedText: 'Das neue Update für den Sprachassistenten steht ab heute zum Download bereit.',
      body: 'Das neue Update für den Sprachassistenten steht ab heute zum Download bereit.',
      articleBody: undefined
    });

    const result = extractGroundedTakeaways(thinStub);
    assert.deepEqual(result, []);
  });

  it('generateReliableCardTakeaways handles offline extractive vs insufficient fallbacks, strips Einwände/emojis, and caches AI results', async () => {
    await clearReaderOnDemandAiCache();

    // 1. Insufficient offline stub
    const stubItem = makeTestItem('reliable-stub-1', {
      title: 'Kurzmeldung zum lokalen Modell-Update',
      feedText: 'Eine kurze Ankündigung ohne weitere technische Messwerte.',
      body: 'Eine kurze Ankündigung ohne weitere technische Messwerte.'
    });
    const insufficientRes = await generateReliableCardTakeaways(stubItem, {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-2.5-flash'
    });
    assert.equal(insufficientRes.source, 'insufficient');
    assert.deepEqual(insufficientRes.points, []);
    assert.ok(insufficientRes.notice?.includes('kurze Vorschau'));

    // 2. Extractive offline fallback on rich article
    const richOffline = makeTestItem('reliable-extractive-1', {
      title: 'Qwen 3.5 Open Weights erreichen neue Effizienzwerte',
      feedText: 'Das Open-Weight-Modell Qwen 3.5 erscheint in drei Größenklassen.',
      articleBody: [
        'Das Open-Weight-Modell Qwen 3.5 erscheint in drei Größenklassen.',
        'Im SWE-bench Verified erzielt die 32B-Variante 64,2 Prozent Erfolgsquote bei nur 18 ms Latenz pro Token.',
        'Statt dichter Aktivierung nutzt die Architektur Mixture-of-Experts mit 4 aktiven Experten, wodurch der GPU-Speicherbedarf um 45 Prozent sinkt.'
      ].join(' ')
    });
    const extractiveRes = await generateReliableCardTakeaways(richOffline, {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-2.5-flash'
    });
    assert.equal(extractiveRes.source, 'extractive');
    assert.equal(extractiveRes.points.length, 2);
    for (const p of extractiveRes.points) {
      assert.equal(EMOJI_TEST_REGEX.test(p), false);
      assert.equal(/einwand/i.test(p), false);
    }

    // 3. AI mode filters invalid points (emojis, Einwände, title repeat) and caches under reader cache
    const aiItem = makeTestItem('reliable-ai-1', {
      contentHash: 'hash-ai-1',
      title: 'Mechanistische Analyse von Reasoning-Modellen',
      feedText: 'Neue Studie untersucht lange Denkketten in Sprachmodellen.',
      articleBody:
        'Eine detaillierte Untersuchung analysiert die interne Struktur langer Denkketten in aktuellen Reasoning-Modellen. Bei mathematischen Aufgaben des AIME-2025-Benchmarks verdoppelt sich die Genauigkeit von 41 auf 83 Prozent, sobald mindestens 4.000 Reasoning-Tokens erlaubt sind. Gleichzeitig zeigen Aktivierungsproben, dass Korrekturschleifen in den oberen Schichten entstehen.'
    });

    const originalFetch = global.fetch;
    let fetchCalls = 0;
    global.fetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      points: [
                        'Mechanistische Analyse von Reasoning-Modellen',
                        'Einwand: Längere Ketten kosten mehr Rechenzeit.',
                        '🔥 Auf AIME 2025 steigt die Genauigkeit von 41 auf 83 Prozent ab 4.000 Reasoning-Tokens.',
                        'Korrekturschleifen lokalisieren sich primär in den oberen Transformer-Schichten statt in frühen Layern.'
                      ]
                    })
                  }
                ]
              },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 90 }
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const aiRes = await generateReliableCardTakeaways(aiItem, {
        provider: 'gemini',
        apiKey: 'test-key-takeaways',
        model: 'gemini-2.5-flash',
        persistApiKey: true
      });
      assert.equal(aiRes.source, 'ai');
      assert.equal(aiRes.points.length, 2);
      assert.equal(fetchCalls, 1);
      for (const pt of aiRes.points) {
        assert.equal(EMOJI_TEST_REGEX.test(pt), false);
        assert.equal(/einwand/i.test(pt), false);
      }

      // Second call hits defaultReaderAiCache immediately without fetch
      const cachedRes = await generateReliableCardTakeaways(aiItem, {
        provider: 'gemini',
        apiKey: 'test-key-takeaways',
        model: 'gemini-2.5-flash',
        persistApiKey: true
      });
      assert.equal(cachedRes.source, 'cached');
      assert.equal(fetchCalls, 1);
      assert.deepEqual(cachedRes.points, aiRes.points);
    } finally {
      global.fetch = originalFetch;
      await clearReaderOnDemandAiCache();
    }
  });

  it('runBackgroundEditorialNewsroomBatch respects excludeIds BEFORE slicing and maps cardTakeaways', async () => {
    const itemA = makeTestItem('newsroom-exclude-a', { aiAssisted: false, feedText: 'Kurz A.' });
    const itemB = makeTestItem('newsroom-keep-b', {
      aiAssisted: false,
      feedText: 'Kurz B.',
      title: 'Neue Speicherkompression für Edge-Geräte'
    });

    const originalFetch = global.fetch;
    let capturedIds: string[] = [];
    global.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const promptText = String(body?.contents?.[0]?.parts?.[0]?.text || '');
      if (promptText.includes('newsroom-exclude-a')) capturedIds.push('newsroom-exclude-a');
      if (promptText.includes('newsroom-keep-b')) capturedIds.push('newsroom-keep-b');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      articles: [
                        {
                          id: 'newsroom-keep-b',
                          feedText:
                            'Ein neuer Kompressionsalgorithmus reduziert den Speicherbedarf lokaler Sprachmodelle auf Mobilgeräten um 38 Prozent. Messungen auf Apple-Silicon-Chips belegen eine konstante Ausgabegeschwindigkeit von 52 Tokens pro Sekunde. Die Methode quantisiert Schlüsselvektoren dynamisch nach Aufmerksamkeitsgewicht.',
                          body:
                            '### Kernaussage & Befund\n\nEin neuer Kompressionsalgorithmus reduziert den Speicherbedarf lokaler Sprachmodelle um 38 Prozent.\n\n### Technische Einordnung\n\nMessungen auf Apple-Silicon-Chips belegen 52 Tokens pro Sekunde bei stabiler Genauigkeit auf MMLU.',
                          keyInsight: 'Dynamische KV-Cache-Kompression spart 38 Prozent Speicher auf Edge-Hardware.',
                          cardTakeaways: [
                            'Dynamische KV-Quantisierung senkt den RAM-Bedarf auf Apple Silicon um 38 Prozent.',
                            'Der Durchsatz bleibt bei 52 Tokens pro Sekunde ohne Verlust bei MMLU-Aufgaben.'
                          ]
                        }
                      ]
                    })
                  }
                ]
              },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 180 }
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const result = await runBackgroundEditorialNewsroomBatch([itemA, itemB], {
        batchSize: 1,
        excludeIds: new Set(['newsroom-exclude-a']),
        credentials: {
          provider: 'gemini',
          apiKey: 'fake-key-newsroom',
          model: 'gemini-2.5-flash',
          persistApiKey: true
        }
      });

      assert.deepEqual(capturedIds, ['newsroom-keep-b']);
      assert.equal(result.processedCount, 1);
      assert.equal(result.enrichedItems[0].id, 'newsroom-keep-b');
      assert.equal(result.enrichedItems[0].cardTakeaways?.length, 2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('RecursiveLearningEngine skip-aware attention learning stays 0 under 5 views, penalizes skipped domains down to -0.14, boosts engaged domains up to +0.14, and integrates into scoreFeedItem', async () => {
    await RecursiveLearningEngine.resetState();

    const skippedDomain = 'noisy-click-domain.example';
    const engagedDomain = 'deep-research-domain.example';

    const skippedItems = Array.from({ length: 12 }, (_, idx) =>
      makeTestItem(`skip-item-${idx}`, {
        sourceDomain: skippedDomain,
        canonicalUrl: `https://${skippedDomain}/post-${idx}`,
        sourceReferences: [
          {
            title: `Post ${idx}`,
            publisher: 'Noisy Site',
            originalUrl: `https://${skippedDomain}/post-${idx}`,
            retrievalTimestamp: new Date().toISOString(),
            isVerified: true
          }
        ]
      })
    );

    const engagedItems = Array.from({ length: 6 }, (_, idx) =>
      makeTestItem(`engaged-item-${idx}`, {
        sourceDomain: engagedDomain,
        canonicalUrl: `https://${engagedDomain}/essay-${idx}`,
        sourceReferences: [
          {
            title: `Essay ${idx}`,
            publisher: 'Deep Research',
            originalUrl: `https://${engagedDomain}/essay-${idx}`,
            retrievalTimestamp: new Date().toISOString(),
            isVerified: true
          }
        ]
      })
    );

    // Baseline score before attention signals (0 adjustment)
    const baseSkippedScore = scoreFeedItem(skippedItems[0], DEFAULT_USER_PROFILE, {});
    const baseEngagedScore = scoreFeedItem(engagedItems[0], DEFAULT_USER_PROFILE, {});
    assert.equal(RecursiveLearningEngine.getCachedAttentionAdjustment(skippedItems[0]), 0);

    // Under 5 passive impressions -> adjustment remains exactly 0
    RecursiveLearningEngine.recordPassiveImpressions(skippedItems.slice(0, 4));
    // Re-impressing duplicate IDs must not double-count
    RecursiveLearningEngine.recordPassiveImpressions(skippedItems.slice(0, 4));
    assert.equal(RecursiveLearningEngine.getCachedAttentionAdjustment(skippedItems[0]), 0);

    // 5th unengaged impression -> negative adjustment begins (-0.025)
    RecursiveLearningEngine.recordPassiveImpressions([skippedItems[4]]);
    const afterFive = RecursiveLearningEngine.getCachedAttentionAdjustment(skippedItems[0]);
    assert.ok(afterFive < 0 && Math.abs(afterFive - -0.025) < 1e-6, `Expected -0.025, got ${afterFive}`);

    // 10+ unengaged impressions -> clamped at -0.14
    RecursiveLearningEngine.recordPassiveImpressions(skippedItems.slice(5, 12));
    const afterTwelve = RecursiveLearningEngine.getCachedAttentionAdjustment(skippedItems[0]);
    assert.equal(afterTwelve, -0.14);

    // High engagement domain: 6 impressions, 5 engagements -> clamped at +0.14
    RecursiveLearningEngine.recordPassiveImpressions(engagedItems);
    for (const item of engagedItems.slice(0, 5)) {
      RecursiveLearningEngine.recordAttentionEngagement(item);
      // Duplicate engagement must not multiply
      RecursiveLearningEngine.recordAttentionEngagement(item);
    }
    const engagedAdj = RecursiveLearningEngine.getCachedAttentionAdjustment(engagedItems[0]);
    assert.equal(engagedAdj, 0.14);

    // scoreFeedItem reflects both behavioralAdjustment and totalScore shifts cleanly
    const penalizedScored = scoreFeedItem(skippedItems[0], DEFAULT_USER_PROFILE, {});
    const boostedScored = scoreFeedItem(engagedItems[0], DEFAULT_USER_PROFILE, {});

    assert.ok(
      penalizedScored.score < baseSkippedScore.score,
      `Expected penalized score (${penalizedScored.score}) < baseline (${baseSkippedScore.score})`
    );
    assert.ok(
      penalizedScored.scoreBreakdown.behavioralAdjustment < baseSkippedScore.scoreBreakdown.behavioralAdjustment
    );
    assert.ok(
      boostedScored.score > baseEngagedScore.score,
      `Expected boosted score (${boostedScored.score}) > baseline (${baseEngagedScore.score})`
    );
    assert.ok(
      boostedScored.scoreBreakdown.behavioralAdjustment > baseEngagedScore.scoreBreakdown.behavioralAdjustment
    );

    await RecursiveLearningEngine.resetState();
    assert.equal(RecursiveLearningEngine.getCachedAttentionAdjustment(skippedItems[0]), 0);
  });

  it('AiOverviewService.getOverview produces calm German deterministic output with 3 items, zero emojis, zero Acceleration-Delta, and 4h caching', async () => {
    const storage = new AtemStorage(new MemoryStorageDriver());
    await AiOverviewService.clearCache(storage);

    const accelerationItems: FeedItem[] = [
      makeTestItem('acc-1', {
        title: 'Anthropic veröffentlicht neue Interpretierbarkeits-Befunde zu Planungsprozessen',
        feedText:
          'Eine mechanistische Studie zeigt, wie Sprachmodelle mehrstufige Zwischenziele bereits vor dem ersten Ausgabetoken repräsentieren. Die Messungen stammen aus kontrollierten Gedicht- und Rechenaufgaben.',
        keyInsight: 'Modelle planen mehrere Schritte im Voraus statt rein lokal Token für Token.',
        publishedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        canonicalUrl: 'https://anthropic.com/research/planning-circuits'
      }),
      makeTestItem('acc-2', {
        title: 'DeepSeek-V3.2 senkt Inferenzkosten durch Multi-Head Latent Attention',
        feedText:
          'Das aktualisierte Modell reduziert den KV-Cache-Speicher im Vergleich zu Standard-Attention um über 60 Prozent. Benchmarks zeigen stabile Ergebnisse bei Programmieraufgaben.',
        keyInsight: 'Latent Attention verschiebt das Effizienz-Verhältnis langer Kontexte deutlich.',
        publishedAt: new Date(Date.now() - 4 * 3600 * 1000).toISOString(),
        canonicalUrl: 'https://deepseek.example/v32-mla'
      }),
      makeTestItem('acc-3', {
        title: 'Apple MLX beschleunigt lokale Quantisierung auf M4-Chips',
        feedText:
          'Neue Metal-Kernel erlauben 4-Bit-Inferenz für 32B-Modelle direkt auf dem MacBook bei über 40 Tokens pro Sekunde. Damit rücken anspruchsvolle Agenten-Workflows auf lokale Hardware.',
        keyInsight: 'Speicherbandbreite und spezialisierte Kernel machen lokale 32B-Modelle alltagstauglich.',
        publishedAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(),
        canonicalUrl: 'https://ml-explore.example/mlx-m4'
      }),
      makeTestItem('acc-4', {
        title: 'Ältere Meldung von letzter Woche',
        feedText: 'Dieser ältere Eintrag sollte nicht unter den Top 3 erscheinen.',
        publishedAt: new Date(Date.now() - 72 * 3600 * 1000).toISOString(),
        canonicalUrl: 'https://older.example/old-item'
      })
    ];

    const briefing = await AiOverviewService.getOverview(accelerationItems, {
      storage,
      credentials: { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' }
    });

    assert.equal(briefing.title, 'Aktuell in Frontier AI');
    assert.equal(briefing.isAiGenerated, false);
    assert.equal(briefing.isDeterministicFallback, true);
    assert.equal(briefing.cached, false);
    assert.equal(briefing.items.length, 3);
    assert.equal(briefing.items[0].sourceUrl, 'https://anthropic.com/research/planning-circuits');

    const fullSerialized = JSON.stringify(briefing);
    assert.equal(EMOJI_TEST_REGEX.test(fullSerialized), false, 'AiOverview must have ZERO emojis');
    assert.equal(/acceleration[-\s]?delta/i.test(fullSerialized), false, 'Must never use Acceleration-Delta');

    // Second call returns cached briefing within 4 hours
    const cachedBriefing = await AiOverviewService.getOverview(accelerationItems, {
      storage,
      credentials: { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' }
    });
    assert.equal(cachedBriefing.cached, true);
    assert.equal(cachedBriefing.items.length, 3);
  });

  it('areFeedCardPropsEqual compares enableQuickTakeaways, cardTakeaways, communityHighlights and intentionally ignores cardIndex', () => {
    const baseProps: FeedCardMemoComparableProps = {
      item: {
        id: 'card-memo-1',
        upvotesCount: 5,
        feedText: 'Substantieller Text für die Karte.',
        aiAssisted: false,
        cardTakeaways: ['Punkt 1', 'Punkt 2'],
        communityHighlights: [{ author: 'alice', platform: 'Hacker News', excerpt: 'Guter Hinweis.' }]
      },
      enableQuickTakeaways: true,
      cardIndex: 0
    };

    // Shifting cardIndex alone must NOT trigger re-render
    assert.equal(
      areFeedCardPropsEqual(baseProps, { ...baseProps, cardIndex: 4 }),
      true,
      'cardIndex changes must be ignored to prevent sibling re-renders'
    );

    // Toggling enableQuickTakeaways MUST trigger re-render
    assert.equal(
      areFeedCardPropsEqual(baseProps, { ...baseProps, enableQuickTakeaways: false }),
      false
    );

    // Changing cardTakeaways length MUST trigger re-render
    assert.equal(
      areFeedCardPropsEqual(baseProps, {
        ...baseProps,
        item: { ...baseProps.item, cardTakeaways: ['Punkt 1', 'Punkt 2', 'Punkt 3'] }
      }),
      false
    );

    // Changing communityHighlights length MUST trigger re-render
    assert.equal(
      areFeedCardPropsEqual(baseProps, {
        ...baseProps,
        item: { ...baseProps.item, communityHighlights: [] }
      }),
      false
    );
  });

  it('OpenWebHarvester gates harvestWikipediaRandomGems when other lanes yield >= 8 items, triggers fallback when < 8, and harvests Best of the Web', async () => {
    const storage = new AtemStorage(new MemoryStorageDriver());
    const originalFetch = global.fetch;
    let wikiRandomCalls = 0;

    global.fetch = (async (url) => {
      const urlStr = String(url);
      if (
        urlStr.includes('wikipedia.org/api/rest_v1/page/random') ||
        (urlStr.includes('gsrsearch=') && urlStr.includes('exintro='))
      ) {
        wikiRandomCalls++;
        return new Response(JSON.stringify({}), { status: 404 });
      }
      if (urlStr.includes('lobste.rs/hottest.json')) {
        return new Response(
          JSON.stringify([
            {
              short_id: 'lob1',
              title: 'Formal Verification of Distributed Consensus Protocols in Lean 4',
              url: 'https://formal-systems.example/lean4-consensus',
              comments_url: 'https://lobste.rs/s/lob1',
              score: 65,
              comment_count: 14,
              tags: ['formalmethods', 'distributed'],
              submitter_user: 'researcher',
              created_at: new Date().toISOString(),
              description_plain:
                'This article presents a complete machine-checked safety proof for a Byzantine fault-tolerant consensus engine written in Lean 4, reducing invariant checking time by 42 percent across cluster simulations.'
            },
            {
              short_id: 'lob2',
              title: 'Why Cache-Oblivious B-Trees Matter for NVMe Storage Engines',
              url: 'https://storage-eng.example/nvme-btrees',
              comments_url: 'https://lobste.rs/s/lob2',
              score: 52,
              comment_count: 9,
              tags: ['databases', 'performance'],
              submitter_user: 'systems',
              created_at: new Date().toISOString(),
              description_plain:
                'Empirical measurements across modern NVMe arrays demonstrate how cache-oblivious memory layouts halve tail latency during mixed analytical and transactional database workloads.'
            }
          ]),
          { status: 200 }
        );
      }
      if (urlStr.includes('hn.algolia.com')) {
        const hits = Array.from({ length: 8 }, (_, idx) => ({
          objectID: `9000${idx}`,
          title: `Deep Technical Essay on Reliable Inference Architecture Part ${idx + 1}`,
          url: `https://tech-essay-${idx}.example/article`,
          points: 150 + idx * 10,
          num_comments: 30 + idx,
          created_at: new Date().toISOString()
        }));
        return new Response(JSON.stringify({ hits }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await OpenWebHarvester.harvestMultiLaneInternetDiscovery({
        storage,
        targetNewCount: 14,
        credentials: { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' }
      });

      assert.equal(
        wikiRandomCalls,
        0,
        'Wikipedia random gems must NOT flood main stream when other lanes yield >= 8 items'
      );
      assert.ok(
        result.items.some(it => it.id.startsWith('openweb-lobsters-')),
        'Best of the Web (Lobste.rs) items should be included in discovery results'
      );

      // With topicHint targeting serendipity, Wikipedia random gems ARE included
      await OpenWebHarvester.harvestMultiLaneInternetDiscovery({
        storage,
        topicHint: 'c/serendipity',
        targetNewCount: 14,
        credentials: { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' }
      });
      assert.ok(
        wikiRandomCalls >= 1,
        'Wikipedia random gems should run when topicHint targets serendipity'
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('harvestAiGroundedWebDiscovery sharpens prompt for c/acceleration and maps cardTakeaways', async () => {
    const originalFetch = global.fetch;
    let capturedPrompt = '';

    global.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      capturedPrompt = String(body?.contents?.[0]?.parts?.[0]?.text || '');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        title: 'DeepSeek-V3.2 veröffentlicht offene Gewichte mit Latent Attention',
                        subtitle: 'DeepSeek Research • Frontier AI',
                        publisherName: 'DeepSeek Research',
                        sourceUrl: 'https://deepseek.example/v32-release',
                        feedText:
                          'DeepSeek-V3.2 senkt den KV-Cache-Bedarf bei 128k Kontext um über 60 Prozent durch Multi-Head Latent Attention. Im SWE-bench Verified erzielt das Open-Weight-Modell 58,4 Prozent bei stark reduzierter Inferenzlatenz.',
                        articleBody:
                          'Mit der Freigabe der offenen Gewichte für DeepSeek-V3.2 dokumentiert das Team detaillierte Ablationsstudien zur Speicherkompression. Im Vergleich zu dichten Baselines halbiert sich der Speicherbedarf pro Token im aktiven Betrieb, während gleichzeitig stabile Ergebnisse auf AIME und GPQA gemessen wurden.',
                        keyInsight: 'Multi-Head Latent Attention halbiert Inferenzspeicher bei offenen Frontier-Gewichten.',
                        cardTakeaways: [
                          'KV-Cache-Bedarf sinkt bei 128k Kontext durch Latent Attention um über 60 Prozent.',
                          'Auf SWE-bench Verified erreicht das Open-Weight-Modell 58,4 Prozent.'
                        ],
                        primaryTopic: 'ai_apple'
                      }
                    ])
                  }
                ]
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: 'https://deepseek.example/v32-release', title: 'deepseek.example' } }
                ]
              },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 220 }
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const res = await OpenWebHarvester.harvestAiGroundedWebDiscovery({
        cursor: 0,
        topicHint: 'c/acceleration',
        credentials: {
          provider: 'gemini',
          apiKey: 'fake-key-acc-ground',
          model: 'gemini-2.5-flash',
          persistApiKey: true
        }
      });

      assert.equal(res.usedAI, true);
      assert.ok(capturedPrompt.includes('24–72'), 'Acceleration prompt should target 24-72h Frontier AI leaps');
      assert.ok(capturedPrompt.includes('Open Weights'), 'Acceleration prompt should mention Open Weights/benchmarks');
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0].cardTakeaways?.length, 2);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_USER_PROFILE } from '../src/core/data/fixtures';
import { AtemStorage, MemoryStorageDriver } from '../src/core/data/storage';
import { FeedItem, FeedItemSchema, ReadingInteraction, UserProfile } from '../src/core/domain/types';
import { FEATURE_MODULES, isFeatureEnabled } from '../src/core/modules/featureRegistry';
import {
  buildCuriosityBrief,
  loadScoutBriefing,
  loadScoutDirective,
  runGeminiLearningScout,
  saveScoutDirective,
  serializeScoutContextForSync,
  verifyAndBuildScoutFeedItem
} from '../src/core/scout/geminiScoutService';

const createTestStorage = () => new AtemStorage(new MemoryStorageDriver());

const SAMPLE_VALID_HTML = `<!DOCTYPE html>
<html>
<head>
  <title>Inference-Time Compute Scaling in Sparse Mixture-of-Experts</title>
  <meta property="og:title" content="Inference-Time Compute Scaling in Sparse Mixture-of-Experts" />
  <meta property="og:image" content="https://research.deeplab.org/images/moe-scaling-chart.png" />
</head>
<body>
  <article>
    <h1>Inference-Time Compute Scaling in Sparse Mixture-of-Experts</h1>
    <p>Recent measurements across 32B and 128B sparse Mixture-of-Experts architectures demonstrate that dynamic router temperature annealing reduces expert load imbalance by 38 percent during multi-step reasoning chains.</p>
    <p>Unlike dense transformers, sparse models face KV-cache bandwidth bottlenecks before arithmetic saturation when generating verification trajectories longer than 8,192 tokens on consumer accelerators.</p>
    <p>Empirical ablations across mathematical proof benchmarks show that allocating 4x test-time verification budget to a 16B active-parameter model matches a 70B dense baseline at 41 percent lower memory bandwidth.</p>
    <p>The authors release full routing telemetry, reproducible evaluation harnesses, and quantization sensitivity curves for 4-bit groupwise weight layouts.</p>
    <p>These findings shift post-training optimization away from naive parameter scaling toward router stability under long-horizon chain-of-thought verification.</p>
  </article>
</body>
</html>`;

const SAMPLE_SOFT_404_HTML = `<!DOCTYPE html>
<html>
<head><title>404 Page Not Found</title></head>
<body><main><h1>404 Not Found</h1><p>Sorry, the requested article could not be found on this server.</p></main></body>
</html>`;

describe('v27: Mode B Autonomous Scheduled Gemini Learning Scout (Experimental & Removable)', () => {
  it('1. Registers gemini_scout as an experimental, toggleable feature module', () => {
    const mod = FEATURE_MODULES.find(m => m.id === 'gemini_scout');
    assert.ok(mod, 'gemini_scout module must be registered');
    assert.strictEqual(mod.category, 'discovery');
    assert.strictEqual(mod.defaultEnabled, true);
    assert.ok(
      mod.title.includes('Experimentell'),
      'Title should clearly mark the feature as experimental'
    );
    assert.strictEqual(isFeatureEnabled(DEFAULT_USER_PROFILE, 'gemini_scout'), true);

    const disabledProfile: UserProfile = {
      ...DEFAULT_USER_PROFILE,
      enabledModules: {
        ...DEFAULT_USER_PROFILE.enabledModules,
        gemini_scout: false
      }
    };
    assert.strictEqual(isFeatureEnabled(disabledProfile, 'gemini_scout'), false);
  });

  it('2. Builds a privacy-safe Curiosity Brief from boosts, bookmarks, notes, and custom directive', async () => {
    const storage = createTestStorage();
    await saveScoutDirective('🚀 Mehr technische Analysen zu Reasoning-Modellen!', storage);
    const loadedDirective = await loadScoutDirective(storage);
    assert.ok(!/🚀/.test(loadedDirective), 'Emojis must be stripped from saved directive');
    assert.ok(loadedDirective.includes('Reasoning-Modellen'));

    const profile: UserProfile = {
      ...DEFAULT_USER_PROFILE,
      mutedSources: ['clickbait-news.net'],
      feedbackMemory: {
        ...DEFAULT_USER_PROFILE.feedbackMemory,
        boostedTopics: { ai_apple: 0.9, philosophy_ethics: 0.6 },
        boostedKeywords: { interpretability: 0.5, epistemologie: 0.4 },
        boostedAuthors: { 'Sebastian Raschka': 0.5 },
        penalizedDomains: { 'hype-portal.io': -0.4 }
      }
    };

    const interactions: Record<string, ReadingInteraction> = {
      'item-1': {
        itemId: 'item-1',
        saved: true,
        progressPercent: 100,
        furthestPositionPercent: 100,
        voteScore: 1,
        upvotedAt: '2026-12-08T10:00:00.000Z',
        itemSnapshot: {
          title: 'Mechanistic Interpretability in Reasoning Models',
          primaryTopic: 'ai_apple'
        },
        userNotes: [
          {
            id: 'n1',
            text: 'Wie skaliert Sparse Autoencoder Feature-Splitting bei größeren Modellen?',
            tag: 'notiz',
            createdAt: '2026-12-08T10:05:00.000Z'
          }
        ]
      }
    };

    const brief = buildCuriosityBrief(profile, [], interactions, loadedDirective);
    assert.ok(brief.topTopics.includes('ai_apple'));
    assert.ok(brief.boostedKeywords.includes('interpretability'));
    assert.ok(brief.avoidDomains.includes('clickbait-news.net'));
    assert.ok(brief.avoidDomains.includes('hype-portal.io'));
    assert.strictEqual(brief.recentBookmarks.length, 1);
    assert.ok(brief.recentBookmarks[0].note?.includes('Sparse Autoencoder'));
    assert.ok(brief.summaryLine.includes('Reasoning-Modellen'));

    const syncSnapshot = serializeScoutContextForSync(brief);
    const jsonStr = JSON.stringify(syncSnapshot);
    assert.ok(!jsonStr.includes('apiKey'), 'Gist Scout context must never include API credentials');
  });

  it('3. Strict URL & Content Verification Gate accepts real HTML, resolves redirects, and strips hype/Einwände', async () => {
    const mockFetch: typeof fetch = async (input: RequestInfo | URL) => {
      const reqUrl = String(input);
      if (reqUrl.includes('vertexaisearch.cloud.google.com') || reqUrl.includes('research.deeplab.org')) {
        return {
          ok: true,
          status: 200,
          url: 'https://research.deeplab.org/2026/moe-inference-scaling?utm_source=gemini',
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          text: async () => SAMPLE_VALID_HTML
        } as Response;
      }
      return {
        ok: false,
        status: 404,
        url: reqUrl,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => SAMPLE_SOFT_404_HTML
      } as Response;
    };

    const verified = await verifyAndBuildScoutFeedItem(
      {
        title: '🔥 Bahnbrechend: Inference-Time Compute Scaling in Sparse Mixture-of-Experts',
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
        publisher: 'DeepLab Research',
        primaryTopic: 'ai_apple',
        triggerReason: '🚀 Acceleration-Delta: Passt zu deiner Frage über Reasoning-Modelle',
        summary:
          'Eine präzise Untersuchung zeigt, wie dynamisches Router-Annealing die Lastverteilung in Sparse-MoE-Modellen während langer Reasoning-Ketten um 38 Prozent verbessert. Gleichzeitig verschiebt sich der Flaschenhals bei mehr als 8.192 Verifikations-Tokens von der Rechenleistung zur KV-Cache-Speicherbandbreite.',
        keyInsight:
          'Vierfaches Verifikations-Budget auf einem 16B-MoE erreicht 70B-Dense-Qualität bei 41 Prozent geringerer Speicherbandbreite.',
        takeaways: [
          'Inference-Time Compute Scaling in Sparse Mixture-of-Experts', // Headline duplicate -> must be dropped
          'Einwand: Vielleicht gilt das nicht für alle Benchmarks.', // Forced Einwand -> must be dropped
          '🔥 Dynamisches Router-Annealing senkt die Experten-Unwucht in langen Reasoning-Ketten um 38 Prozent.',
          'Ab 8.192 Verifikations-Tokens dominiert KV-Cache-Bandbreite statt reiner FLOPs den Durchsatz.',
          'Ein 16B-MoE mit vierfachem Testzeit-Budget erreicht 70B-Dense-Niveau bei 41 Prozent weniger Bandbreite.'
        ]
      },
      {
        mission: 'mechanism',
        groundingChunks: [
          {
            uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
            title: 'Inference-Time Compute Scaling in Sparse Mixture-of-Experts'
          }
        ],
        verifyHttp: true,
        strictContentGate: true,
        fetchImpl: mockFetch
      }
    );

    assert.ok(verified, 'Valid grounded & HTTP-verified article must be accepted');
    assert.strictEqual(
      verified.canonicalUrl,
      'https://research.deeplab.org/2026/moe-inference-scaling',
      'Must resolve redirect to canonical publisher URL and strip UTM tracking parameters'
    );
    assert.strictEqual(verified.sourceDomain, 'research.deeplab.org');
    assert.strictEqual(verified.scoutMeta?.mission, 'mechanism');
    assert.strictEqual(verified.scoutMeta?.verifiedUrl, true);
    assert.ok(!/[\p{Extended_Pictographic}]/u.test(verified.title), 'Zero emojis in title');
    assert.ok(
      !/acceleration-delta/i.test(verified.scoutMeta?.triggerReason || ''),
      'Hype wording must be stripped from triggerReason'
    );
    assert.ok(verified.cardTakeaways && verified.cardTakeaways.length >= 2);
    for (const point of verified.cardTakeaways || []) {
      assert.ok(!/[\p{Extended_Pictographic}]/u.test(point), 'Zero emojis in takeaways');
      assert.ok(!/^einwand/i.test(point), 'Zero forced Einwände in takeaways');
      assert.notStrictEqual(point, verified.title, 'Takeaways must never repeat headline');
    }
    assert.ok(FeedItemSchema.safeParse(verified).success);

    // Reject HTTP 404 / soft-404 / hallucinated URLs
    const dead404 = await verifyAndBuildScoutFeedItem(
      {
        title: 'Hallucinated Nonexistent Paper on Quantum Consciousness',
        url: 'https://nonexistent.science.org/paper-99999',
        summary:
          'Ein angeblicher Artikel, der jedoch auf dem Zielserver mit 404 antwortet und daher niemals in den Feed gelangen darf.'
      },
      {
        mission: 'hidden_gem',
        verifyHttp: true,
        strictContentGate: true,
        fetchImpl: mockFetch
      }
    );
    assert.strictEqual(dead404, null, '404 URLs must be rejected');

    // Reject soft-404 returning HTTP 200
    const soft404Fetch: typeof fetch = async () =>
      ({
        ok: true,
        status: 200,
        url: 'https://blog.independent.org/missing-post',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => SAMPLE_SOFT_404_HTML
      }) as Response;

    const soft404Item = await verifyAndBuildScoutFeedItem(
      {
        title: 'Missing Post That Returns Soft 404 Page',
        url: 'https://blog.independent.org/missing-post',
        summary:
          'Selbst wenn ein Server fälschlich HTTP 200 liefert, erkennt der Gatekeeper die 404-Fehlerseite und verwirft den Kandidaten.'
      },
      {
        mission: 'hidden_gem',
        verifyHttp: true,
        strictContentGate: true,
        fetchImpl: soft404Fetch
      }
    );
    assert.strictEqual(soft404Item, null, 'Soft-404 pages must be rejected');

    // Reject muted/avoided domain
    const mutedItem = await verifyAndBuildScoutFeedItem(
      {
        title: 'Inference-Time Compute Scaling in Sparse Mixture-of-Experts',
        url: 'https://research.deeplab.org/2026/moe-inference-scaling',
        summary:
          'Ein ansonsten valider Artikel von einer Domain, die der Leser ausdrücklich stummgeschaltet hat.'
      },
      {
        mission: 'mechanism',
        avoidDomains: new Set(['research.deeplab.org']),
        verifyHttp: true,
        fetchImpl: mockFetch
      }
    );
    assert.strictEqual(mutedItem, null, 'Muted domains must be rejected');
  });

  it('4. Orchestrates missions end-to-end, respects feature toggle, and merges local + public briefing', async () => {
    const storage = createTestStorage();
    const mockFetch: typeof fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('scout-briefing.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: 1,
            generatedAt: '2026-12-08T06:15:00.000Z',
            briefSummary: 'Geplanter Morgenlauf',
            items: []
          })
        } as Response;
      }
      const customHtml = url.includes('epistemic-agency')
        ? SAMPLE_VALID_HTML.replaceAll(
            'Inference-Time Compute Scaling in Sparse Mixture-of-Experts',
            'Epistemic Agency and Reflective Judgment in AI-Mediated Learning'
          )
        : SAMPLE_VALID_HTML;
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        text: async () => customHtml
      } as Response;
    };

    // When disabled, zero network/search calls run
    let searchCalls = 0;
    const disabledProfile: UserProfile = {
      ...DEFAULT_USER_PROFILE,
      enabledModules: {
        ...DEFAULT_USER_PROFILE.enabledModules,
        gemini_scout: false
      }
    };
    const disabledRes = await runGeminiLearningScout({
      profile: disabledProfile,
      storage,
      searchRunner: async () => {
        searchCalls++;
        return { text: '{"discoveries":[]}', usage: { inputTokens: 1, outputTokens: 1, costEur: 0 }, modelUsed: 'test' };
      }
    });
    assert.strictEqual(searchCalls, 0, 'Disabled gemini_scout must make 0 AI calls');
    assert.strictEqual(disabledRes.items.length, 0);

    // When enabled, runs missions, verifies URLs, deduplicates across missions, and persists locally
    const enabledRes = await runGeminiLearningScout({
      profile: DEFAULT_USER_PROFILE,
      storage,
      missions: ['mechanism', 'hidden_gem'],
      verifyHttp: true,
      strictContentGate: true,
      fetchImpl: mockFetch,
      searchRunner: async (_prompt, mission) => {
        searchCalls++;
        const slug = mission === 'mechanism' ? 'moe-scaling' : 'epistemic-agency';
        return {
          text: JSON.stringify({
            discoveries: [
              {
                title:
                  mission === 'mechanism'
                    ? 'Inference-Time Compute Scaling in Sparse Mixture-of-Experts'
                    : 'Epistemic Agency and Reflective Judgment in AI-Mediated Learning',
                url: `https://research.deeplab.org/2026/${slug}`,
                publisher: 'DeepLab Research',
                primaryTopic: mission === 'mechanism' ? 'ai_apple' : 'philosophy_ethics',
                triggerReason: 'Gezielte Vertiefung für deinen Lernfokus',
                summary:
                  'Detaillierte empirische Untersuchung mit überprüfbaren Messwerten zur Architektur-Effizienz und erkenntnistheoretischen Einordnung moderner Lernsysteme über mehrere Versuchsreihen hinweg.',
                takeaways: [
                  'Dynamisches Router-Annealing senkt die Lastunwucht in langen Ketten um 38 Prozent.',
                  'KV-Cache-Speicherbandbreite begrenzt den Durchsatz ab 8.192 Verifikations-Tokens.'
                ]
              }
            ]
          }),
          groundingChunks: [
            {
              uri: `https://research.deeplab.org/2026/${slug}`,
              title: 'Research Paper'
            }
          ],
          usage: { inputTokens: 100, outputTokens: 120, costEur: 0.001 },
          modelUsed: 'gemini-2.5-flash'
        };
      }
    });

    assert.strictEqual(searchCalls, 2);
    assert.strictEqual(enabledRes.items.length, 2);

    const briefing = await loadScoutBriefing({
      forceRefresh: true,
      storage,
      fetchImpl: mockFetch
    });
    assert.strictEqual(briefing.items.length, 2, 'loadScoutBriefing must include persisted verified items');
  });

  it('5. Keeps experimental files modular, calm (zero emojis in GeminiScoutCard), and preserves scroll-lock contracts', () => {
    const scoutCardSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/ui/components/GeminiScoutCard.tsx'),
      'utf-8'
    );
    assert.ok(
      !/[\p{Extended_Pictographic}]/u.test(scoutCardSrc),
      'GeminiScoutCard.tsx must contain zero emojis'
    );
    assert.ok(scoutCardSrc.includes('Experimentell'));
    assert.ok(scoutCardSrc.includes('Autonomer Lern-Scout'));

    const workflowPath = path.resolve(__dirname, '../.github/workflows/gemini-scout.yml');
    const runnerPath = path.resolve(__dirname, '../scripts/run-gemini-scout.ts');
    const publicBriefingPath = path.resolve(__dirname, '../public/scout-briefing.json');
    assert.ok(fs.existsSync(workflowPath), 'Dedicated scheduled workflow must exist');
    assert.ok(fs.existsSync(runnerPath), 'Standalone CLI runner must exist');
    assert.ok(fs.existsSync(publicBriefingPath), 'Public scout-briefing.json must exist');

    const parsedPublic = JSON.parse(fs.readFileSync(publicBriefingPath, 'utf-8')) as {
      version: number;
      items: FeedItem[];
    };
    assert.strictEqual(parsedPublic.version, 1);
    assert.ok(Array.isArray(parsedPublic.items));
  });
});

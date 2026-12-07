import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSubstantiveHackerNewsCopy,
  ContinuousLiveNewsService,
  fetchHackerNewsTopComments,
  isEditorialQualityHackerNewsStory,
  isFrontierAiBreakthroughTitle
} from '../src/core/data/continuousLiveNewsService';
import {
  BRIGHT_WEB_CHANNEL_FEEDS,
  fetchRedditTopComments,
  SubchannelFlourishService,
  TOPIC_SUBREDDITS
} from '../src/core/ingestion/subchannelFlourishService';
import { CORE_FEED_SOURCES, VERIFIED_FEED_SOURCES } from '../src/core/ingestion/sources';
import { satisfiesDefaultCuratedStandard } from '../src/core/enrichment/batchEnricher';
import { FeedItemSchema } from '../src/core/domain/types';

describe('v26 Acceleration Sources, HN Breakthrough Filter & Real Top Comments', () => {
  it('1. isEditorialQualityHackerNewsStory & isFrontierAiBreakthroughTitle admit Frontier AI releases while keeping stub/wetlab/drama rejections intact', () => {
    // Concise & versioned Frontier AI breakthroughs MUST pass
    assert.equal(isFrontierAiBreakthroughTitle('Claude 4.5 Sonnet'), true);
    assert.equal(isEditorialQualityHackerNewsStory('Claude 4.5 Sonnet', 'anthropic.com'), true);
    assert.equal(isEditorialQualityHackerNewsStory('DeepSeek-V3.2 Released', 'deepseek.com'), true);
    assert.equal(isEditorialQualityHackerNewsStory('Qwen 3.5 Open Weights', 'huggingface.co'), true);
    assert.equal(isEditorialQualityHackerNewsStory('GPT-5.2 System Card', 'openai.com'), true);
    assert.equal(isEditorialQualityHackerNewsStory('ARC-AGI-2 Reasoning Benchmark', 'arcprize.org'), true);
    assert.equal(isEditorialQualityHackerNewsStory('SWE-bench Verified AI Agents', 'swebench.com'), true);

    // Existing rejections MUST remain rejected
    assert.equal(isEditorialQualityHackerNewsStory('Ggml v1.0.0', 'github.com'), false);
    assert.equal(isEditorialQualityHackerNewsStory("Terminal borders that don't cost a cell", 'joshka.net'), false);
    assert.equal(
      isEditorialQualityHackerNewsStory('Found: A protein that drives ageing without unleashing inflammation', 'nature.com'),
      false
    );
    assert.equal(
      isEditorialQualityHackerNewsStory('OpenAI investors push for restoring Sam Altman as CEO', 'reuters.com'),
      false
    );
    assert.equal(
      isEditorialQualityHackerNewsStory("Man storms Meta's offices after Instagram account suspension", 'theverge.com'),
      false
    );
    assert.equal(
      isEditorialQualityHackerNewsStory('California bill would ban car subscriptions and post-purchase fees', 'latimes.com'),
      false
    );
  });

  it('2. fetchHackerNewsTopComments strips HTML/entities, skips deleted/dead/flagged/short/link-only replies, trims cleanly, and never throws offline', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://hn.algolia.com/api/v1/items/424242') {
        return new Response(
          JSON.stringify({
            id: 424242,
            children: [
              { id: 1, author: 'ghost', text: '<p>Deleted comment that is long enough otherwise but flagged.</p>', deleted: true },
              { id: 2, author: 'deaduser', text: '<p>Dead comment with plenty of characters to test dead flag.</p>', dead: true },
              { id: 3, author: 'flaggeduser', text: '<p>Flagged comment with plenty of characters to test flagged filter.</p>', flagged: true },
              { id: 4, author: 'shorty', text: '<p>Great release!</p>' },
              {
                id: 5,
                author: 'linker',
                text: '<p><a href="https://arxiv.org/abs/2501.00001?very_long_tracking_token_exceeding_80_chars_easily">https://arxiv.org/abs/2501.00001?very_long_tracking_token_exceeding_80_chars_easily</a></p>'
              },
              {
                id: 6,
                author: 'systems_eng',
                text: '<p>We benchmarked Claude 4.5 Sonnet&#x27;s multi-file refactoring &amp; tool use on our internal Rust monorepo.</p><p>Latencies dropped ~22% and &quot;silent stub&quot; regressions disappeared once we enabled strict schema checks. The reasoning trace stayed coherent across 45+ tool calls without drifting off spec.</p>'
              },
              {
                id: 7,
                author: 'ml_researcher',
                text: '<p>Interesting result on SWE-bench Verified: test-time compute helps most when paired with deterministic compiler feedback rather than open-ended retries.</p>'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error('Network offline');
    }) as typeof fetch;

    try {
      const comments = await fetchHackerNewsTopComments('424242', 3);
      assert.equal(comments.length, 2);
      assert.equal(comments[0].author, 'systems_eng');
      assert.equal(comments[0].platform, 'Hacker News');
      assert.equal(comments[0].url, 'https://news.ycombinator.com/item?id=6');
      assert.ok(!comments[0].excerpt.includes('<p>'), 'HTML tags must be stripped');
      assert.ok(!comments[0].excerpt.includes('&#x27;'), 'HTML entities must be decoded');
      assert.ok(comments[0].excerpt.includes("Sonnet's"), 'Apostrophe entity must decode cleanly');
      assert.ok(comments[0].excerpt.includes('&'), 'Ampersand entity must decode cleanly');
      assert.ok(comments[0].excerpt.length <= 280, `Excerpt must be trimmed <= 280 chars, got ${comments[0].excerpt.length}`);
      assert.ok(comments[0].excerpt.endsWith('.'), `Long comment must trim at sentence boundary: "${comments[0].excerpt}"`);

      assert.equal(comments[1].author, 'ml_researcher');
      assert.equal(comments[1].url, 'https://news.ycombinator.com/item?id=7');

      // Offline error safety
      const offline = await fetchHackerNewsTopComments('999999', 3);
      assert.deepEqual(offline, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('3. buildSubstantiveHackerNewsCopy & fetchHackerNewsLiveJson weave real lead/topComments and attach communityHighlights', async () => {
    const copy = buildSubstantiveHackerNewsCopy({
      title: 'Claude 4.5 Sonnet',
      domain: 'anthropic.com',
      targetUrl: 'https://www.anthropic.com/news/claude-4-5-sonnet',
      hnUrl: 'https://news.ycombinator.com/item?id=555001',
      points: 680,
      commentsCount: 245,
      articleLead:
        'Anthropic introduces Claude 4.5 Sonnet with major gains on SWE-bench Verified, multi-step agentic coding, and tool reliability.',
      topComments: [
        {
          author: 'compiler_dev',
          platform: 'Hacker News',
          excerpt:
            'In production codebases, the jump in tool-call precision cuts retry loops in half during complex TypeScript migrations.',
          url: 'https://news.ycombinator.com/item?id=555009'
        }
      ]
    });

    assert.ok(copy.feedText.length >= 160);
    assert.ok(copy.articleBody.length >= 260);
    assert.ok(!copy.feedText.includes('untersucht zentrale Fragen aus dem Themenfeld'));
    assert.ok(copy.feedText.includes('SWE-bench Verified'));
    assert.ok(copy.feedText.includes('compiler_dev'));
    assert.ok(copy.articleBody.includes('Stimmen aus der Hacker-News-Diskussion'));

    const originalFetch = globalThis.fetch;
    const nowIso = new Date().toISOString();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('hn.algolia.com/api/v1/search')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                objectID: '88001',
                title: 'Claude 4.5 Sonnet',
                url: 'https://www.anthropic.com/news/claude-4-5-sonnet',
                points: 720,
                num_comments: 310,
                created_at: nowIso
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://hn.algolia.com/api/v1/items/88001') {
        return new Response(
          JSON.stringify({
            id: 88001,
            children: [
              {
                id: 88002,
                author: 'practitioner_1',
                text: '<p>Testing it on long-horizon debugging shows far fewer hallucinated imports and steady reasoning over 30 files.</p>'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    try {
      const hnItems = await ContinuousLiveNewsService.fetchHackerNewsLiveJson(4);
      assert.equal(hnItems.length, 1);
      assert.equal(hnItems[0].title, 'Claude 4.5 Sonnet');
      assert.ok(Array.isArray(hnItems[0].communityHighlights) && hnItems[0].communityHighlights.length === 1);
      assert.equal(hnItems[0].communityHighlights![0].author, 'practitioner_1');
      assert.ok(hnItems[0].feedText.includes('practitioner_1'));
      assert.equal(FeedItemSchema.safeParse(hnItems[0]).success, true);
      assert.equal(satisfiesDefaultCuratedStandard(hnItems[0]), true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('4. fetchRedditTopComments filters stickied/AutoModerator/deleted/short comments, and AI lanes attach real communityHighlights', async () => {
    const originalFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchedUrls.push(url);

      if (url.includes('reddit.com/r/LocalLLaMA/top.json')) {
        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  data: {
                    id: 'rd_llama_1',
                    title: 'Qwen 3.5 Open Weights 72B quantization benchmarks on Apple Silicon',
                    selftext: '',
                    permalink: '/r/LocalLLaMA/comments/rd_llama_1/qwen_35_open_weights/',
                    url: 'https://huggingface.co/Qwen/Qwen3.5-72B',
                    score: 480,
                    num_comments: 94,
                    created_utc: Math.floor(Date.now() / 1000) - 1800,
                    author: 'local_bench'
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('reddit.com/r/singularity/top.json') || url.includes('reddit.com/r/MachineLearning/top.json')) {
        return new Response(JSON.stringify({ data: { children: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      if (url === 'https://www.reddit.com/r/LocalLLaMA/comments/rd_llama_1/qwen_35_open_weights/.json?limit=8&sort=top') {
        return new Response(
          JSON.stringify([
            { data: { children: [] } },
            {
              data: {
                children: [
                  {
                    kind: 't1',
                    data: {
                      id: 'mod1',
                      author: 'AutoModerator',
                      stickied: true,
                      score: 1,
                      body: 'Please keep discussions civil and include quantization details when posting benchmarks.'
                    }
                  },
                  {
                    kind: 't1',
                    data: {
                      id: 'del1',
                      author: '[deleted]',
                      score: 10,
                      body: '[deleted]'
                    }
                  },
                  {
                    kind: 't1',
                    data: {
                      id: 'short1',
                      author: 'lurker',
                      score: 45,
                      body: 'Looks fast on M3 Max!'
                    }
                  },
                  {
                    kind: 't1',
                    data: {
                      id: 'good1',
                      author: 'mlx_hacker',
                      score: 142,
                      permalink: '/r/LocalLLaMA/comments/rd_llama_1/qwen_35_open_weights/good1/',
                      body: 'On a 96GB M2 Max with MLX 4-bit quantization we measured 24 tok/s at 16k context with almost zero degradation on coding evals.'
                    }
                  }
                ]
              }
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('hn.algolia.com/api/v1/search_by_date')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                objectID: '77001',
                title: 'DeepSeek-V3.2 Released',
                url: 'https://deepseek.com/news/v3-2',
                points: 540,
                num_comments: 190,
                created_at: new Date().toISOString()
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://hn.algolia.com/api/v1/items/77001') {
        return new Response(
          JSON.stringify({
            id: 77001,
            children: [
              {
                id: 77002,
                author: 'eval_runner',
                text: '<p>Sparse attention keeps KV-cache footprint remarkably small on 128k contexts without hurting multi-hop recall.</p>'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    try {
      const directComments = await fetchRedditTopComments(
        '/r/LocalLLaMA/comments/rd_llama_1/qwen_35_open_weights/',
        'LocalLLaMA',
        3
      );
      assert.equal(directComments.length, 1);
      assert.equal(directComments[0].author, 'mlx_hacker');
      assert.equal(directComments[0].platform, 'r/LocalLLaMA');
      assert.equal(directComments[0].score, 142);

      const profile = SubchannelFlourishService.buildQueryProfile('c/acceleration');
      assert.deepEqual(profile.subreddits, ['singularity', 'LocalLLaMA', 'MachineLearning']);

      const today = new Date().toISOString().slice(0, 10);
      const redditItems = await SubchannelFlourishService.fetchRedditCommunityLane(profile, today);
      assert.ok(
        fetchedUrls.some(u => u.includes('/r/singularity/top.json?t=day&limit=5')) &&
          fetchedUrls.some(u => u.includes('/r/LocalLLaMA/top.json?t=day&limit=5')) &&
          fetchedUrls.some(u => u.includes('/r/MachineLearning/top.json?t=day&limit=5')),
        'AI Reddit lane must query 24h top threads across singularity, LocalLLaMA, MachineLearning'
      );
      assert.equal(redditItems.length, 1);
      assert.ok(redditItems[0].communityHighlights && redditItems[0].communityHighlights.length === 1);
      assert.ok(redditItems[0].feedText.includes('mlx_hacker'));
      assert.ok(
        !redditItems[0].feedText.includes('Die Debatte verbindet praktische Erfahrungswerte'),
        'Must prefer real top comment excerpt over generic template filler'
      );
      assert.equal(satisfiesDefaultCuratedStandard(redditItems[0]), true);

      const hnLaneItems = await SubchannelFlourishService.fetchHackerNewsCommunityLane(profile, today);
      assert.ok(
        fetchedUrls.some(u => u.includes('search_by_date') && u.includes('numericFilters=points>40')),
        'AI HN lane must use search_by_date with numericFilters=points>40'
      );
      assert.equal(hnLaneItems.length, 1);
      assert.ok(hnLaneItems[0].communityHighlights && hnLaneItems[0].communityHighlights.length === 1);
      assert.equal(hnLaneItems[0].communityHighlights![0].author, 'eval_runner');
      assert.ok(hnLaneItems[0].feedText.includes('eval_runner'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('5. BRIGHT_WEB_CHANNEL_FEEDS["c/acceleration"], TOPIC_SUBREDDITS.ai_apple & ACTIVE_CORE_SOURCES include all Frontier AI feeds without duplicates', () => {
    assert.deepEqual(TOPIC_SUBREDDITS.ai_apple, ['singularity', 'LocalLLaMA', 'MachineLearning']);

    const accelFeeds = BRIGHT_WEB_CHANNEL_FEEDS['c/acceleration'] || [];
    const expectedRssUrls = [
      'https://simonwillison.net/atom/everything/',
      'https://news.smol.ai/rss.xml',
      'https://huggingface.co/blog/feed.xml',
      'https://openai.com/news/rss.xml',
      'https://www.anthropic.com/news/rss.xml',
      'https://deepmind.google/blog/rss.xml',
      'https://importai.substack.com/feed',
      'https://www.latent.space/feed',
      'https://magazine.sebastianraschka.com/feed',
      'https://www.oneusefulthing.org/feed',
      'https://thezvi.substack.com/feed',
      'https://www.technologyreview.com/feed/',
      'https://feeds.arstechnica.com/arstechnica/technology-lab'
    ];
    for (const url of expectedRssUrls) {
      assert.ok(
        accelFeeds.some(f => f.rssUrl === url),
        `BRIGHT_WEB_CHANNEL_FEEDS['c/acceleration'] missing ${url}`
      );
    }

    const normalizeUrl = (u: string) =>
      u.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
    const coreByNormUrl = new Map(CORE_FEED_SOURCES.map(s => [normalizeUrl(s.url), s]));
    const requiredCoreAiUrls = [
      'https://news.smol.ai/rss.xml',
      'https://openai.com/news/rss.xml',
      'https://www.anthropic.com/news/rss.xml',
      'https://deepmind.google/blog/rss.xml',
      'https://importai.substack.com/feed',
      'https://www.latent.space/feed',
      'https://magazine.sebastianraschka.com/feed',
      'https://www.oneusefulthing.org/feed',
      'https://thezvi.substack.com/feed',
      'https://huggingface.co/blog/feed.xml'
    ];
    for (const url of requiredCoreAiUrls) {
      const source = coreByNormUrl.get(normalizeUrl(url));
      assert.ok(source, `Expected ${url} in ACTIVE_CORE_SOURCES`);
      assert.equal(source.primaryTopic, 'ai_apple');
    }

    // Verify zero duplicate IDs or normalized URLs across VERIFIED_FEED_SOURCES
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    for (const src of VERIFIED_FEED_SOURCES) {
      assert.equal(seenIds.has(src.id), false, `Duplicate ID: ${src.id}`);
      seenIds.add(src.id);
      const norm = normalizeUrl(src.url);
      assert.equal(seenUrls.has(norm), false, `Duplicate normalized URL: ${norm}`);
      seenUrls.add(norm);
    }
  });
});

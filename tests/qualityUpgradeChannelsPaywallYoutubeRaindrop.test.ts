import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_SUBCHANNELS,
  SpaceRepository,
  canonicalSpaceHandle
} from '../src/core/spaces/spaceRepository';
import { MemoryStorageDriver, AtemStorage } from '../src/core/data/storage';
import { FeedItem, FeedItemSchema } from '../src/core/domain/types';
import {
  classifyTopicDeterministically,
  clusterRelatedStories,
  isPaywalledOrUnreadableStub,
  sanitizeCuratedFeedItem,
  satisfiesDefaultCuratedStandard
} from '../src/core/enrichment/batchEnricher';
import { extractCleanArticleFromHtml } from '../src/core/ingestion/webContentExtractor';
import { isYouTubeShortEntry, parseFeedXml } from '../src/core/ingestion/rssParser';
import { rankBloomScrollFeed, ScoredFeedItem } from '../src/core/domain/ranking';
import { RaindropService } from '../src/core/raindrop/raindropService';
import { REAL_KNOWLEDGE_VAULT } from '../src/core/data/realKnowledgeVault';

function makeBaseItem(id: string, overrides: Partial<FeedItem> = {}): FeedItem {
  const base = REAL_KNOWLEDGE_VAULT[0];
  return FeedItemSchema.parse({
    ...base,
    id,
    title: overrides.title || 'Epistemische Tiefe in einer beschleunigten Medienwelt',
    subtitle: overrides.subtitle || 'Warum ruhiges Lesen tiefe Analyse fördert.',
    feedText:
      overrides.feedText ||
      'Eine ausführliche Betrachtung über langfristige Aufmerksamkeit, methodische Sorgfalt und wissenschaftliche Einordnung jenseits kurzlebiger Schlagzeilen.',
    body:
      overrides.body ||
      'Eine ausführliche Betrachtung über langfristige Aufmerksamkeit, methodische Sorgfalt und wissenschaftliche Einordnung jenseits kurzlebiger Schlagzeilen.',
    articleBody: overrides.articleBody,
    topics: overrides.topics || ['philosophy_ethics'],
    primaryTopic: overrides.primaryTopic || 'philosophy_ethics',
    space: overrides.space ?? 'c/dialektik',
    publishedAt: overrides.publishedAt || new Date().toISOString(),
    sourceDomain: overrides.sourceDomain || 'aeon.co',
    canonicalUrl: overrides.canonicalUrl || `https://aeon.co/essays/${id}`,
    sourceReferences: overrides.sourceReferences || [
      {
        publisher: overrides.sourceBroadcasterName || 'Aeon',
        originalUrl: overrides.canonicalUrl || `https://aeon.co/essays/${id}`,
        title: overrides.title || 'Essay',
        retrievalTimestamp: new Date().toISOString(),
        isVerified: true
      }
    ],
    wordCount: overrides.wordCount ?? 260,
    estimatedReadingMinutes: overrides.estimatedReadingMinutes ?? 2,
    ...overrides
  });
}

describe('Quality Upgrade — Channels, Paywalls, YouTube Shorts, Feed Balance & Raindrop', () => {
  it('1. Registers c/gesellschaft_politik, maps topic handles safely, and wires badge click to spaceName', async () => {
    const repo = new SpaceRepository(new AtemStorage(new MemoryStorageDriver()));
    const spaces = await repo.getAllSpaces();
    assert.ok(DEFAULT_SUBCHANNELS.some(s => s.handle === 'c/gesellschaft_politik'));
    assert.ok(spaces.some(s => s.handle === 'c/gesellschaft_politik'));

    assert.equal(canonicalSpaceHandle('c/philosophy_ethics'), 'c/dialektik');
    assert.equal(canonicalSpaceHandle('c/german_didactics'), 'c/didaktik_labor');
    assert.equal(canonicalSpaceHandle('c/ai_apple'), 'c/acceleration');

    const feedCardCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/ui/components/FeedCard.tsx'),
      'utf8'
    );
    assert.ok(
      feedCardCode.includes('onInvestigateTopic(spaceName)'),
      'SubchannelBadge press handler must pass spaceName instead of raw primaryTopic'
    );
    assert.equal(
      feedCardCode.includes('isVisualGalleryArchetype'),
      false,
      'Ordinary c/kunst_galerie magazine articles must not inherit museum plaque rendering'
    );
  });

  it('2. Fixes misclassifications across c/health_longevity, c/dialektik, c/acceleration, and c/synth_alchemie', () => {
    const fazDance = sanitizeCuratedFeedItem(
      makeBaseItem('live-faz-tanz', {
        title: 'Ausstellung zum Tanz: Stillgestellte Bewegung',
        feedText:
          'Eine kulturhistorische Ausstellung untersucht Fotografien und Choreographien im Wandel der Moderne über Jahrzehnte hinweg.',
        primaryTopic: 'health_biohacking',
        topics: ['health_biohacking'],
        space: 'c/health_longevity',
        sourceDomain: 'faz.net'
      })
    );
    assert.notEqual(fazDance.primaryTopic, 'health_biohacking');
    assert.notEqual(fazDance.space, 'c/health_longevity');

    const heiseIphone = sanitizeCuratedFeedItem(
      makeBaseItem('live-heise-iphone', {
        title: 'iPhone Duo: 400.000 optimierte Apps – kommt jetzt Bewegung rein?',
        feedText:
          'Ein Rückblick auf den App Store und neue Smartphone-Entwicklungen mit Blick auf Entwickler-Werkzeuge und Software-Ökosysteme.',
        primaryTopic: 'health_biohacking',
        topics: ['health_biohacking'],
        space: 'c/health_longevity',
        sourceDomain: 'heise.de'
      })
    );
    assert.notEqual(heiseIphone.primaryTopic, 'health_biohacking');
    assert.notEqual(heiseIphone.space, 'c/health_longevity');

    const leadStories = sanitizeCuratedFeedItem(
      makeBaseItem('live-leadstories-1', {
        title: 'Fact Check: FAKE Video Shows Candidate Rally Claim Before Midterms',
        feedText:
          'Social media claims circulating ahead of the election falsely attribute fabricated statements to political candidates.',
        primaryTopic: 'ai_apple',
        topics: ['ai_apple'],
        space: 'c/acceleration',
        sourceDomain: 'leadstories.com',
        canonicalUrl: 'https://leadstories.com/hoax-alert/2026/12/fact-check.html'
      })
    );
    assert.equal(leadStories.space, 'c/gesellschaft_politik');

    const tagesschauPolitics = sanitizeCuratedFeedItem(
      makeBaseItem('live-tagesschau-pol', {
        title: 'Bundestag berät über neues Gesetz und Koalitionsbeschluss',
        feedText:
          'Im Parlament debattieren Abgeordnete der Regierungskoalition über das geplante Reformpaket und verfassungsrechtliche Fristen.',
        primaryTopic: 'philosophy_ethics',
        topics: ['philosophy_ethics'],
        space: 'c/dialektik',
        sourceDomain: 'tagesschau.de'
      })
    );
    assert.equal(tagesschauPolitics.space, 'c/gesellschaft_politik');

    const realPhilosophy = sanitizeCuratedFeedItem(
      makeBaseItem('live-sep-kant', {
        title: 'Epistemische Rechtfertigung und Kants Kritik der reinen Vernunft',
        feedText:
          'Eine philosophische Analyse über Erkenntnistheorie, moralische Urteilskraft und normative Ethik im Anschluss an Immanuel Kant.',
        primaryTopic: 'philosophy_ethics',
        topics: ['philosophy_ethics'],
        space: 'c/dialektik',
        sourceDomain: 'plato.stanford.edu'
      })
    );
    assert.equal(realPhilosophy.space, 'c/dialektik');
    assert.equal(realPhilosophy.primaryTopic, 'philosophy_ethics');

    const nasaModular = sanitizeCuratedFeedItem(
      makeBaseItem('live-nasa-modular', {
        title: 'Modular Optical Filter Assembly Tested on Next-Gen Space Telescope',
        feedText:
          'NASA engineers evaluated a modular infrared filter and high-frequency telemetry array for deep-space astronomy.',
        primaryTopic: 'sound_synthesis',
        topics: ['sound_synthesis'],
        space: 'c/synth_alchemie',
        sourceDomain: 'science.nasa.gov',
        canonicalUrl: 'https://science.nasa.gov/mission/modular-filter-test'
      })
    );
    assert.notEqual(nasaModular.space, 'c/synth_alchemie');
    assert.notEqual(
      classifyTopicDeterministically(nasaModular.title, nasaModular.feedText, 'science_society'),
      'sound_synthesis'
    );
  });

  it('3. clusterRelatedStories collapses 4-5 AfD-Verbots* news items into 1 Dossier card', () => {
    const now = Date.now();
    const makeNews = (id: string, pub: string, title: string, hoursAgo: number) =>
      makeBaseItem(id, {
        title,
        space: 'c/gesellschaft_politik',
        primaryTopic: 'science_society',
        publishedAt: new Date(now - hoursAgo * 3600_000).toISOString(),
        sourceDomain: `${pub.toLowerCase()}.de`,
        sourceBroadcasterName: pub,
        wordCount: pub === 'BR24' ? 520 : 190,
        sourceReferences: [
          {
            publisher: pub,
            originalUrl: `https://${pub.toLowerCase()}.de/${id}`,
            title,
            retrievalTimestamp: new Date().toISOString(),
            isVerified: true
          }
        ]
      });

    const clusterPool = [
      makeNews('dlf-1', 'Deutschlandfunk', 'Dobrindt offenbar gegen Arbeitsgruppe zu AfD-Verbotsantrag', 2),
      makeNews('br-1', 'BR24', 'Bundesrat will rechtlichen Umgang mit AfD prüfen lassen', 3),
      makeNews('br-2', 'BR24', 'AfD-Verbotsprüfung: Dobrindt will wohl Arbeitsgruppe stoppen', 4),
      makeNews('zdf-1', 'ZDFheute', 'Prüfung von AfD-Verbot: „Richtigen Zeitpunkt gibt es nie“', 5),
      makeNews('sp-1', 'Spiegel', 'News des Tages: AfD-Verbots-Prüfung im Bundesrat und Debatte', 6),
      makeBaseItem('unrelated-essay', {
        title: 'Contemplative Ecology and Silent Attention in Kyoto Gardens',
        space: 'c/kontemplation',
        primaryTopic: 'contemplation_mind'
      })
    ];

    const clustered = clusterRelatedStories(clusterPool);
    const dossiers = clustered.filter(i => i.isStoryDossier);
    assert.equal(dossiers.length, 1, 'Expected all AfD-Verbot stories to collapse into 1 dossier');
    assert.ok(
      (dossiers[0].corroboratingSources?.length ?? 0) >= 3,
      `Expected >= 3 corroborating sources, got ${dossiers[0].corroboratingSources?.length}`
    );
    assert.ok(clustered.some(i => i.id === 'unrelated-essay'));
  });

  it('4. Rejects paywalled stubs, JSON-LD isAccessibleForFree: false, and strips nav menu clutter', () => {
    const spiegelStub = makeBaseItem('live-spiegel-stub', {
      title: 'News des Tages: Debatte im Bundesrat',
      feedText: 'Ein kurzer Satz als Teaser für ein kostenpflichtiges Abo-Angebot.',
      body: 'Ein kurzer Satz als Teaser für ein kostenpflichtiges Abo-Angebot.',
      sourceDomain: 'spiegel.de',
      canonicalUrl: 'https://www.spiegel.de/politik/deutschland/test-a-123.html',
      wordCount: 24
    });
    assert.equal(isPaywalledOrUnreadableStub(spiegelStub), true);
    assert.equal(satisfiesDefaultCuratedStandard(spiegelStub), false);

    const wiredStub = makeBaseItem('live-wired-stub', {
      title: 'Soldier Acquitted in Landmark Case',
      feedText: 'Short thirty-word RSS teaser that requires clicking out behind a metered paywall.',
      body: 'Short thirty-word RSS teaser that requires clicking out behind a metered paywall.',
      sourceDomain: 'wired.com',
      canonicalUrl: 'https://www.wired.com/story/test-case/',
      wordCount: 34
    });
    assert.equal(isPaywalledOrUnreadableStub(wiredStub), true);
    assert.equal(satisfiesDefaultCuratedStandard(wiredStub), false);

    const paywallHtml = `
      <html>
        <head>
          <title>SPIEGEL Plus Test</title>
          <script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script>
        </head>
        <body><article><p>Nur ein kleiner Vorspann.</p></article></body>
      </html>
    `;
    const harvestedPaywall = extractCleanArticleFromHtml(paywallHtml, 'https://www.spiegel.de/plus/test');
    assert.equal(harvestedPaywall.isPaywalled, true);

    const navPollutedHtml = `
      <html>
        <head><title>Leipziger Debatte – L-IZ</title></head>
        <body>
          <div class="top-nav menu"><ul><li>LoginLogout</li><li>Startseite</li><li>VPN Vergleich</li><li>Stellenmarkt</li></ul></div>
          <article>
            <h1>Leipziger Debatte</h1>
            <p>Der Leipziger Stadtrat hat nach langer Diskussion einen tragfähigen Kompromiss für die kommunale Kulturförderung beschlossen.</p>
            <p>Im Fokus stehen langfristige Investitionen in öffentliche Bibliotheken, freie Theater und Stadtteilzentren.</p>
          </article>
        </body>
      </html>
    `;
    const cleaned = extractCleanArticleFromHtml(navPollutedHtml, 'https://www.l-iz.de/politik/leipzig');
    assert.equal(cleaned.isPaywalled, undefined);
    assert.equal(cleaned.fullMarkdownBody.includes('LoginLogout'), false);
    assert.equal(cleaned.fullMarkdownBody.includes('VPN Vergleich'), false);
    assert.equal(cleaned.fullMarkdownBody.includes('Stellenmarkt'), false);
    assert.ok(cleaned.fullMarkdownBody.includes('kommunale Kulturförderung'));
  });

  it('5. Strictly bans YouTube Shorts while keeping full-length 16:9 video-essays', () => {
    assert.equal(
      isYouTubeShortEntry('https://www.youtube.com/shorts/7ho6vc1HCuE', 'Root Access in Seconds'),
      true
    );
    assert.equal(
      isYouTubeShortEntry('https://www.youtube.com/watch?v=A_5xGnBny0k', 'Quick Science #shorts'),
      true
    );
    assert.equal(
      isYouTubeShortEntry('https://www.youtube.com/watch?v=zqzk43bSdDI', 'What if AI solved the Riemann Hypothesis?'),
      false
    );

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <entry>
          <id>yt:video:short123456</id>
          <title>Quick Short Clip</title>
          <link rel="alternate" href="https://www.youtube.com/shorts/short123456" />
          <published>2026-12-18T10:00:00Z</published>
          <media:group>
            <media:description>Short vertical clip explanation.</media:description>
            <media:thumbnail url="https://i.ytimg.com/vi/short123456/hqdefault.jpg" />
          </media:group>
        </entry>
        <entry>
          <id>yt:video:essay123456</id>
          <title>Deep Mathematical Beauty in Fourier Series</title>
          <link rel="alternate" href="https://www.youtube.com/watch?v=essay123456" />
          <published>2026-12-18T11:00:00Z</published>
          <media:group>
            <media:description>A twenty-minute visual exploration of complex Fourier transformations.</media:description>
            <media:thumbnail url="https://i.ytimg.com/vi/essay123456/hqdefault.jpg" />
          </media:group>
        </entry>
      </feed>`;
    const parsed = parseFeedXml(atomXml, 'yt-3blue1brown');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].link, 'https://www.youtube.com/watch?v=essay123456');

    const shortFeedItem = makeBaseItem('live-yt-short', {
      title: 'ROOT ACCESS IN SECONDS?',
      format: 'youtube_gem',
      space: 'c/youtube',
      primaryTopic: 'youtube_gems',
      topics: ['youtube_gems'],
      sourceDomain: 'youtube.com',
      canonicalUrl: 'https://www.youtube.com/shorts/7ho6vc1HCuE',
      imageUrl: 'https://i.ytimg.com/vi/7ho6vc1HCuE/hqdefault.jpg',
      sourceReferences: [
        {
          publisher: 'Computerphile',
          originalUrl: 'https://www.youtube.com/shorts/7ho6vc1HCuE',
          title: 'ROOT ACCESS IN SECONDS?',
          retrievalTimestamp: new Date().toISOString(),
          isVerified: true
        }
      ]
    });
    assert.equal(satisfiesDefaultCuratedStandard(shortFeedItem), false);
  });

  it('6. rankBloomScrollFeed caps c/gesellschaft_politik and prioritizes high-affinity essays over low-affinity <24h news', () => {
    const now = Date.now();
    const pool: ScoredFeedItem[] = [];

    for (let i = 0; i < 16; i++) {
      pool.push({
        ...makeBaseItem(`pol-${i}`, {
          title: `Tagespolitik Eilmeldung ${i}`,
          space: 'c/gesellschaft_politik',
          primaryTopic: 'science_society',
          sourceDomain: `news-${i}.example.de`,
          publishedAt: new Date(now - (i + 1) * 3600_000).toISOString(),
          wordCount: 160
        }),
        score: 0.62,
        scoreBreakdown: {} as ScoredFeedItem['scoreBreakdown']
      });
    }

    const deepSpaces: Array<{ space: string; topic: FeedItem['primaryTopic']; domain: string }> = [
      { space: 'c/dialektik', topic: 'philosophy_ethics', domain: 'aeon.co' },
      { space: 'c/books', topic: 'book_mastery', domain: 'themarginalian.org' },
      { space: 'c/didaktik_labor', topic: 'german_didactics', domain: 'deutsches-schulportal.de' },
      { space: 'c/acceleration', topic: 'ai_apple', domain: 'simonwillison.net' },
      { space: 'c/synth_alchemie', topic: 'sound_synthesis', domain: 'cdm.link' },
      { space: 'c/kontemplation', topic: 'contemplation_mind', domain: 'psyche.co' },
      { space: 'c/serendipity', topic: 'science_society', domain: 'quantamagazine.org' },
      { space: 'c/youtube', topic: 'youtube_gems', domain: 'youtube.com' }
    ];

    for (let i = 0; i < 32; i++) {
      const spec = deepSpaces[i % deepSpaces.length];
      pool.push({
        ...makeBaseItem(`essay-${i}`, {
          title: `Vertiefender Essay ${i} über Erkenntnistheorie und Praxis`,
          space: spec.space,
          primaryTopic: spec.topic,
          format: spec.space === 'c/youtube' ? 'youtube_gem' : 'long_invitation',
          sourceDomain: `${i}-${spec.domain}`,
          publishedAt: new Date(now - (3 + (i % 5)) * 86400_000).toISOString(),
          wordCount: 950
        }),
        score: 0.91,
        scoreBreakdown: {} as ScoredFeedItem['scoreBreakdown']
      });
    }

    const ranked = rankBloomScrollFeed(pool);
    const top30 = ranked.slice(0, 30);
    const politicsInTop30 = top30.filter(i => i.space === 'c/gesellschaft_politik').length;
    assert.ok(politicsInTop30 <= 5, `Expected <= 5 politics cards in top 30, got ${politicsInTop30}`);
    assert.notEqual(top30[0].space, 'c/gesellschaft_politik', 'Top card should be a high-affinity essay, not low-affinity daily news');
  });

  it('7. RaindropService maps bookmarks to valid channel handles, classifies untagged items, and preserves NewsHubModal contract', () => {
    const philoBookmark = RaindropService.convertRaindropToFeedItem({
      _id: 9001,
      title: 'Phenomenology and Attention',
      excerpt: 'How sustained philosophical attention shapes perception.',
      link: 'https://aeon.co/essays/phenomenology-attention',
      domain: 'aeon.co',
      tags: ['philosophy'],
      cover: '',
      created: new Date().toISOString(),
      type: 'article'
    });
    assert.equal(philoBookmark.space, 'c/dialektik');

    const untaggedDidactics = RaindropService.convertRaindropToFeedItem({
      _id: 9002,
      title: 'Sokratische Gesprächsführung im Ethikunterricht der Oberstufe',
      excerpt: 'Methodische Impulse für guten Unterricht und Lernkultur.',
      link: 'https://deutsches-schulportal.de/konzepte/sokratisch',
      domain: 'deutsches-schulportal.de',
      tags: [],
      cover: '',
      created: new Date().toISOString(),
      type: 'article'
    });
    assert.equal(untaggedDidactics.primaryTopic, 'german_didactics');
    assert.equal(untaggedDidactics.space, 'c/didaktik_labor');

    const youtubeBookmark = RaindropService.convertRaindropToFeedItem({
      _id: 9003,
      title: 'The Art of Modular Synthesis',
      excerpt: 'Exploring analog waveshaping and Buchla West Coast synthesis.',
      link: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      domain: 'youtube.com',
      tags: [],
      cover: '',
      created: new Date().toISOString(),
      type: 'video'
    });
    assert.equal(youtubeBookmark.format, 'youtube_gem');
    assert.equal(youtubeBookmark.space, 'c/youtube');
    assert.equal(youtubeBookmark.youtubeMeta?.videoId, 'dQw4w9WgXcQ');
    assert.ok(youtubeBookmark.imageUrl?.includes('dQw4w9WgXcQ'));

    const newsHubCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/ui/components/NewsHubModal.tsx'),
      'utf8'
    );
    assert.equal(newsHubCode.includes('raindrop'), false);
  });
});

import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_USER_PROFILE } from '../src/core/data/fixtures';
import { FeedItem, FeedItemSchema, ReadingInteraction, UserProfile } from '../src/core/domain/types';
import { DEFAULT_GEMINI_MODEL } from '../src/core/ai/atmenAiClient';
import { compactItemForSnapshot } from '../src/core/feed/snapshotPayload';
import {
  GIST_SCOUT_CONTEXT_FILENAME,
  parseScoutBriefingPayload,
  runGeminiLearningScout,
  ScoutBriefingPayload,
  ScoutContextSnapshot,
  ScoutContextSnapshotSchema
} from '../src/core/scout/geminiScoutService';

const PUBLIC_SCOUT_BRIEFING_PATH = path.resolve(__dirname, '../public/scout-briefing.json');
const PUBLIC_SNAPSHOT_PATH = path.resolve(__dirname, '../public/feed-snapshot.json');
const MAX_ROLLING_SCOUT_ITEMS = 12;

function readExistingSnapshotItems(): FeedItem[] {
  try {
    if (!fs.existsSync(PUBLIC_SNAPSHOT_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(PUBLIC_SNAPSHOT_PATH, 'utf-8')) as { items?: unknown[] };
    if (!Array.isArray(raw?.items)) return [];
    const out: FeedItem[] = [];
    for (const entry of raw.items) {
      const parsed = FeedItemSchema.safeParse(entry);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return [];
  }
}

function readExistingScoutBriefing(): ScoutBriefingPayload | null {
  try {
    if (!fs.existsSync(PUBLIC_SCOUT_BRIEFING_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(PUBLIC_SCOUT_BRIEFING_PATH, 'utf-8'));
    return parseScoutBriefingPayload(raw);
  } catch {
    return null;
  }
}

async function fetchOptionalGistScoutContext(): Promise<ScoutContextSnapshot | null> {
  const gistId = (process.env.SCOUT_GIST_ID || '').trim();
  if (!gistId) return null;

  const githubToken = (process.env.SCOUT_GITHUB_TOKEN || '').trim();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Atmen-Scheduled-Gemini-Scout'
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  try {
    const resp = await fetch(`https://api.github.com/gists/${gistId}`, {
      method: 'GET',
      headers
    });
    if (!resp.ok) return null;
    const gist = (await resp.json()) as {
      files?: Record<string, { content?: string }>;
    };
    const rawContent = gist.files?.[GIST_SCOUT_CONTEXT_FILENAME]?.content;
    if (!rawContent) return null;
    const parsedJson = JSON.parse(rawContent);
    const validated = ScoutContextSnapshotSchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

function applyGistContextToProfile(
  baseProfile: UserProfile,
  ctx: ScoutContextSnapshot | null
): {
  profile: UserProfile;
  interactions: Record<string, ReadingInteraction>;
  customDirective?: string;
} {
  if (!ctx) {
    return { profile: baseProfile, interactions: {} };
  }

  const boostedTopics: Record<string, number> = {
    ...(baseProfile.feedbackMemory?.boostedTopics || {})
  };
  ctx.topTopics.forEach((topic, idx) => {
    boostedTopics[topic] = Math.max(boostedTopics[topic] || 0, 0.5 - idx * 0.1);
  });

  const boostedKeywords: Record<string, number> = {};
  for (const kw of ctx.boostedKeywords) {
    boostedKeywords[kw] = 0.4;
  }
  const boostedAuthors: Record<string, number> = {};
  for (const author of ctx.boostedAuthors) {
    boostedAuthors[author] = 0.4;
  }

  const interactions: Record<string, ReadingInteraction> = {};
  ctx.recentBookmarks.forEach((bm, idx) => {
    const itemId = `gist-bm-${idx}`;
    interactions[itemId] = {
      itemId,
      saved: true,
      progressPercent: 100,
      furthestPositionPercent: 100,
      voteScore: 1,
      upvotedAt: ctx.generatedAt,
      itemSnapshot: {
        title: bm.title,
        primaryTopic: bm.topic
      },
      userNotes: bm.note
        ? [
            {
              id: `note-${idx}`,
              text: bm.note,
              tag: 'notiz' as const,
              createdAt: ctx.generatedAt
            }
          ]
        : []
    };
  });

  const profile: UserProfile = {
    ...baseProfile,
    mutedSources: Array.from(new Set([...(baseProfile.mutedSources || []), ...ctx.avoidDomains])),
    feedbackMemory: {
      ...baseProfile.feedbackMemory,
      boostedTopics,
      boostedKeywords,
      boostedAuthors
    }
  };

  return {
    profile,
    interactions,
    customDirective: ctx.customDirective
  };
}

async function main(): Promise<void> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const existingBriefing = readExistingScoutBriefing();

  if (!apiKey) {
    console.log('[Gemini Scout] Kein GEMINI_API_KEY gesetzt — behalte bestehendes scout-briefing.json bei.');
    if (!existingBriefing) {
      const emptyPayload: ScoutBriefingPayload = {
        version: 1,
        generatedAt: new Date().toISOString(),
        items: []
      };
      fs.mkdirSync(path.dirname(PUBLIC_SCOUT_BRIEFING_PATH), { recursive: true });
      fs.writeFileSync(PUBLIC_SCOUT_BRIEFING_PATH, `${JSON.stringify(emptyPayload, null, 2)}\n`, 'utf-8');
    }
    return;
  }

  const gistCtx = await fetchOptionalGistScoutContext();
  const { profile, interactions, customDirective } = applyGistContextToProfile(
    DEFAULT_USER_PROFILE,
    gistCtx
  );

  const snapshotItems = readExistingSnapshotItems();
  const previousScoutItems = existingBriefing?.items ?? [];

  console.log(
    `[Gemini Scout] Starte geplante Suche (${gistCtx ? 'mit persönlichem Gist-Kontext' : 'mit Standard-Lernprofil'})…`
  );

  const result = await runGeminiLearningScout({
    profile,
    interactions,
    existingItems: [...snapshotItems, ...previousScoutItems],
    customDirective,
    credentials: {
      provider: 'gemini',
      apiKey,
      model: DEFAULT_GEMINI_MODEL,
      persistApiKey: true
    },
    verifyHttp: true,
    strictContentGate: true
  });

  console.log(
    `[Gemini Scout] Geprüfte Kandidaten: ${result.candidatesEvaluated}, verifiziert: ${result.items.length}, verworfen: ${result.rejectedCount}.`
  );

  if (result.items.length === 0 && existingBriefing && existingBriefing.items.length > 0) {
    console.log('[Gemini Scout] Keine neuen verifizierten Treffer in diesem Lauf — behalte bisheriges Briefing.');
    return;
  }

  const byUrl = new Map<string, FeedItem>();
  for (const item of [...result.items, ...previousScoutItems]) {
    const key = (item.canonicalUrl || item.id).toLowerCase();
    if (!byUrl.has(key)) {
      byUrl.set(key, compactItemForSnapshot(item, { maxBodyChars: 4200 }));
    }
  }

  const mergedItems = Array.from(byUrl.values()).slice(0, MAX_ROLLING_SCOUT_ITEMS);
  const payload: ScoutBriefingPayload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    briefSummary: result.brief.summaryLine,
    ...(result.modelUsed ? { modelUsed: result.modelUsed } : {}),
    items: mergedItems
  };

  fs.mkdirSync(path.dirname(PUBLIC_SCOUT_BRIEFING_PATH), { recursive: true });
  fs.writeFileSync(PUBLIC_SCOUT_BRIEFING_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  console.log(`[Gemini Scout] public/scout-briefing.json aktualisiert (${mergedItems.length} Beiträge).`);
}

main().catch(err => {
  console.error('[Gemini Scout] Unerwarteter Fehler:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

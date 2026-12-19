import { TopicTag, TOPIC_SPACE_MAP } from '../domain/types';
import { appStorage, AtemStorage } from '../data/storage';
import { feedRepository } from '../data/feedRepository';

export type SubchannelFeedPriority = 'high' | 'normal' | 'channel_only';

export interface Subchannel {
  id: string;
  handle: string; // e.g. "c/quanten_sprung"
  title: string;
  description: string;
  icon: string; // Ionicons name
  flair: string;
  primaryTopic: TopicTag;
  accentColor: string;
  isCustom: boolean;
  createdAt: string;
  pinned: boolean;
  feedPriority?: SubchannelFeedPriority;
  rssFeeds?: string[];
  antithesisPrompt?: string;
  memberCount: number;
}

export const DEFAULT_SUBCHANNELS: Subchannel[] = [
  {
    id: 'space-science',
    handle: 'c/serendipity',
    title: 'Wissenschaft & Gesellschaft',
    description: 'Grundlagenforschung, Astrophysik, Biologie und gesellschaftliche Transformation.',
    icon: 'planet-outline',
    flair: 'Wissenschaft',
    primaryTopic: 'science_society',
    accentColor: '#5C7FA3',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Welche Replikationskrise oder methodische Grenze schränkt diese Studie ein?',
    memberCount: 1840
  },
  {
    id: 'space-ai',
    handle: 'c/acceleration',
    title: 'Frontier AI & Systeme',
    description: 'Maschinelles Lernen, Architektur großer Modelle, Open Source und digitale Souveränität.',
    icon: 'hardware-chip-outline',
    flair: 'Frontier AI',
    primaryTopic: 'ai_apple',
    accentColor: '#5282B8',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Wo liegt der unauflösbare semantische Bruch zwischen statistischer Imitation und Verstehen?',
    memberCount: 2890
  },
  {
    id: 'space-philosophy',
    handle: 'c/dialektik',
    title: 'Philosophie & Streitfragen',
    description: 'Kritische Erkenntnistheorie, antike Lebenskunst und ethische Grenzfragen der Spätmoderne.',
    icon: 'compass-outline',
    flair: 'Streitfrage',
    primaryTopic: 'philosophy_ethics',
    accentColor: '#7E72B5',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Welches stärkste ontologische Gegenargument erschüttert diese Prämisse?',
    memberCount: 1420
  },
  {
    id: 'space-art',
    handle: 'c/kunst_galerie',
    title: 'Kunst & Visuelle Kultur',
    description: 'Malerei, Fotografie, Architektur & visuelle Philosophie aus offenen Museumssammlungen.',
    icon: 'color-palette-outline',
    flair: 'Kunst & Kultur',
    primaryTopic: 'art_aesthetics',
    accentColor: '#B0855B',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Inwiefern transformiert diese ästhetische Form unsere Wahrnehmung der Wirklichkeit?',
    memberCount: 1680
  },
  {
    id: 'space-synth',
    handle: 'c/synth_alchemie',
    title: 'Klangforschung & Modular',
    description: 'Modulare Synthese, Psychoakustik, Ambient-Architektur und elektronische Komposition.',
    icon: 'musical-notes-outline',
    flair: 'Klangforschung',
    primaryTopic: 'sound_synthesis',
    accentColor: '#B58952',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Welche physikalische Unschärfe unterscheidet analoge Schwingung von diskreter Abtastung?',
    memberCount: 970
  },
  {
    id: 'space-books',
    handle: 'c/books',
    title: 'Bücher & Essays',
    description: 'Sorgfältige Essays über epochemachende Sachbücher, Literaturkritik und Primärtexte.',
    icon: 'book-outline',
    flair: 'Buch & Essay',
    primaryTopic: 'book_mastery',
    accentColor: '#7A6BA8',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: true,
    antithesisPrompt: 'Inwiefern ist die Grundhypothese des Werkes zeitgebunden oder falsifizierbar?',
    memberCount: 890
  },
  {
    id: 'space-contemplation',
    handle: 'c/kontemplation',
    title: 'Kontemplation & Weisheit',
    description: 'Buddhismus, Meditation, Spiritualität und zeitlose Weisheitstraditionen als lebendige Praxis-Impulse.',
    icon: 'leaf-outline',
    flair: 'Meditation & Dharma',
    primaryTopic: 'contemplation_mind',
    accentColor: '#4B8E9D',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Ist Rückzug in Stille Privileg oder notwendige Voraussetzung für Handlungsfähigkeit?',
    memberCount: 1120
  },
  {
    id: 'space-health',
    handle: 'c/health_longevity',
    title: 'Gesundheit & Longevity',
    description: 'Ernährung, Schlaf, Atmung, Bewegung und verständliche Erkenntnisse für ein gesundes, vitales Leben.',
    icon: 'fitness-outline',
    flair: 'Schlaf & Vitalität',
    primaryTopic: 'health_biohacking',
    accentColor: '#4C917D',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Wo endet sinnvolle physiologische Selbstoptimierung und beginnt neurotische Kontrolle?',
    memberCount: 1310
  },
  {
    id: 'space-memes',
    handle: 'c/memes',
    title: 'Comics & Satire',
    description: 'xkcd, SMBC, akademische Satire und feinsinnige Dekonstruktion digitaler Widersprüche.',
    icon: 'happy-outline',
    flair: 'Satire & Comics',
    primaryTopic: 'memes_satire',
    accentColor: '#B87B5C',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Welche reale Absurdität wird durch diese Pointe auf den Punkt gebracht?',
    memberCount: 2150
  },
  {
    id: 'space-youtube',
    handle: 'c/youtube',
    title: 'Video-Essays & Doku',
    description: 'Kuratierte Video-Essays aus Wissenschaft, Philosophie, Technik und Kultur.',
    icon: 'play-circle-outline',
    flair: 'Video-Essay',
    primaryTopic: 'youtube_gems',
    accentColor: '#A8646B',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Welche analytische Tiefe bleibt hinter der visuellen Inszenierung verborgen?',
    memberCount: 1540
  },
  {
    id: 'space-opportunities',
    handle: 'c/chancen',
    title: 'Chancen- & Hebel-Radar',
    description: 'Forschungsförderung, Open-Source-Ökosysteme, Fellowships und strategische Hebel.',
    icon: 'trending-up-outline',
    flair: 'Hebel & Grants',
    primaryTopic: 'opportunities_growth',
    accentColor: '#548C9C',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Welcher langfristige Hebel unterscheidet echte Substanz von kurzfristigem Hype?',
    memberCount: 780
  },
  {
    id: 'space-didactics',
    handle: 'c/didaktik_labor',
    title: 'Didaktik & Bildungsarchitektur',
    description: 'Lernpsychologie, sokratische Gesprächsführung und zeitgemäße Wissensvermittlung.',
    icon: 'school-outline',
    flair: 'Didaktik-Labor',
    primaryTopic: 'german_didactics',
    accentColor: '#4D947A',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    antithesisPrompt: 'Wie verhindert man, dass didaktische Reduktion in triviale Verflachung kippt?',
    memberCount: 650
  },
  {
    id: 'space-politics',
    handle: 'c/gesellschaft_politik',
    title: 'Gesellschaft & Politik',
    description: 'Strukturelle Politik-, Rechts- und Demokratieanalysen jenseits kurzlebiger Empörung.',
    icon: 'newspaper-outline',
    flair: 'Gesellschaft & Politik',
    primaryTopic: 'science_society',
    accentColor: '#64748B',
    isCustom: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    pinned: false,
    feedPriority: 'normal',
    antithesisPrompt: 'Welche langfristigen institutionellen Folgen verbergen sich hinter der Tagesmeldung?',
    memberCount: 1180
  }
];

export function normalizeSpaceHandle(raw: string): string {
  const trimmed = (raw || '').trim().toLowerCase();
  const withoutPrefix = trimmed.replace(/^c\//, '');
  const clean = withoutPrefix
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `c/${clean || 'channel'}`;
}

const LEGACY_SPACE_ALIASES: Record<string, string> = {
  'c/visivle_learning': 'c/visible_learning',
  'c/singularity': 'c/acceleration',
  'c/philosophie': 'c/dialektik',
  'c/klang': 'c/synth_alchemie',
  'c/buecher': 'c/books',
  'c/hebel': 'c/chancen',
  'c/wissenschaft': 'c/serendipity',
  'c/philosophy_ethics': 'c/dialektik',
  'c/german_didactics': 'c/didaktik_labor',
  'c/ai_apple': 'c/acceleration',
  'c/contemplation_mind': 'c/kontemplation',
  'c/science_society': 'c/serendipity',
  'c/sound_synthesis': 'c/synth_alchemie',
  'c/memes_satire': 'c/memes',
  'c/youtube_gems': 'c/youtube',
  'c/book_mastery': 'c/books',
  'c/health_biohacking': 'c/health_longevity',
  'c/opportunities_growth': 'c/chancen',
  'c/art_aesthetics': 'c/kunst_galerie'
};

/**
 * Canonical space handle for strict subchannel matching (normalizes legacy aliases + typos).
 */
export function canonicalSpaceHandle(raw: string): string {
  const normalized = normalizeSpaceHandle(raw);
  return LEGACY_SPACE_ALIASES[normalized] || normalized;
}

/**
 * 100% Subchannel Purity: resolves the effective channel handle of an item.
 * An explicit `item.space` always wins; otherwise the topic's default channel applies.
 */
export function resolveItemSpaceHandle(item: { space?: string; primaryTopic: TopicTag }): string | null {
  if (item.space && item.space.trim()) return canonicalSpaceHandle(item.space);
  const topicSpace = TOPIC_SPACE_MAP[item.primaryTopic]?.space;
  return topicSpace ? canonicalSpaceHandle(topicSpace) : null;
}

export class SpaceRepository {
  private static STORAGE_KEY = '@atem:custom_subchannels';
  private static PINNED_IDS_KEY = '@atem:pinned_space_ids';
  private static PRIORITIES_KEY = '@atem:space_feed_priorities';
  private static DELETED_IDS_KEY = '@atem:deleted_space_ids:v1';
  private listeners = new Set<(spaces: Subchannel[]) => void>();

  constructor(private storage: AtemStorage = appStorage) {}

  public subscribe(listener: (spaces: Subchannel[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async notify(): Promise<void> {
    const spaces = await this.getAllSpaces();
    for (const listener of this.listeners) {
      try {
        listener(spaces);
      } catch {
        // Safe isolation
      }
    }
  }

  public async getDeletedSpaceIds(): Promise<string[]> {
    try {
      const raw = await this.storage.getItem(SpaceRepository.DELETED_IDS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? Array.from(new Set(parsed.map(v => String(v).trim()).filter(Boolean)))
        : [];
    } catch {
      return [];
    }
  }

  public async recordDeletedSpaceIds(ids: string[]): Promise<string[]> {
    const incoming = ids.map(v => String(v).trim()).filter(Boolean);
    if (incoming.length === 0) return this.getDeletedSpaceIds();
    const existing = await this.getDeletedSpaceIds();
    const merged = Array.from(new Set([...existing, ...incoming]));
    await this.storage.setItem(SpaceRepository.DELETED_IDS_KEY, JSON.stringify(merged));
    return merged;
  }

  public async applyDeletedSpaceIds(ids: string[]): Promise<void> {
    const merged = await this.recordDeletedSpaceIds(ids);
    if (merged.length === 0) return;
    const deletedSet = new Set(merged);

    const [rawCustom, rawPinned] = await Promise.all([
      this.storage.getItem(SpaceRepository.STORAGE_KEY),
      this.storage.getItem(SpaceRepository.PINNED_IDS_KEY)
    ]);

    if (rawCustom) {
      try {
        const custom: Subchannel[] = JSON.parse(rawCustom);
        if (Array.isArray(custom)) {
          const filtered = custom.filter(s => !deletedSet.has(s.id) && !deletedSet.has(s.handle));
          if (filtered.length !== custom.length) {
            await this.storage.setItem(SpaceRepository.STORAGE_KEY, JSON.stringify(filtered));
          }
        }
      } catch {
        // Non-fatal
      }
    }

    if (rawPinned) {
      try {
        const pinned: string[] = JSON.parse(rawPinned);
        if (Array.isArray(pinned)) {
          const filteredPinned = pinned.filter(id => !deletedSet.has(id));
          if (filteredPinned.length !== pinned.length) {
            await this.storage.setItem(SpaceRepository.PINNED_IDS_KEY, JSON.stringify(filteredPinned));
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  public async getAllSpaces(): Promise<Subchannel[]> {
    try {
      const [rawCustom, rawPinned, rawPriorities, deletedIds] = await Promise.all([
        this.storage.getItem(SpaceRepository.STORAGE_KEY),
        this.storage.getItem(SpaceRepository.PINNED_IDS_KEY),
        this.storage.getItem(SpaceRepository.PRIORITIES_KEY),
        this.getDeletedSpaceIds()
      ]);
      const pinnedIds: string[] | null = rawPinned ? JSON.parse(rawPinned) : null;
      const priorities: Record<string, SubchannelFeedPriority> = rawPriorities ? JSON.parse(rawPriorities) : {};
      const custom: Subchannel[] = rawCustom ? JSON.parse(rawCustom) : [];
      const deletedSet = new Set(deletedIds);

      const map = new Map<string, Subchannel>();
      for (const d of DEFAULT_SUBCHANNELS) {
        const isPinned = pinnedIds ? pinnedIds.includes(d.id) : d.pinned;
        const feedPriority = priorities[d.id] || priorities[d.handle] || (isPinned ? 'high' : 'normal');
        map.set(d.id, {
          ...d,
          pinned: isPinned,
          feedPriority
        });
      }
      for (const c of custom) {
        if (c.isCustom && !deletedSet.has(c.id)) {
          const isPinned = pinnedIds ? pinnedIds.includes(c.id) : c.pinned;
          const feedPriority = priorities[c.id] || priorities[c.handle] || c.feedPriority || (isPinned ? 'high' : 'normal');
          map.set(c.id, {
            ...c,
            pinned: isPinned,
            feedPriority
          });
        }
      }
      return Array.from(map.values());
    } catch {
      return DEFAULT_SUBCHANNELS;
    }
  }

  public async setFeedPriority(idOrHandle: string, priority: SubchannelFeedPriority): Promise<Subchannel[]> {
    const all = await this.getAllSpaces();
    const rawPriorities = await this.storage.getItem(SpaceRepository.PRIORITIES_KEY);
    const priorities: Record<string, SubchannelFeedPriority> = rawPriorities ? JSON.parse(rawPriorities) : {};

    const target = all.find(s => s.id === idOrHandle || s.handle.toLowerCase() === idOrHandle.toLowerCase());
    if (target) {
      priorities[target.id] = priority;
      priorities[target.handle] = priority;
    } else {
      priorities[idOrHandle] = priority;
    }

    let pinnedIds = all.filter(s => s.pinned).map(s => s.id);
    if (target) {
      if (priority === 'high' && !pinnedIds.includes(target.id)) {
        pinnedIds.push(target.id);
      } else if (priority === 'channel_only') {
        pinnedIds = pinnedIds.filter(id => id !== target.id);
      }
    }

    await Promise.all([
      this.storage.setItem(SpaceRepository.PRIORITIES_KEY, JSON.stringify(priorities)),
      this.storage.setItem(SpaceRepository.PINNED_IDS_KEY, JSON.stringify(pinnedIds))
    ]);

    await this.notify();
    return await this.getAllSpaces();
  }

  public async createSubchannel(data: {
    title: string;
    handle?: string;
    description?: string;
    icon?: string;
    flair?: string;
    primaryTopic?: TopicTag;
    accentColor?: string;
    antithesisPrompt?: string;
    rssFeeds?: string[];
    feedPriority?: SubchannelFeedPriority;
  }): Promise<Subchannel> {
    const spaces = await this.getAllSpaces();

    // Sanitize handle to start with "c/" and use alphanumeric/underscores
    const cleanHandle = normalizeSpaceHandle(data.handle || data.title);
    const initialPriority: SubchannelFeedPriority = data.feedPriority || 'normal';

    const newChannel: Subchannel = {
      id: `custom-space-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      handle: cleanHandle,
      title: data.title.trim(),
      description: (data.description && data.description.trim()) || 'Persönlicher Subchannel.',
      icon: data.icon || 'layers-outline',
      flair: data.flair || data.title.trim(),
      primaryTopic: data.primaryTopic || 'science_society',
      accentColor: data.accentColor || '#5282B8',
      isCustom: true,
      createdAt: new Date().toISOString(),
      pinned: initialPriority !== 'channel_only',
      feedPriority: initialPriority,
      rssFeeds: data.rssFeeds || [],
      antithesisPrompt: data.antithesisPrompt ? data.antithesisPrompt.trim() : undefined,
      memberCount: 1
    };

    const customOnly = spaces.filter(s => s.isCustom);
    customOnly.push(newChannel);
    await this.storage.setItem(SpaceRepository.STORAGE_KEY, JSON.stringify(customOnly));

    const pinnedIds = [
      ...spaces.filter(s => s.pinned).map(s => s.id),
      ...(newChannel.pinned ? [newChannel.id] : [])
    ];
    await this.storage.setItem(SpaceRepository.PINNED_IDS_KEY, JSON.stringify(pinnedIds));

    // Save initial priority
    const rawPriorities = await this.storage.getItem(SpaceRepository.PRIORITIES_KEY);
    const priorities: Record<string, SubchannelFeedPriority> = rawPriorities ? JSON.parse(rawPriorities) : {};
    priorities[newChannel.id] = initialPriority;
    priorities[newChannel.handle] = initialPriority;
    await this.storage.setItem(SpaceRepository.PRIORITIES_KEY, JSON.stringify(priorities));

    // Verify written data can be read back safely
    const verified = await this.storage.getItem(SpaceRepository.STORAGE_KEY);
    if (!verified) {
      throw new Error(`Persistenzfehler: Channel ${cleanHandle} konnte nicht im lokalen Speicher verifiziert werden.`);
    }

    await this.notify();
    return newChannel;
  }

  public async deleteSubchannel(id: string): Promise<boolean> {
    try {
      const raw = await this.storage.getItem(SpaceRepository.STORAGE_KEY);
      if (!raw) return false;
      const custom: Subchannel[] = JSON.parse(raw);
      const removed = custom.some(s => s.id === id);
      if (!removed) return false;

      const filtered = custom.filter(s => s.id !== id);
      await this.storage.setItem(SpaceRepository.STORAGE_KEY, JSON.stringify(filtered));

      const rawPinned = await this.storage.getItem(SpaceRepository.PINNED_IDS_KEY);
      if (rawPinned) {
        try {
          const pinned: string[] = JSON.parse(rawPinned);
          if (Array.isArray(pinned) && pinned.includes(id)) {
            await this.storage.setItem(
              SpaceRepository.PINNED_IDS_KEY,
              JSON.stringify(pinned.filter(pid => pid !== id))
            );
          }
        } catch {
          // Non-fatal
        }
      }

      await this.recordDeletedSpaceIds([id]);
      await this.notify();
      return true;
    } catch {
      return false;
    }
  }

  public async togglePin(id: string): Promise<Subchannel[]> {
    const all = await this.getAllSpaces();
    const updated = all.map(s => s.id === id ? { ...s, pinned: !s.pinned } : s);
    const customOnly = updated.filter(s => s.isCustom);
    const pinnedIds = updated.filter(s => s.pinned).map(s => s.id);
    await Promise.all([
      this.storage.setItem(SpaceRepository.STORAGE_KEY, JSON.stringify(customOnly)),
      this.storage.setItem(SpaceRepository.PINNED_IDS_KEY, JSON.stringify(pinnedIds))
    ]);
    await this.notify();
    return updated;
  }

  public async updateSubchannel(
    oldHandle: string,
    data: {
      title?: string;
      handle?: string;
      description?: string;
      icon?: string;
      accentColor?: string;
    }
  ): Promise<Subchannel | null> {
    const spaces = await this.getAllSpaces();
    const cleanOldHandle = normalizeSpaceHandle(oldHandle);
    const target = spaces.find(s => s.handle.toLowerCase() === cleanOldHandle.toLowerCase() && s.isCustom);
    if (!target) return null;

    const newHandle = data.handle ? normalizeSpaceHandle(data.handle) : target.handle;
    const updatedChannel: Subchannel = {
      ...target,
      title: data.title !== undefined ? data.title.trim() : target.title,
      handle: newHandle,
      description: data.description !== undefined ? data.description.trim() : target.description,
      icon: data.icon || target.icon,
      accentColor: data.accentColor || target.accentColor
    };

    const customOnly = spaces.filter(s => s.isCustom && s.id !== target.id);
    customOnly.push(updatedChannel);
    await this.storage.setItem(SpaceRepository.STORAGE_KEY, JSON.stringify(customOnly));

    const pinnedIds = spaces.filter(s => s.pinned).map(s => s.id);
    await this.storage.setItem(SpaceRepository.PINNED_IDS_KEY, JSON.stringify(pinnedIds));

    // Migrate any items in feedRepository that have item.space === cleanOldHandle
    try {
      const allItems = feedRepository.getAllItems();
      const itemsToMigrate = allItems.filter(i => i.space?.toLowerCase() === cleanOldHandle.toLowerCase());
      if (itemsToMigrate.length > 0) {
        for (const item of itemsToMigrate) {
          item.space = newHandle;
        }
        feedRepository.addItems(itemsToMigrate);
      }
    } catch {
      // Safe isolation
    }

    await this.notify();
    return updatedChannel;
  }
}

export const defaultSpaceRepository = new SpaceRepository();

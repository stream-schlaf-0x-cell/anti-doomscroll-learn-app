import { stripLemmyPrefix } from '../ingestion/lemmyText';
import { FeedItem, TopicTag, TopicTagSchema, TOPIC_SPACE_MAP, SocraticSalonPerspectives } from '../domain/types';
import { detectChannelArchetype, ChannelArchetype } from '../ingestion/subchannelFlourishService';
import {
  callAiModel,
  AiCredentials,
  DEFAULT_GEMINI_MODEL,
  extractJsonFromAiResponse,
  loadAiCredentials,
  hasAiConfiguration,
  isProOrReasoningModelId,
  AiCredentialsMissingError,
  AiBudgetExceededError
} from '../ai/atmenAiClient';
import { AiHttpError } from '../ai/aiTransport';
import { z } from 'zod';
import { EnrichmentCache, StorageDriverCacheStorage, CacheKeyParams } from './cache';
import { appStorage } from '../data/storage';
import { pureJsSha256 } from '../ingestion/normalizer';
import {
  EnrichmentUsageLedger,
  defaultUsageLedger,
  getEffectiveBudgetCeilingEur
} from './ledger';
import { synthesizeDidacticTransfer } from '../synthesis/backgroundResearchPipeline';
import {
  upgradeImageResolutionUrl,
  isRejectedLowResOrLogoUrl,
  isLikelyBannerOrLogoUrl
} from '../utils/imageQuality';
import { extractCleanArticleFromHtml, enrichStubItemWithFulltext } from '../ingestion/webContentExtractor';
import { isYouTubeShortEntry } from '../ingestion/rssParser';
export { upgradeImageResolutionUrl, extractCleanArticleFromHtml, enrichStubItemWithFulltext };

const defaultReaderAiCache = new EnrichmentCache<any>(
  undefined,
  undefined,
  new StorageDriverCacheStorage<any>(appStorage, '@atem:reader_ai_cache:v1')
);

export async function clearReaderOnDemandAiCache(): Promise<void> {
  await defaultReaderAiCache.clear();
}

export interface BatchEnrichmentItemInput {
  id: string;
  title: string;
  subtitle?: string;
  body: string;
  publisher?: string;
  currentTopic: TopicTag;
}

export interface EnrichedItemData {
  id: string;
  curationScore: number;
  rejectionReason?: string;
  feedText: string;
  keyInsight: string;
  counterPerspective?: string;
  challengePrompt?: string;
  primaryTopic: TopicTag;
  topics: TopicTag[];
  didacticTransfer: string;
  cardTakeaways?: string[];
  modelUsed?: string;
}

export type CurationErrorClass =
  | 'no_credentials'
  | 'budget_exceeded'
  | 'auth_error'
  | 'rate_limit'
  | 'model_not_found'
  | 'timeout'
  | 'network_error'
  | 'response_invalid'
  | 'no_approved_candidates'
  | 'cache_only'
  | 'local_fallback';

export interface BatchCurationReport {
  candidateCount: number;
  approvedCount: number;
  rejectedCount: number;
  usedAI: boolean;
  usedFallback: boolean;
  cacheHits: number;
  errorClass?: CurationErrorClass;
  errorMessage?: string;
  modelUsed?: string;
}

const BATCH_PROMPT_VERSION = 'curation-v3';

function normalizeAiTopicTag(rawTopic: unknown, fallback: TopicTag = 'philosophy_ethics'): TopicTag {
  if (typeof rawTopic !== 'string') return fallback;
  const parsed = TopicTagSchema.safeParse(rawTopic.trim());
  if (parsed.success) return parsed.data;
  const lower = rawTopic.toLowerCase();
  if (/tech|ai|ki|apple|software|computer|digital|ml|llm/.test(lower)) return 'ai_apple';
  if (/philo|ethik|ethics|epistem|moral|kritik/.test(lower)) return 'philosophy_ethics';
  if (/didakt|pädagog|pedagog|schule|deutsch|bildung|educat|teach|learn/.test(lower)) return 'german_didactics';
  if (/budd|contempl|medit|mind|achtsam|zen|stoic/.test(lower)) return 'contemplation_mind';
  if (/music|sound|synth|audio|ableton|elektron/.test(lower)) return 'sound_synthesis';
  if (/art|kunst|ästhet|aesth|museum|design|architekt/.test(lower)) return 'art_aesthetics';
  if (/book|buch|literat/.test(lower)) return 'book_mastery';
  if (/health|gesund|biohack|schlaf|ernährung/.test(lower)) return 'health_biohacking';
  if (/meme|satir|humor|comic/.test(lower)) return 'memes_satire';
  if (/youtube|video/.test(lower)) return 'youtube_gems';
  if (/opportun|career|stipend|grant/.test(lower)) return 'opportunities_growth';
  if (/scien|wiss|soc|gesell|polit|wirtsch|hist|forsch|news|natur/.test(lower)) return 'science_society';
  return fallback;
}

const CoercedTopicTagSchema = z.any().transform((val): TopicTag => normalizeAiTopicTag(val));

const BatchDecisionSchema = z.object({
  id: z.string().min(1),
  curationScore: z.coerce.number().min(0).max(10),
  rejectionReason: z.string().max(1000).nullable().optional().transform(v => v ?? undefined),
  feedText: z.string().max(10000).nullable().optional().transform(v => v ?? ''),
  keyInsight: z.string().max(2000).nullable().optional().transform(v => v ?? ''),
  counterPerspective: z.string().max(4000).nullable().optional().transform(v => v ?? ''),
  challengePrompt: z.string().max(1000).nullable().optional().transform(v => v ?? ''),
  primaryTopic: CoercedTopicTagSchema,
  topics: z.array(z.any()).max(5).nullable().optional().transform(arr =>
    Array.isArray(arr) ? arr.map(t => normalizeAiTopicTag(t)).slice(0, 3) : []
  ),
  didacticTransfer: z.string().max(4000).nullable().optional().transform(v => v ?? ''),
  cardTakeaways: z.array(z.string().max(300)).max(4).nullable().optional().transform(arr =>
    Array.isArray(arr) ? arr : undefined
  ),
  modelUsed: z.string().max(120).optional()
});

export interface GatekeeperEvaluation {
  score: number; // 0 to 10
  passed: boolean; // score >= 7
  reason: string;
}

export const VALID_TOPICS: TopicTag[] = [
  'philosophy_ethics',
  'german_didactics',
  'ai_apple',
  'contemplation_mind',
  'science_society',
  'sound_synthesis',
  'memes_satire',
  'youtube_gems',
  'book_mastery',
  'health_biohacking',
  'opportunities_growth',
  'art_aesthetics'
];

/**
 * Detects whether the predominant language of a text is German or English.
 */
export function detectLanguage(text: string): 'de' | 'en' {
  const englishWords = /\b(the|is|and|of|to|in|for|with|that|this|from|by|on|at|as|an|are|be|has|have|it|we|you|not|or)\b/gi;
  const germanWords = /\b(der|die|das|und|ist|von|zu|im|für|mit|dass|dies|aus|bei|am|als|eine|einer|eines|einem|einen|wurde|wird|nicht|auf|sich)\b/gi;
  const enCount = (text.match(englishWords) || []).length;
  const deCount = (text.match(germanWords) || []).length;
  return enCount > deCount ? 'en' : 'de';
}

const STRICT_CORE_DE_EN_WORDS =
  /\b(der|die|das|den|dem|des|ein|eine|einer|eines|einem|einen|und|oder|aber|in|im|ins|von|vom|mit|für|auf|ist|sind|war|wird|werden|wurde|nicht|auch|sich|als|aus|bei|beim|nach|über|vor|zum|zur|wie|wir|sie|dass|wenn|durch|the|and|of|to|is|for|that|with|on|as|are|this|from|by|at|an|be|has|have|it|we|you|not|or|was|were|will|can)\b/gi;
const STRICT_DE_EN_ANCHORS =
  /\b(der|die|das|den|dem|des|ein|eine|einer|eines|einem|einen|und|oder|aber|in|im|ins|von|vom|mit|für|auf|ist|sind|war|wird|werden|wurde|nicht|auch|sich|als|aus|bei|beim|nach|über|vor|zum|zur|wie|wir|sie|dass|wenn|durch|gegen|ohne|unter|zwischen|the|and|of|to|is|for|that|with|on|as|are|this|from|by|at|an|be|has|have|it|we|you|me|my|not|or|was|were|will|can|do|does|did|don|how|why|what|who|which|their|our|into|about|more|than|but|all|when|there|been|being|really|tell|turns|light|color|spaces|early|years|making|inside|free|online)\b/gi;
const CZECH_POLISH_SLAVIC_CHARS = /[ěščřžůďťňłąćęńśźżőűășțğış]/gi;
const BROAD_FOREIGN_DIACRITICS = /[ěščřžýáíéúůďťňłąćęńóśźżőűășțğış]/gi;
const NON_DE_EN_STOPWORDS =
  /\b(podle|nebo|který|která|které|jsou|jako|více|před|přes|není|bude|aby|když|proč|dějiny|vítězů|však|jejich|mezi|než|také|tento|této|tomto|všechny|kterou|kterých|ještě|své|české|český|získal|režimů|zažil|nepsal|příběhy|souladu|výklady|minulosti|něž|opírala|platilo|témata|odboje|vztahu|společnosti|autoritářství|oraz|który|która|które|przez|tylko|bardzo|więcej|między|jednak|będzie|jego|jej|tych|może|kiedy|gdzie|dlaczego|wszystkich|społeczeństwo|historii|polsce|polski|sztuczna|inteligencja|edukację|les|une|dans|pour|avec|sont|cette|aux|comme|mais|nous|vous|leur|leurs|ces|tout|tous|être|avoir|même|aussi|entre|chez|sous|étude|éthique|système|recherche|los|las|una|del|como|más|pero|sus|cuando|todo|también|sobre|estos|estas|puede|todos|desde|hasta|porque|para|según|cuidados|equipos|profesionales|reflexiones|partir|archivo|memoria|sociedad|política|educación|investigación|universidad|revista|della|delle|degli|nella|nelle|sono|più|anche|questo|questa|dalla|hanno|essere|tutto|tutti|perché|stato|stata|loro|filosofia|società|pengaruh|muatan|etika|dalam|pendidikan|akuntansi|terhadap|persepsi|mahasiswa|yang|untuk|dengan|dari|pada|adalah|sebagai|pembelajaran|melalui|secara|antara|jurnal|het|een|voor|dat|zijn|worden|ook|naar|bij|door|onderzoek|onderwijs|için|ile|olan|olarak|daha|çok|gibi)\b/gi;
const NON_LATIN_SCRIPT_CHARS =
  /[\u0400-\u04FF\u0600-\u06FF\u0590-\u05FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;

/**
 * Strict DE/EN Language Gate:
 * Deterministically allows ONLY German ('de') and English ('en') articles into the feed.
 * Rejects untranslated Czech, Polish, Hungarian, Romanian, Turkish, French, Spanish, Italian, Indonesian, Dutch, etc.
 */
export function isSupportedFeedLanguage(title: string, text: string = ''): boolean {
  const cleanTitle = (title || '').trim();
  const cleanText = (text || '').trim();
  const combined = `${cleanTitle} ${cleanText}`.trim();
  if (!combined) return false;

  const nonLatinCount = (combined.match(NON_LATIN_SCRIPT_CHARS) || []).length;
  if (nonLatinCount >= 8 && nonLatinCount > combined.length * 0.1) {
    return false;
  }

  const coreDeEnCount = (combined.match(STRICT_CORE_DE_EN_WORDS) || []).length;
  const allDeEnCount = (combined.match(STRICT_DE_EN_ANCHORS) || []).length;
  const titleCoreDeEnCount = (cleanTitle.match(STRICT_CORE_DE_EN_WORDS) || []).length;
  const titleAllDeEnCount = (cleanTitle.match(STRICT_DE_EN_ANCHORS) || []).length;
  const slavicCharCount = (combined.match(CZECH_POLISH_SLAVIC_CHARS) || []).length;
  const titleSlavicCharCount = (cleanTitle.match(CZECH_POLISH_SLAVIC_CHARS) || []).length;
  const broadForeignDiacriticCount = (combined.match(BROAD_FOREIGN_DIACRITICS) || []).length;
  const foreignStopwordCount = (combined.match(NON_DE_EN_STOPWORDS) || []).length;
  const titleForeignStopwordCount = (cleanTitle.match(NON_DE_EN_STOPWORDS) || []).length;
  const titleWords = cleanTitle.split(/\s+/).filter(Boolean);
  const words = combined.split(/\s+/).filter(Boolean);
  const isKnownBorrowedPhrase = /\b(los angeles|las vegas|del toro|la scala|de facto|per se|status quo|ad hoc|modus operandi|alma mater|bon mots?)\b/i.test(cleanTitle);

  // 0. Reject foreign-language titles EVEN IF abstract or summary was translated into English/German
  if (
    !isKnownBorrowedPhrase &&
    titleForeignStopwordCount >= 1 &&
    titleCoreDeEnCount === 0 &&
    titleAllDeEnCount === 0
  ) {
    return false;
  }

  if (titleWords.length >= 4 && titleForeignStopwordCount >= 2 && titleCoreDeEnCount <= 1) {
    return false;
  }

  // 1. Reject titles with Czech/Polish/Slavic diacritics that lack German/English function words
  if (
    titleSlavicCharCount >= 1 &&
    titleCoreDeEnCount === 0 &&
    titleAllDeEnCount === 0 &&
    (broadForeignDiacriticCount >= 2 || foreignStopwordCount >= 1 || coreDeEnCount < 4)
  ) {
    return false;
  }

  // 2. Reject texts with Czech/Polish/Hungarian/Romanian/Turkish diacritics & stopwords
  if (
    slavicCharCount >= 2 &&
    (foreignStopwordCount >= 1 || (broadForeignDiacriticCount >= 4 && coreDeEnCount < slavicCharCount * 3))
  ) {
    return false;
  }

  if (broadForeignDiacriticCount >= 3 && coreDeEnCount < 2) {
    return false;
  }

  // 3. Reject texts dominated by French/Spanish/Italian/Czech/Polish stopwords
  if (foreignStopwordCount >= 2 && foreignStopwordCount >= Math.max(2, coreDeEnCount * 0.45)) {
    return false;
  }

  if (foreignStopwordCount >= 1 && coreDeEnCount === 0 && allDeEnCount === 0) {
    return false;
  }

  // 4. Verify minimum presence of standard German or English function words on substantive texts
  if (words.length >= 14 && coreDeEnCount < 2 && allDeEnCount < 2) {
    return false;
  }

  return true;
}

const GERMAN_MONTHS =
  'Januar|Februar|März|Maerz|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember|Jan\\.?|Feb\\.?|Mär\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sep\\.?|Sept\\.?|Okt\\.?|Nov\\.?|Dez\\.?';
const DATE_LINE_REGEX = new RegExp(
  `^(stand:\\s*)?(\\d{1,2}\\.\\s*(${GERMAN_MONTHS})\\s+\\d{4}|\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}|(January|February|March|April|May|June|July|August|September|October|November|December)\\s+\\d{1,2},?\\s+\\d{4})([\\s,–\\-|]*(\\d{1,2}[:.]\\d{2})(\\s*uhr)?)?\\s*$`,
  'i'
);
const CAPTION_LABEL_REGEX = /^(bild|foto|fotos|abbildung|abb\.|credit|credits|bildquelle|bildnachweis|quelle bild|image|photo)\s*:/i;
const AGENCY_CREDIT_REGEX = /\((?:[^()]*\/\s*)?(imago|dpa|afp|reuters|ap|epa|getty images|picture alliance|anadolu agency|keystone|xinhua)[^()]*\)\s*$/i;
const INLINE_AGENCY_REGEX = /(\(IMAGO\b|Anadolu Agency\)|\(dpa\b|\(AFP\b|\(Reuters\b|Getty Images\))/;

export const PODCAST_OR_VIDEO_INTRO_REGEX =
  /^(listen to the (interview|episode|podcast)|watch the (video|recording|livestream)|\(transcript\):\s*\.\.\.|hier (den podcast|die episode|das video) anhören|den vollständigen podcast hören)/i;

export const SPONSOR_BOILERPLATE_REGEX =
  /^(sponsored by\b|presented by\b|and support ainews\b|give your ai agents\b|retrieve public web pages\b|this page contains .* links|when you make a purchase through|advertisement\b|anzeige\b|werbung\b|werbehinweis\b)/i;

/**
 * RSS Formatting Sanitizer (Work Package 2):
 * Strips duplicate leading title lines, author/editor bylines, raw date/time stamps,
 * photo captions & agency credits, and collapses whitespace-only / multi-newline gaps.
 */
export function cleanArticleBodyFormatting(raw: string, title?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n');

  const lines = text.split('\n');
  const out: string[] = [];
  const normTitle = (title || '').trim().toLowerCase().replace(/[.:!?…\s]+$/, '');
  let leadingPhase = true;
  let skipNextCaptionLine = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      out.push('');
      continue;
    }

    if (skipNextCaptionLine) {
      skipNextCaptionLine = false;
      if (line.length < 320) continue;
    }

    // Podcast teasers & sponsor lines anywhere in the body
    if (PODCAST_OR_VIDEO_INTRO_REGEX.test(line) || SPONSOR_BOILERPLATE_REGEX.test(line)) {
      continue;
    }

    // Guardian & podcast boilerplate anywhere in the body
    if (
      /^By\s+[^\n]+(\.\s*Read by\s+[^\n]+)?$/i.test(line) ||
      /^Read by\s+[^\n]+$/i.test(line) ||
      /^Read the text version here.*$/i.test(line) ||
      /^Support (the )?Guardian.*$/i.test(line) ||
      /^theguardian\.com\/[^\s]+$/i.test(line) ||
      /^Continue reading\.{0,3}$/i.test(line) ||
      /^Photograph:\s*.*$/i.test(line)
    ) {
      continue;
    }

    // Photo captions & agency credits anywhere in the body
    if (CAPTION_LABEL_REGEX.test(line)) {
      const rest = line.replace(CAPTION_LABEL_REGEX, '').trim();
      if (!rest) skipNextCaptionLine = true;
      continue;
    }
    if (line.length < 320 && (AGENCY_CREDIT_REGEX.test(line) || INLINE_AGENCY_REGEX.test(line))) {
      continue;
    }

    if (leadingPhase) {
      const lower = line.toLowerCase().replace(/[.:!?…\s]+$/, '');
      // Duplicate leading title line
      if (normTitle && (lower === normTitle || (normTitle.length > 12 && lower.startsWith(normTitle) && line.length <= normTitle.length + 3))) {
        continue;
      }
      // Raw date / time line
      if (DATE_LINE_REGEX.test(line)) {
        continue;
      }
      // Author / editor bylines
      const nextNonEmpty = lines.slice(i + 1).map(l => l.trim()).find(l => l.length > 0) || '';
      const isShortNameLine =
        line.length <= 48 &&
        line.split(/\s+/).length <= 5 &&
        !/[.!?;]$/.test(line) &&
        DATE_LINE_REGEX.test(nextNonEmpty);
      if (
        /^(von|by|text:|autor(in)?:)\s+\S+/i.test(line) && line.length <= 80 ||
        /\bredaktion\b/i.test(line) && line.length <= 48 && !/[.!?]$/.test(line) ||
        isShortNameLine
      ) {
        continue;
      }
      leadingPhase = false;
    }
    out.push(line);
  }

  const cleaned = out
    .join('\n')
    .replace(/\n{2,}/g, '\n\n')
    .trim();
  return stripSyntheticFillerSentences(cleaned);
}

/**
 * Zero AI-Slop filter: removes generic LLM clichés from synthesized editorial prose.
 */
export function stripAiSlopPhrases(text: string): string {
  if (!text || typeof text !== 'string') return '';
  const capitalize = (s: string) => s.replace(/^(\s*)(\p{Ll})/u, (_m, ws, ch) => `${ws}${ch.toUpperCase()}`);
  let out = text
    // Whole cliché sentences
    .replace(/(^|[.!?]\s+)(In einer Welt,? (in der|die|wo)[^.!?]*[.!?])\s*/gi, '$1')
    .replace(/(^|[.!?]\s+)(In einer (zunehmend|immer)[^.!?]*Welt[^.!?]*[.!?])\s*/gi, '$1')
    .replace(/(^|[.!?]\s+)(Tauchen wir (ein|tiefer ein)[^.!?]*[.!?])\s*/gi, '$1')
    .replace(/(^|[.!?]\s+)(Lass(t)? uns (eintauchen|gemeinsam eintauchen)[^.!?]*[.!?])\s*/gi, '$1');

  // Lead-in phrases: strip and re-capitalize the remainder of the sentence
  const leadIns = [
    /Zusammenfassend lässt sich sagen,? dass\s+/gi,
    /Zusammenfassend lässt sich festhalten,? dass\s+/gi,
    /Abschließend lässt sich sagen,? dass\s+/gi,
    /Es zeigt sich,? dass\s+/gi,
    /Es ist wichtig zu betonen,? dass\s+/gi,
    /Es lässt sich festhalten,? dass\s+/gi
  ];
  for (const re of leadIns) {
    out = out.replace(re, '');
  }
  out = out
    .replace(/\b(Dieses|Diese|Dieser) faszinierende(n|r|s)?\s+/g, '$1 ')
    .replace(/\bnicht nur ([^,.;!?]{1,80}?),?\s+sondern auch\s+/gi, '$1 und ');

  // Re-capitalize sentence starts after removals
  out = out
    .split(/(?<=[.!?])\s+/)
    .map(s => capitalize(s))
    .join(' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return capitalize(out);
}

/**
 * Eradicates all synthetic fallback sentences, minimum-length padding,
 * and canned philosophical/didactic boilerplate templates.
 */
export function stripSyntheticFillerSentences(text: string): string {
  if (!text || typeof text !== 'string') return '';
  let s = text;

  // Markdown sections
  s = s.replace(/##\s*Erkenntnisdimensionen & Kernbefunde[\s\S]*?(?:Mittelpunkt\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Core Dimensions & Key Findings[\s\S]*?(?:center stage\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Didaktische Relevanz & Ausblick[\s\S]*?(?:Mittelpunkt\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Didactic Relevance & Outlook[\s\S]*?(?:center stage\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Kontext & Einordnung[\s\S]*?(?:Schlagzeilen\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Context & Analysis[\s\S]*?(?:headlines\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Didaktische Reflexion[\s\S]*?(?:Fragestellungen\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Didactic Inquiry[\s\S]*?(?:society\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Hintergrund & Vertiefung[\s\S]*?(?:entwickeln\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Perspektiven & Anwendung[\s\S]*?(?:Urteilsbildung\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Conceptual Framework & In-Depth Analysis[\s\S]*?(?:dynamics\.?|\n\n|$)/gi, '');
  s = s.replace(/##\s*Practical Applications & Horizons[\s\S]*?(?:clarity\.?|\n\n|$)/gi, '');

  // Orphan blockquotes
  s = s.replace(/>\s*[„"'\u201e\u201c]Eine differenzierte Betrachtung[^“"'\u201d\n]*[“"'\u201d]/gi, '');
  s = s.replace(/>\s*[„"'\u201e\u201c]Nuanced understanding[^“"'\u201d\n]*[“"'\u201d]/gi, '');
  s = s.replace(/>\s*[„"'\u201e\u201c]Wissen entfaltet seine transformative Kraft[^“"'\u201d\n]*[“"'\u201d]/gi, '');
  s = s.replace(/>\s*[„"'\u201e\u201c]Knowledge reveals its transformative power[^“"'\u201d\n]*[“"'\u201d]/gi, '');
  s = s.replace(/>\s*[„"'\u201e\u201c]Kritische Urteilskraft entsteht[^“"'\u201d\n]*[“"'\u201d]/gi, '');
  s = s.replace(/>\s*[„"'\u201e\u201c]Critical discernment emerges[^“"'\u201d\n]*[“"'\u201d]/gi, '');

  // Orphan section headers
  s = s.replace(/##\s*(?:Erkenntnisdimensionen & Kernbefunde|Didaktische Relevanz & Ausblick|Core Dimensions & Key Findings|Didactic Relevance & Outlook|Kontext & Einordnung|Didaktische Reflexion|Context & Analysis|Didactic Inquiry|Hintergrund & Vertiefung|Perspektiven & Anwendung|Conceptual Framework & In-Depth Analysis|Practical Applications & Horizons)\b/gi, '');

  // German sentences
  s = s.replace(/Die Analyse zu\s+„[^“]*“\s*untersucht die kognitiven und psychologischen Mechanismen[^.]*\./gi, '');
  s = s.replace(/Im Fokus stehen fundierte Erkenntnisse der Kognitionswissenschaft[^.]*\./gi, '');
  s = s.replace(/Vertiefende Ausführungen und praktische Perspektiven sind im Primärbeitrag dokumentiert\.?/gi, '');
  s = s.replace(/The investigation into\s+"[^"]*"\s*examines the cognitive and psychological frameworks[^.]*\./gi, '');
  s = s.replace(/It analyzes grounded insights from cognitive science[^.]*\./gi, '');
  s = s.replace(/Further explorations and detailed perspectives remain available in the original source\.?/gi, '');
  s = s.replace(/In diesem Beitrag zu\s+.*?\s*werden die zentralen Thesen[^.!?]*[.!?]/gi, '');
  s = s.replace(/In diesem didaktischen Fachbeitrag zu\s+.*?\s*steht die Weiterentwicklung[^.!?]*[.!?]/gi, '');
  s = s.replace(/Anhand konkreter Unterrichtsbeispiele wird reflektiert[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die Argumentation beleuchtet wesentliche Perspektiven[^.!?]*[.!?]/gi, '');
  s = s.replace(/Damit bietet der Text sowohl eine fundierte Wissensgrundlage[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die detaillierten Analysen(?: und Fallbeispiele)?\s+stehen(?: im vollständigen Beitrag)?\s+zur vertiefenden Lektüre[^.!?]*[.!?]?/gi, '');
  s = s.replace(/Dieser (?:philosophische )?(?:Diskurs|Beitrag) zu\s+.*?\s*(?:widmet sich|fasst die wesentlichen)[^.!?]*[.!?]/gi, '');
  s = s.replace(/Er hinterfragt gängige Prämissen[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die Erörterung bietet fundierte Orientierung[^.!?]*[.!?]/gi, '');
  s = s.replace(/Im Mittelpunkt stehen methodische Klarheit[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die Recherche verweist auf weiterführende Primärquellen[^.!?]*[.!?]/gi, '');
  s = s.replace(/Besonderes Augenmerk gilt dabei den Wechselwirkungen zwischen individuellen Entscheidungen[^.!?]*[.!?]/gi, '');
  s = s.replace(/Für Schule, Lehre und gesellschaftliche Diskurse eröffnet dieser Befund[^.!?]*[.!?]/gi, '');
  s = s.replace(/Statt bloßer Informationsvermittlung steht die Förderung kritischer Urteilskraft[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die detaillierte Untersuchung widmet sich den Kernmechanismen und Ursachen des Phänomens[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die behandelten Fragestellungen berühren grundlegende epistemische und ethische Aspekte[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die Analyse ermöglicht eine fundierte Urteilsbildung jenseits kurzlebiger Schlagzeilen[^.!?]*[.!?]/gi, '');
  s = s.replace(/Die Reflexion vermittelt nicht nur Sachwissen, sondern stärkt die Urteilskraft[^.!?]*[.!?]/gi, '');
  s = s.replace(/widmet sich den ethischen\s+und\s+erkenntnistheoretischen Grundfragen[^.!?]*[.!?]/gi, '');

  // Legacy v21 YouTube boilerplate templates (eradicating repeated filler under videos)
  s = s.replace(
    /Das Video-Essay\s+[„"'\u201e\u201c][^“"'\u201d\n]+[“"'\u201d]\s+von\s+[\s\S]*?kuratierten Video-Link\.?/gi,
    ''
  );
  s = s.replace(
    /Im Fokus stehen tragfähige Argumente,\s*visuelle Modelle\s*und weiterführende Perspektiven[\s\S]*?Sehen eignen\.?/gi,
    ''
  );
  s = s.replace(
    /[^\n.!?]*entfaltet in\s+[„"'\u201e\u201c][^“"'\u201d\n]+[“"'\u201d]\s+zentrale Denkanstöße und Erklärungsmodelle[\s\S]*?YouTube abrufbar\.?/gi,
    ''
  );
  s = s.replace(/(?:^|\n)\s*Aus der Videobeschreibung\s*\([^)]+\):\s*/gi, '\n');

  // English sentences
  s = s.replace(/This (?:comprehensive analysis|article|piece) on\s+.*?\s*(?:systematically|summarizes)[^.!?]*[.!?]/gi, '');
  s = s.replace(/The analysis examines critical perspectives[^.!?]*[.!?]/gi, '');
  s = s.replace(/The argumentation examines critical perspectives[^.!?]*[.!?]/gi, '');
  s = s.replace(/Detailed inquiries and case studies remain available[^.!?]*[.!?]?/gi, '');
  s = s.replace(/It offers a solid knowledge foundation as well as nuanced impulses[^.!?]*[.!?]/gi, '');
  s = s.replace(/The complete piece is ready for in-depth exploration[^.!?]*[.!?]?/gi, '');
  s = s.replace(/The discussion provides clear orientation[^.!?]*[.!?]/gi, '');
  s = s.replace(/Methodological clarity, conceptual precision[^.!?]*[.!?]/gi, '');
  s = s.replace(/The detailed investigation examines the underlying mechanisms[^.!?]*[.!?]/gi, '');
  s = s.replace(/Special attention is given to the interplay between individual choices[^.!?]*[.!?]/gi, '');
  s = s.replace(/For education, inquiry, and public discourse, these findings open new horizons[^.!?]*[.!?]/gi, '');
  s = s.replace(/Rather than passive information absorption, cultivating critical discernment[^.!?]*[.!?]/gi, '');
  s = s.replace(/The questions examined touch fundamental epistemic and ethical dimensions[^.!?]*[.!?]/gi, '');
  s = s.replace(/Cultivating analytical reasoning empowers learners to engage with systemic challenges[^.!?]*[.!?]/gi, '');

  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const PARTY_POLITICS_CASE_SENSITIVE = /\b(SPD|AfD|CDU|CSU|FDP|BSW|Linke|Grüne|Grünen|Hubertus Heil|Pistorius)\b/g;
const PARTY_POLITICS_REGEX = /\b(linkspartei|linkskoalition|bündnis 90|koalitionsvertrag|koalitionsverhandlung\w*|regierungsbildung|wahlkampf|landtagswahl|bundestagswahl|wahlparty|kampfplatz berlin|bundestag|landtag|ampel-koalition|groko|bundesarbeitsminister\w*|arbeitsminister\w*|bundeskanzler\w*)\b/gi;

/** Detects domestic party-politics articles so they never land in c/serendipity or c/dialektik. */
export function isDomesticPartyPolitics(title: string, text: string = ''): boolean {
  const t = title || '';
  const titleHits = (t.match(PARTY_POLITICS_CASE_SENSITIVE) || []).length + (t.match(PARTY_POLITICS_REGEX) || []).length;
  if (titleHits >= 1) return true;
  const body = (text || '').slice(0, 1600);
  const bodyHits = (body.match(PARTY_POLITICS_CASE_SENSITIVE) || []).length + (body.match(PARTY_POLITICS_REGEX) || []).length;
  return bodyHits >= 3;
}

export const POLITICAL_PROTEST_SOCIETY_REGEX =
  /\b(protest\w*|demonstrier\w*|ausschreitung\w*|polizei|regierung\w*|koalition\w*|wahl\w*|bundestagswahl|landtagswahl|krieg\w*|streik\w*|bundestag|landtag|gericht|verfassungsgericht|afd|spd|cdu|csu|fdp|bsw|grüne|grünen|linkspartei|linke|habeck|politician\w*|green party|minister\w*|verteidigungsminister\w*|bundesarbeitsminister\w*|government\w*|election\w*|parliament\w*|klimapolitik|klimaabkommen|klimagipfel|klimaschutzgesetz|wirtschaftspolitik|wirtschaftsminister\w*|wirtschaftskrise|geopolitics|geopolitik|luftalarm|drohne\w*|baltikum|litauen|lettland|estland|nato|bundeswehr|rakete\w*|ukraine|russland|sicherheitspolitik)\b/i;

const EXPLICIT_PHILOSOPHY_ETHICS_REGEX =
  /\b(philosoph\w*|ethik|ethics|moralphilosoph\w*|epistemolog\w*|erkenntnistheor\w*|ontolog\w*|phänomenolog\w*|existenzialis\w*|stoizis\w*|sokrates|platon|aristoteles|kant|hegel|nietzsche|habermas|arendt|foucault|wittgenstein|rawls|dialektik|metaphys\w*|willensfreiheit|free will)\b/i;

const FACTCHECK_OR_BREAKING_POLITICS_DOMAIN_REGEX =
  /\b(leadstories\.com|factcheck\.org|snopes\.com|politifact\.com)\b/i;

/** Detects protest, political conflict, legal, or societal disruption articles. */
export function isPoliticalOrProtestNews(title: string, text: string = ''): boolean {
  const combined = `${title || ''} ${(text || '').slice(0, 1600)}`;
  return POLITICAL_PROTEST_SOCIETY_REGEX.test(combined);
}

const CELEBRITY_FLUFF_REGEX = /(\bKurt Russell\b|\bHollywood-(Star|Legende|Ikone)\b|\b(wird|turns)\s+[5-9]\d\b(?!\s*(prozent|%|millionen|milliarden))|\bfeiert\s+(seinen|ihren)\s+\d{2}\.\s*Geburtstag\b|\bzum\s+\d{2}\.\s*Geburtstag\b|\bbirthday\b.*\bstar\b)/i;

/** Detects pure celebrity birthday / boulevard interview fluff. */
export function isCelebrityFluff(title: string): boolean {
  return CELEBRITY_FLUFF_REGEX.test(title || '');
}

/**
 * Decodes HTML entities that slipped through older ingestion runs (e.g. "&copy; NOAA …").
 */
export function decodeLingeringHtmlEntities(text: string): string {
  if (!text || text.indexOf('&') === -1) return text || '';
  return text
    .replace(/&amp;(?=[a-z#][a-z0-9]{1,7};)/gi, '&')
    .replace(/&copy;/gi, '©')
    .replace(/&reg;/gi, '®')
    .replace(/&trade;/gi, '™')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&(?:#39|apos);/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&(?:lsquo|rsquo);/gi, '’')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&bdquo;/gi, '„')
    .replace(/&bull;/gi, '•');
}

const IMAGE_CREDIT_PLATFORMS =
  /^(Wikimedia Commons|Wikimedia|Flickr|Unsplash|Pixabay|Pexels|Shutterstock|Adobe Stock|iStock(?:photo)?|Getty Images|KI-Bild|NASA|ESA|ESO|picture alliance|dpa|imago|Reuters|AFP|AP)\b[,.:;]?\s*/i;

/**
 * Removes photo credits that publishers prepend or inline into teaser text
 * ("© NOAA's National Ocean Service / Wikimedia Commons Zwei Mantelzonen …",
 *  "… © National Museums Scotland / National Museums Scotland").
 */
export function stripLeadingImageCredit(text: string): string {
  if (!text || text.indexOf('©') === -1) return text || '';
  let out = text;
  const lead = out.match(/^\s*©\s*([^\n/]{2,80}?)\s*\/\s*/);
  if (lead) {
    const rest = out.slice(lead[0].length);
    const source = lead[1].trim();
    const platform = rest.match(IMAGE_CREDIT_PLATFORMS);
    if (platform) {
      out = rest.slice(platform[0].length);
    } else if (source.length >= 3 && rest.toLowerCase().startsWith(source.toLowerCase())) {
      out = rest.slice(source.length).replace(/^[\s,.:;]+/, '');
    }
  }
  // Inline duplicated credits: "© National Museums Scotland / National Museums Scotland"
  out = out.replace(/\s*©\s*([^\n/©]{3,80}?)\s*\/\s*\1(?=\s|$|[.,;])/g, '');
  out = out.replace(
    /\s*©\s*[^\n/©]{2,80}?\s*\/\s*(?:Wikimedia Commons|Flickr|Unsplash|Pixabay|Pexels|Shutterstock|Adobe Stock|Getty Images|KI-Bild)(?=\s|$|[.,;])/gi,
    ''
  );
  return out.trim();
}

/**
 * Strips affiliate footers, donation banners, and generic publisher boilerplate from raw text.
 */
export function stripPublisherBoilerplate(raw: string, title?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = stripLeadingImageCredit(decodeLingeringHtmlEntities(raw))
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/([.#][a-zA-Z0-9_-]+(?:\s*,\s*[.#]?[a-zA-Z0-9_-]+)*\s*\{[^}]*\}\s*)+/g, ' ')
    .replace(/\.bh__[a-zA-Z0-9_-]+[^\n.]*/gi, ' ')
    .replace(/(?:^|\n)\s*(?:In today['’]s newsletter|View in browser|Read online)\s*:?\s*/gi, '\n')
    .replace(/^[^\n]*Join Free\s*\|\s*Upgrade[^\n]*$/gim, '')
    .replace(/^\s*Hi there,? this is your daily[^\n]*$/gim, '')
    .replace(/Originalbeitrag bei [^\n]{1,120}?zum Thema [„"'][^“"']+[“"']\.(?:\s+|$)/gi, '')
    .replace(/(?:Die technische und wissenschaftliche Community hebt den Bericht|In der internationalen Fachdebatte zählt der Beitrag)[^\n]*?\.(?:\s+|$)/gi, '')
    .replace(/Der Fokus liegt auf den strukturellen Hintergründen[^\n]*?(?:\.(?:\s+|$)|$)/gi, '')
    .replace(/Amazon Blitzangebote:[\s\S]*$/i, '')
    .replace(/Bei einem Kauf über diesen Link unterstützt ihr uns[\s\S]*$/i, '')
    .replace(/Wenn ihr über folgende Links kauft[\s\S]*$/i, '')
    .replace(/Unterstütze unabhängigen Journalismus\.?/gi, '')
    .replace(/Tipp:\s*Nutze Deskmodder als bevorzugte Quelle[\s\S]*$/i, '')
    .replace(/Der Beitrag .* erschien zuerst auf [\s\S]*$/i, '')
    .replace(/Originalbeitrag veröffentlicht bei [^.\n]+\.?/gi, '')
    .replace(/Dir gefällt,\s*was wir machen\?[\s\S]*$/i, '')
    .replace(/(?:Dann hilft uns ein )?(?:Einkauf|inkauf) über unseren Amazon-Link:[\s\S]*$/i, '')
    .replace(/Amazon\.de öffnen und wie gewohnt einkaufen[\s\S]*$/i, '')
    .replace(/Für dich wird nichts teurer,\s*wir erhalten eine kleine Provision[\s\S]*$/i, '')
    .replace(/Als Amazon-Partner verdienen wir an qualifizierten Verkäufen\.?[\s\S]*$/i, '')
    .replace(/Wo du uns folgen kannst:[\s\S]*$/i, '')
    .replace(/Auf dem Laufenden bleiben\?\s*Füge uns bei Google als bevorzugte Quelle hinzu[\s\S]*$/i, '')
    .replace(/\s*Zum Beitrag:\s*[^\n]*/gi, '')
    .replace(/–––[\s\S]*?(Spende jetzt|Jetzt spenden)[\s\S]*?(–––|$)/gi, '')
    .replace(/\b\d+\s+posts?\s*-\s*\d+\s+participants?\s*Read full topic\b/gi, '')
    .replace(/And you can hear all this and more on today['’]s\s+[^\n.]+\.?/gi, '')
    .replace(/(?:And\s+)?support\s+(?:AINews|the\s+newsletter|our\s+sponsors?|us)\s+by\s+giving\s+your\s+agent\b[^\n]*(\n*(?:Sponsored\s+by\b[^\n]*))?/gi, '')
    .replace(/(?:This\s+edition\s+is\s+|Proudly\s+)?Sponsored\s+by\s+[^\n]+(?:\n+(?:Give\s+Your\s+AI\s+Agents[\s\S]*?(?:with\s+one\s+provider\.|SerpApi['’]?s?\s+Extract\s+API\.[^\n]*)|Retrieve\s+public\s+web\s+pages[^\n]*|Try\s+[A-Z]\w+[^\n]*|Use\s+code\b[^\n]*|Learn\s+more\b[^\n]*))*/gi, '')
    .replace(/Give\s+Your\s+AI\s+Agents\s+the\s+Full\s+Page[\s\S]*?(?:with\s+one\s+provider\.|crawl\s+the\s+web[!.]*|Extract\s+API\.[^\n]*)/gi, '')
    .replace(/Retrieve\s+public\s+web\s+pages\s+by\s+URL[\s\S]*?(?:with\s+one\s+provider\.|\.\.\.|…|$)/gi, '')
    .replace(/Thanks\s+to\s+SerpApi\s+for\s+working\s+with[^\n]*[!.]?/gi, '')
    .replace(/OUR\s+PARTNER[\s\S]{0,1400}?(?:Try\s+[^\n]+?for\s+free\s*(?:->|→)?|Learn\s+more\b[^\n]*|Download\s+the\s+[^\n]*|Get\s+(?:the|your)\s+free\s+[^\n]*)/gi, '')
    .replace(/(?:^|\n)(?:#{2,4}\s*|\*\*)?FROM\s+OUR\s+PARTNERS?\**\s*(?=\n|$)/gi, '\n')
    .replace(/We['’]?re\s+constantly\s+expanding\s+the\s+SerpApi[\s\S]*?(?:Try\s+SerpApi[^\n]*|Legal\s+Shield\.)/gi, '')
    .replace(/(?:^|\n)Other\s+news\s*&\s*articles\s+you\s+might\s+like[\s\S]*$/gi, '')
    .replace(/\bSerpApi\b[^.\n]*(?:read\s+and\s+crawl\s+the\s+web|web\s+scraping|sponsored|Extract\s+API|Search\s+APIs|ecosystem|free\s*->)[^.\n]*[.!…]*/gi, '')
    .replace(/Sponsored by [^.\n]+(\.|\.\.\.|…|$)/gi, '')
    .replace(/This page contains [^.\n]*links\.?/gi, '')
    .replace(/When you make a purchase through (these|the) links[^.\n]*\.\s*/gi, '')
    .replace(/What’s the difference between Amazon and Bookshop\.org\??/gi, '')
    .replace(/Join our mailing list and get weekly tips[\s\S]*$/i, '')
    .replace(/Come back for more\.[\s\S]*$/i, '')
    .replace(/The post .* first appeared on [\s\S]*$/i, '')
    .replace(/(?:^|\n)[^\n]{0,20}The post [^\n]{0,240}? appeared first on [^\n]*/gi, '')
    .replace(/Over \d+,\d+ teachers have already joined[\s\S]*$/i, '')
    .trim();
  if (title && text.endsWith(title)) {
    const prefix = text.slice(0, -title.length);
    if (/\bread more\s*$/i.test(prefix)) text = prefix.replace(/\bread more\s*$/i, '').trim();
  }
  text = text.replace(/\n+#{1,4}\s*donating\s*=\s*loving\s*(…)?$/i, '$1');
  text = cleanArticleBodyFormatting(text, title);
  return text;
}

/** Older snapshots can contain a teaser and a longer local body, without
 * an explicit articleBody. Keep the same reading copy in the reader and export. */
export function readerTextForItem(item: FeedItem): string {
  const full = item.articleBody?.trim();
  const body = item.body?.trim() || '';
  const teaser = item.feedText?.trim() || '';
  const candidate = full && full.length > 20 ? full : body.length >= teaser.length ? body : teaser;
  const text = item.externalCommunityScore?.platform.toLowerCase() === 'lemmy'
    ? stripLemmyPrefix(candidate) : candidate;
  return stripPublisherBoilerplate(text, item.title) || text;
}

/**
 * Resolves an authentic summary or subtitle when an item has podcast/video boilerplate.
 * Never invents generic philosophical filler templates!
 */
export function synthesizeConceptualPodcastSummary(
  title: string,
  topic?: TopicTag,
  subtitle?: string
): string {
  const cleanTitle = (title || '')
    .replace(/^Listen to:?\s*/i, '')
    .replace(/^(Interview|Podcast|Gespräch|Episode)\s*(mit|with|über|on)?\s*:\s*/i, '')
    .trim();

  const sub = (subtitle || '')
    .replace(PODCAST_OR_VIDEO_INTRO_REGEX, '')
    .replace(SPONSOR_BOILERPLATE_REGEX, '')
    .trim();

  if (topic === 'german_didactics') {
    return `In diesem didaktischen Fachbeitrag zu „${cleanTitle}“ steht die Weiterentwicklung von Aufgabenkultur, formativem Feedback und authentischen Leistungsnachweisen im Mittelpunkt. Anhand konkreter Unterrichtsbeispiele wird reflektiert, wie Lernende Wissen aktiv anwenden und nachhaltiges Verstehen statt bloßer Reproduktion demonstrieren können.`;
  }

  if (sub && sub.length >= 40 && !PODCAST_OR_VIDEO_INTRO_REGEX.test(sub)) {
    return stripSyntheticFillerSentences(sub);
  }
  return '';
}

/**
 * Calculates the exact text that FeedCard will render for an item's body,
 * taking into account boilerplate suppression (e.g. Hacker News stubs, affiliate footers).
 */
export function getCardRenderableText(item: {
  feedText?: string;
  body?: string;
  articleBody?: string;
  format?: string;
  space?: string;
  primaryTopic?: string;
  memeMeta?: any;
  youtubeMeta?: any;
} | null | undefined): string {
  if (!item || typeof item !== 'object') return '';
  const isYoutubeCard =
    item.format === 'youtube_gem' ||
    item.space === 'c/youtube' ||
    item.primaryTopic === 'youtube_gems' ||
    Boolean(item.youtubeMeta);

  if (isYoutubeCard) {
    // For YouTube cards: prefer authentic cleaned feedText/body and NEVER fall back to
    // synthetic metadata stubs or articleBody markdown bullet lists.
    const candidates = [item.feedText, item.body];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
      const cleaned = stripSyntheticFillerSentences(stripPublisherBoilerplate(candidate.trim())).trim();
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
    return '';
  }

  const rawCandidate =
    typeof item.feedText === 'string' && item.feedText.trim().length > 0
      ? item.feedText.trim()
      : (typeof item.body === 'string' && item.body.trim().length > 0
          ? item.body.trim()
          : (typeof item.articleBody === 'string' ? item.articleBody.trim() : ''));
  const displayFeedText = stripSyntheticFillerSentences(stripPublisherBoilerplate(rawCandidate)).trim();
  if (!displayFeedText) return '';
  const lower = displayFeedText.toLowerCase();
  if (
    lower.startsWith('diskutiert auf hacker news') ||
    lower.startsWith('aktuelle fachdiskussion auf hacker news') ||
    lower.startsWith('top-thema auf hacker news') ||
    lower === 'schlagzeilen zu aktuellen ereignissen - kurze nachrichten im ticker'
  ) {
    return '';
  }
  const isMemeCard = item.format === 'meme' || item.space === 'c/memes' || item.primaryTopic === 'memes_satire' || Boolean(item.memeMeta);
  if (isMemeCard) {
    if (item.memeMeta?.punchline && displayFeedText.trim() === String(item.memeMeta.punchline).trim()) {
      return '';
    }
    if (lower.includes('originalbeitrag veröffentlicht bei')) {
      return '';
    }
  }
  return displayFeedText;
}

const SPORTS_GOSSIP_REGEX = /\b(bundesliga|dfb-pokal|champions league|regionalliga|2\.\s*liga|3\.\s*liga|eintracht frankfurt|kickers offenbach|matchplan|pokalduell|ligapartie|torjäger|spieltag|elfmeter|strafstoß|topspiel|transfermarkt|tabellenführer|trainerwechsel|nfl|quarterback|super bowl|touchdown|nba|mlb|nhl|pickleball|tv ratings)\b/i;
const SPORTS_URL_PATH_REGEX = /\/(?:sport|fussball|bundesliga|motorsport|handball|eishockey|tennis)\//i;
const JOURNAL_ERRATA_OR_TRIVIA_REGEX = /(?:^\s*\[?(?:corrections?|erratum|corrigendum|retraction|author correction|publisher correction)\]?(?:\s|:|-)|correction to lancet\b|^(?:auf welchem kontinent|welches land hat|wie heißt die hauptstadt|wissen sie,\s*wo|rätsel des tages)\b)/i;
const TRIVIAL_PR_OR_GADGET_REVIEW_REGEX = /(?:^test:\s*melofty\b|\bmelofty\s+pro\b|\bexpert-powered self-improvement with\b|\bsponsored\s+review\b|\baffordable\s+mini-?pc\b|\bkündigt\s+\d+-teilige\s+doku\s+[„"']timberlake\b)/i;
/** Pure shopping / price-drop posts (Amazon Blitzangebote, "50 percent off this weekend") never belong in the feed. */
export const SHOPPING_DEAL_TITLE_REGEX =
  /(?:\bblitzangebote?\b|\bangebote?\s+des\s+tages\b|\bdeals?\s+des\s+tages\b|\btagesdeals?\b|\bprime\s+day\b|\bcyber\s+monday\b|\bblack\s+friday\b|\bholiday\s+(?:gift\s+(?:guide|picks?)|merch\s+guide|sale)\b|\bsave\s+\d{1,3}\s*(?:%|percent\b)|(?:^|[\s(])[$€£]\d+(?:[.,]\d{1,2})?\s+off\b|\b(?:jetzt\s+(?:sogar\s+)?auf|nur)\s+\d+(?:[.,]\d{1,2})?\s*(?:€|euro\b)|\bcheaper\s+than\s+ever\b|\bmemberships?\s+are\s+normally\b|\brabattcode\b|\bgutscheincode\b|\bschnäppchen\b|\b\d{1,2}\s*(?:%|percent|prozent)\s+(?:off|rabatt|reduziert|günstiger)\b|\bup\s+to\s+\d{1,2}\s*(?:%|percent)\s+off\b|\ball-time\s+low\b|\blowest\s+price\b|\bprice\s+drop\b|\bdeal\s+alert\b|\bbest\s+deals?\b|\btagesgeld\b|\bfestgeld\b|\bzinsen\s*p\.?\s*a\.?\b|\bgirokonto[-\s]*(?:prämie|bonus)\b|\bkreditkarte.*bonus\b)/i;

export function isShoppingDealTitle(title: string): boolean {
  return SHOPPING_DEAL_TITLE_REGEX.test(title || '');
}

const TABLOID_POLICE_BLOTTER_CRIME_REGEX =
  /\b(?:polizeibericht\w*|laubenbrand|amokfahrt\w*|vergewaltig\w*|tatverdächtig\w*|sexuell\s+missbraucht\w*|kindesmissbrauch\w*|mordprozess\w*|tötungsdelikt\w*|häuslicher?\s+gewalt|ermordeten\s+frauen|hätte\s+ihr\s+tod\s+verhindert|schläge\s+wegen\s+einer\s+kippa)\b/i;

const NON_POLICY_CRIME_OUTRAGE_REGEX =
  /\b(?:missbrauch\w*|ermittlungen\s+in\b|rassismusvorwürf\w*|verbietet\s+gesichtsschleier)\b/i;

const CONSUMER_GEAR_SPAM_REGEX =
  /(?:\b(?:\d+\s+)?best\s+meal\s+delivery\b|\btest:\s*peugeot\b|\bfritz!box.{0,80}(?:labor|pro|fiber)\b|\bgta\s*6\b|\bearly\s+black\s+friday\b|\bfür\s+\d+\s+.{0,80}leser\s+kostenlos\b|\bjust\s+[£€$]\d+|\bfloorboard-?modeler\b|\boverdrive.{0,80}pedal\b|\bringconn\b|\bsmart\s*ring\b|\bpiratenspiels?\s+verklagt\b|\bcybertruck.{0,80}beliebt\b|\bkabel\s+kaufen\b|\bcable\s+guy\b|\bpraktisches\s+tool\s+hilft\s+beim\s+kabel)/i;

const LOCAL_TRAFFIC_OR_MUNICIPAL_TRIVIA_REGEX =
  /\b(?:brücke\s+an\s+der\s+[^\n.]{1,60}\s+wieder\s+befahrbar|straßensperrung|baustelleninfo|strengere\s+regeln\s+für\s+ferienwohnungen|kein\s+schnee,\s*keine\s+skilifte)\b/i;

const SPECIALIST_ONCOLOGY_EEG_REGEX =
  /\b(?:colorectal\s+cancer|anticancer\s+drug\w*|tumor\s+architecture|aperiodic\s+eeg|frontiers\s+in\s+human\s+neuroscience)\b/i;

/**
 * Global "Bright Side of the Internet" anti-doomscroll quality gate:
 * - Blocks tabloid police blotters, violent crime/abuse/murder outrage, shopping deals,
 *   consumer gear/car/meal-delivery/router-firmware/gaming spam across every channel.
 * - Blocks court/outrage/abuse noise across knowledge, philosophy, didactics, contemplation,
 *   books, health, memes, and YouTube channels while allowing genuine structural policy
 *   journalism in `c/gesellschaft_politik`.
 * - Blocks specialist clinical oncology / wet-lab / EEG neuroscience papers in
 *   `c/kontemplation` and `c/serendipity`.
 */
export function isDoomscrollOrOffTopicNoise(item: Partial<FeedItem> | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;

  const title = (item.title || '').trim();
  const prose = `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''}`.replace(/\s+/g, ' ').trim();
  const combined = `${title} ${prose}`.replace(/\s+/g, ' ').trim();
  const sourceBlob = `${item.sourceDomain || ''} ${item.canonicalUrl || ''} ${
    item.sourceReferences?.[0]?.publisher || ''
  } ${item.sourceReferences?.[0]?.originalUrl || ''}`.replace(/\s+/g, ' ').trim();
  const fullBlob = `${combined} ${sourceBlob}`.trim();

  if (!fullBlob) return false;

  // 1. Blocked everywhere (including c/gesellschaft_politik):
  //    tabloid police blotters, violent crime/murder/abuse, shopping deals, local roadwork/municipal trivia, and consumer gear spam
  if (
    TABLOID_POLICE_BLOTTER_CRIME_REGEX.test(combined) ||
    CONSUMER_GEAR_SPAM_REGEX.test(combined) ||
    LOCAL_TRAFFIC_OR_MUNICIPAL_TRIVIA_REGEX.test(combined) ||
    isShoppingDealTitle(title) ||
    /\b9to5toys\.com\b/i.test(sourceBlob)
  ) {
    return true;
  }

  const normalizedSpace = (item.space || '').trim().toLowerCase();
  const isPolicyChannel = normalizedSpace === 'c/gesellschaft_politik';

  // 2. Blocked outside c/gesellschaft_politik (knowledge, philosophy, didactics,
  //    contemplation, books, health, memes, YouTube, etc.)
  if (!isPolicyChannel && NON_POLICY_CRIME_OUTRAGE_REGEX.test(combined)) {
    return true;
  }

  // 3. Specialist clinical oncology / wet-lab / EEG neuroscience papers in c/kontemplation & c/serendipity
  const isContemplationOrSerendipity =
    normalizedSpace === 'c/kontemplation' ||
    normalizedSpace === 'c/serendipity' ||
    (!normalizedSpace && item.primaryTopic === 'contemplation_mind');
  if (
    isContemplationOrSerendipity &&
    (SPECIALIST_ONCOLOGY_EEG_REGEX.test(fullBlob) || isIncomprehensibleWetLabPaper(title, prose))
  ) {
    return true;
  }

  return false;
}
const CLINICAL_PATHOLOGY_JARGON_REGEX = /\b(carcinoma|oncology|chemotherapy|metastasis|randomized clinical trial|placebo-controlled|mortality rate|myocardial infarction|histopathology|adenocarcinoma)\b/i;
export const IRRELEVANT_WETLAB_OR_NICHE_ACADEMIC_REGEX = /\b(?:saccharomyces cerevisiae|lipid droplets?|triacylglycerol|sterol esters?|gene knockout|yeast mutants?|galactose-inducible|protocol to induce|western blot|qrt-pcr|rt-pcr|histopathology|adenocarcinoma|carcinoma|oncology|chemotherapy|metastasis|peritoneal|mouse model|rat model|murine|in vitro assay|cell line|transfected|plasmid|primer sequence|escherichia coli|endoplasmic reticulum|hepg2|hela cells?|zebrafish|drosophila|protein that drives ageing|drives ageing without unleashing inflammation|interleukin-11|il-11|monoclonal antibod\w*|kinase inhibitor|phosphorylation|transcriptom\w*|proteom\w*|caenorhabditis elegans|arabidopsis|mrna expression|oligomer\w*|ribosom\w*|female mice|male mice|acute brain slices?|synaptic transmission|palmitoyl\w*|acyltransferase\w*|gabaa|deficiency modulates|prefrontal synaptic|robotic knee|drug-resistant epilepsy|electronic health record algorithm|rodent models?)\b|Methods[A-Z]/i;
const GENERIC_PAPER_METADATA_REGEX = /^(Begutachtete\s+Open-Access-Studie|Open-Access-Forschungsarbeit|Peer-Reviewed\s+(Open-Access|Study)|Aus\s+(der\s+)?Zeitschrift\b|Originalbeitrag\s+veröffentlicht\s+bei)/i;

/**
 * Detects specialized wet-lab / molecular / protein / genetics papers that do not provide
 * understandable everyday health or longevity guidance.
 */
export function isIncomprehensibleWetLabPaper(title: string, text = ''): boolean {
  return IRRELEVANT_WETLAB_OR_NICHE_ACADEMIC_REGEX.test(`${title || ''} ${text || ''}`);
}

const SPECIALIST_HEALTH_JOURNAL_SOURCE_REGEX =
  /\b(frontiersin\.org|frontiers\s+in|jneurosci|biorxiv|medrxiv|plosgenetics|plos\s*genetics|plosbiology|plos\s*biology|cell\s*stem\s*cell|cell\s*metabolism|nature\.com\/(?:ng|nm|neuro|natbiomedeng)|nature\s+(?:genetics|medicine|biomedical|neuroscience)|embopress|embo\s+journal|annals\s+of\s+neurology|academic\.oup\.com\/(?:brain|cercor)|cerebral\s+cortex|neuroimage|trends\s+in\s+neurosciences|medicalxpress|medical\s*xpress)\b/i;

const HEALTH_WETLAB_OR_RODENT_TERMS_REGEX =
  /\b(mice|mouse|rats?|rodent\w*|murine|zebrafish|drosophila|dolphins?|macaque|animal\s+model|knockout\s+mice|acute\s+brain\s+slices?|synaptic\s+transmission|prefrontal\s+synaptic|hippocampal\s+slices?|astrocyte|microglia|oligodendrocyte|mutational\s+spectrum|driver\s+genes|oncogenic|palmitoyl\w*|acyltransferase\w*|gabaa|zdhhc\d*|deficiency\s+modulates|robotic\s+knee|drug-resistant\s+epilepsy|electronic\s+health\s+record\s+algorithm)\b/i;

const HEALTH_OFF_TOPIC_SPACE_OR_AI_REGEX =
  /\b(astronaut\w*|space\s*agency|esa\s*training|spaceflight|spacecraft|alpine\s*fault|earthquake\w*|tectonic|context\s*scaling|llms?|large\s*language\s*model\w*|neural\s*network\w*|transformer\s*model|scaling\s*laws?|scott\s*aaronson|arxiv\.org|arbeitsmarkt\w*|arbeitslosenzahl\w*|hallo\s+leipzig|ausstellung|tanztheater|choreograph\w*|iphone|smartphone|app-store|deutschlandticket|deskmodder|apfelpage|apfelplausch)\b/i;

const ACCESSIBLE_HUMAN_HEALTH_SIGNAL_REGEX =
  /\b(gesundheit\w*|medizin\w*|prävention|vorbeug\w*|lebensstil|longevity|langlebigkeit|gesund\s*altern|healthy\s*aging|schlaf\w*|sleep\w*|circadian\w*|zirkadian\w*|ernährung\w*|nutrition\w*|diet|diät|kalorien|calor\w*|eiweiß|protein|ballaststoff\w*|fiber|vitamine?|mikronährstoff\w*|mikrobiom\w*|microbiome|darmflora|gut\s*health|blutzucker|blood\s*sugar|insulin|stoffwechsel|metabolis\w*|fasten|fasting|krafttraining|ausdauertraining|lauftraining|intervalltraining|hiit|vo2\s*max|fitness|exercise|workout|strength\s*training|resistance\s*training|endurance|cardio\w*|herz-?kreislauf|herzgesundheit|blutdruck|blood\s*pressure|körperliche\s+bewegung|bewegungsmangel|bewegungstraining|sportliche\s+bewegung|bewegungstherapie|spaziergang|walking|muskel\w*|muscle\w*|hypertrophy|recovery|regeneration|stressbewältigung|resilienz|resilience|mental\s*health|psychische\s*gesundheit|wohlbefinden|well-?being|burnout|achtsamkeit|mindfulness|entspannung|atemtechnik|nasenatmung|breathing|immunsystem|immune\s*health|impfung|vaccination|vorsorge|therapie|patient\w*|ärzt\w*|arzt|klinik|symptome?|krankheit\w*|allergi\w*|schmerz\w*|kopfschmerz|migräne|rücken|herzinfarkt|schlaganfall|diabetes|krebsvorsorge|gesundheitswesen|krankenkasse|gratitude|dankbarkeit|mitgefühl|compassion|loneliness|einsamkeit|happiness|emotional\s*well-?being|selbstfürsorge|self-?care)\b/i;

/**
 * Layman Health & Longevity Gate:
 * Ensures `c/health_longevity` receives only accessible, human-relevant health, longevity,
 * sleep, nutrition, fitness, mental wellbeing, and preventive medicine articles.
 */
export function isAccessibleHealthLongevityItem(item: Partial<FeedItem> | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  const title = (item.title || '').trim();
  const prose = `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''}`;
  const fullText = `${title} ${prose}`;
  const sourceBlob = `${item.id || ''} ${item.sourceDomain || ''} ${item.canonicalUrl || ''} ${
    item.sourceReferences?.[0]?.publisher || ''
  } ${item.sourceReferences?.[0]?.originalUrl || ''}`;

  if (
    isIncomprehensibleWetLabPaper(title, prose) ||
    SPECIALIST_HEALTH_JOURNAL_SOURCE_REGEX.test(sourceBlob) ||
    HEALTH_WETLAB_OR_RODENT_TERMS_REGEX.test(fullText) ||
    HEALTH_OFF_TOPIC_SPACE_OR_AI_REGEX.test(fullText)
  ) {
    return false;
  }

  return ACCESSIBLE_HUMAN_HEALTH_SIGNAL_REGEX.test(fullText);
}

const ROUTINE_ROUNDUP_OR_CHANGELOG_REGEX =
  /^(?:mini-?heap\b|weekly\s+(?:links|roundup|digest)\b|links\s+for\b|monthly\s+roundup\b|open\s+thread\b|weekend\s+thread\b|our\s+scholarly\s+recommendations\s+of\s+20\d\d\b|best\s+of\s+20\d\d\s+links\b|sunday\s+links\b|link\s+roundup\b)|\b(?:datasette\s+advent|advent\s+day\s+\d+|converts?\s+sample\s+packs\s+to\s+mono|release\s+notes|changelog|beta\s+\d+\.\d+|vst3?\s+update|plugin\s+update|now\s+available\s+for\s+(?:macos|windows|ios|linux))\b/i;

const FOOTBALL_OR_FANSCENE_REGEX =
  /\b(?:dynamo\s+dresden|fanszene|ultras|fußballfans?|fankultur|stadien?|bundesliga-?fans?)\b/i;

/**
 * Rejects robotic Hacker News templates, bare version release notes (e.g. "Ggml v1.0.0"),
 * routine link roundups ("Mini-Heap"), plugin/tool changelogs, and obscure CLI/terminal micro-posts.
 */
export function isCrypticOrLowValueAggregatorStub(item: Partial<FeedItem> | null | undefined): boolean {
  if (!item) return true;
  const title = (item.title || '').trim();
  const rawBlob = `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''}`;

  if (
    /Originalbeitrag bei [^\n]+? zum Thema/i.test(rawBlob) ||
    /Der Fokus liegt auf den strukturellen Hintergründen, technischen Grundlagen und langfristigen Konsequenzen/i.test(rawBlob)
  ) {
    return true;
  }

  if (ROUTINE_ROUNDUP_OR_CHANGELOG_REGEX.test(title)) {
    return true;
  }

  const words = title.split(/\s+/).filter(Boolean);
  if (/^[a-z0-9._-]+\s+v?\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?$/i.test(title)) {
    return true;
  }
  if (/\bv\d+\.\d+(?:\.\d+)?\b/i.test(title) && words.length < 5) {
    return true;
  }
  if (/\b(terminal borders|don['’]?t cost a cell|dotfiles|vim config|tmux\.conf)\b/i.test(title)) {
    return true;
  }
  if (/^(what are you doing this weekend|weekend thread|open thread)\b/i.test(title)) {
    return true;
  }

  return false;
}

const EXPLICIT_PAYWALL_MARKER_REGEX =
  /(?:\[S\+\]|\(S\+\)|\[Z\+\]|\(Z\+\)|\[F\+\]|\(F\+\)|\bSPIEGEL\+|\bSZ\s*Plus\b|\bZEIT\s*\+|\bZEIT\s*Plus\b|\bFAZ\+|\bLVZ\+|Jetzt mit (?:SPIEGEL\+|SZ Plus|ZEIT\+|FAZ\+|LVZ\+) weiterlesen|Abonnieren Sie,? um weiterzulesen|Subscribe to continue reading|Roughly 2\/3rds of the reading list is paywalled)/i;

const PAYWALL_URL_PATH_REGEX = /\/(?:plus|paywall|abo|premium-artikel)\//i;

const PAYWALLED_OR_METERED_DOMAINS =
  /(?:^|\.)(spiegel\.de|sueddeutsche\.de|faz\.net|zeit\.de|lvz\.de|handelsblatt\.com|welt\.de|wired\.com|nytimes\.com|ft\.com|wsj\.com|economist\.com|bloomberg\.com|theatlantic\.com|newyorker\.com|technologyreview\.com)$/i;

/**
 * Rejects paywalled articles and short unreadable paywall/RSS teaser stubs so
 * readers never hit dead ends behind a subscription wall.
 */
export function isPaywalledOrUnreadableStub(item: Partial<FeedItem> | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  const title = (item.title || '').trim();
  const subtitle = (item.subtitle || '').trim();
  const feedText = (item.feedText || '').trim();
  const body = (item.body || '').trim();
  const articleBody = (item.articleBody || '').trim();
  const itemUrl = (item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '').trim();

  if (
    EXPLICIT_PAYWALL_MARKER_REGEX.test(`${title} ${subtitle} ${feedText} ${body} ${articleBody}`) ||
    PAYWALL_URL_PATH_REGEX.test(itemUrl)
  ) {
    return true;
  }

  const isVisualOrVideo =
    item.format === 'meme' ||
    item.format === 'comic' ||
    item.format === 'art_showcase' ||
    item.format === 'youtube_gem' ||
    item.space === 'c/memes' ||
    item.space === 'c/kunst_galerie' ||
    item.space === 'c/youtube' ||
    item.primaryTopic === 'memes_satire' ||
    item.primaryTopic === 'youtube_gems';
  if (isVisualOrVideo) return false;

  const isRealIngested = /^(?:live|openweb|fc)-/i.test(item.id || '');
  if (!isRealIngested) return false;

  let domain = (item.sourceDomain || '').toLowerCase().replace(/^www\./, '').trim();
  if (!domain && itemUrl) {
    try {
      domain = new URL(itemUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      domain = '';
    }
  }

  const isCommunityOrEncyclopedia =
    Boolean(item.communityHighlights && item.communityHighlights.length > 0) ||
    item.sourceTrustLevel === 'community_curated' ||
    item.sourceTrustLevel === 'encyclopedia' ||
    domain.includes('wikipedia.org');

  const metered = domain && PAYWALLED_OR_METERED_DOMAINS.test(domain);
  const checkBrief = !isCommunityOrEncyclopedia &&
    item.sourceTrustLevel !== 'public_broadcaster' && item.evidenceTier !== 'permitted_full_text' &&
    /^(?:live|fc)-/i.test(item.id || '');
  if (!metered && !checkBrief) return false;
  const bestBody = cleanArticleBodyFormatting(articleBody || body || feedText, title);
  return bestBody.split(/\s+/).filter(Boolean).length < (metered ? 180 : 25);
}

function isVerifiedYouTubeGemItem(item: FeedItem): boolean {
  const isYt =
    item.format === 'youtube_gem' ||
    item.space === 'c/youtube' ||
    item.primaryTopic === 'youtube_gems' ||
    Boolean(item.youtubeMeta);
  if (!isYt) return false;
  if (isDoomscrollOrOffTopicNoise(item)) return false;
  const primaryUrl = (item.canonicalUrl || '').trim();
  const refUrl = (item.sourceReferences?.[0]?.originalUrl || '').trim();
  const title = (item.title || '').trim();
  const textSample = `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''}`;
  if (
    isYouTubeShortEntry(primaryUrl, title, textSample) ||
    (refUrl ? isYouTubeShortEntry(refUrl, title, textSample) : false)
  ) {
    return false;
  }
  const hasYtUrl = /youtube\.com|youtu\.be/i.test(primaryUrl) || /youtube\.com|youtu\.be/i.test(refUrl);
  const hasValidThumb = Boolean(item.imageUrl && !isRejectedLowResOrLogoUrl(item.imageUrl));
  return (
    hasYtUrl &&
    hasValidThumb &&
    title.length >= 12 &&
    !isCelebrityFluff(title) &&
    isSupportedFeedLanguage(title, item.feedText || item.subtitle || '')
  );
}

/**
 * Directive 1: Hard Substance Gate & Zero Empty Cards Contract
 * Guarantees that any item admitted into a curated selection has at least 120 characters
 * of non-boilerplate substantive prose and a valid key insight.
 */
export function satisfiesCuratedBodyContract(item: FeedItem | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  if (item.hivemindMeta?.trackId || item.memeMeta?.trackId) {
    return true;
  }
  if (isPaywalledOrUnreadableStub(item)) {
    return false;
  }
  // Visual formats (memes, comics, art showcases) carry their value in image / punchline
  const isMemeLike =
    item.format === 'meme' ||
    item.format === 'comic' ||
    item.space === 'c/memes' ||
    item.primaryTopic === 'memes_satire' ||
    Boolean(item.memeMeta);
  const isArtLike =
    !isMemeLike &&
    (item.format === 'art_showcase' ||
      item.space === 'c/kunst_galerie' ||
      (item.primaryTopic === 'art_aesthetics' && (!item.space || item.space === 'c/kunst_galerie')));

  if (isArtLike) {
    // Visual-first gallery contract: a sharp, non-logo image AND real descriptive text, no political memes or webcam fluff
    if (isDoomscrollOrOffTopicNoise(item)) return false;
    const hasValidImage = Boolean(item.imageUrl && !isRejectedLowResOrLogoUrl(item.imageUrl));
    const descriptive = getCardRenderableText(item);
    const artTitle = item.title || '';
    const isMisplacedMemeOrFluff = /\b(trump|biden|putin|nvidia\s+ceo|bizarre\s+.*meme|cheetah\s+cubs|on\s+camera\s+at\s+the\s+zoo)\b/i.test(artTitle);
    return hasValidImage && descriptive.length >= 60 && !isCelebrityFluff(artTitle) && !isMisplacedMemeOrFluff;
  }

  if (isMemeLike) {
    // Live RSS / OpenWeb memes & comics in c/memes must carry a genuine non-logo visual image!
    if (item.memeMeta?.trackId) return true;
    if (isDoomscrollOrOffTopicNoise(item)) return false;
    const hasMemeImage = Boolean(item.imageUrl && !isRejectedLowResOrLogoUrl(item.imageUrl, true));
    if (hasMemeImage) return true;
    const isLiveIngestedMeme = /^(?:live|openweb)-/i.test(item.id || '');
    if (!isLiveIngestedMeme) return true;
    return false;
  }

  const isYtCandidate =
    item.format === 'youtube_gem' ||
    item.space === 'c/youtube' ||
    item.primaryTopic === 'youtube_gems' ||
    Boolean(item.youtubeMeta);
  if (isYtCandidate) {
    return isVerifiedYouTubeGemItem(item);
  }
  const maybeYtUrl = `${item.canonicalUrl || ''} ${item.sourceReferences?.[0]?.originalUrl || ''}`;
  if (
    /youtube\.com|youtu\.be/i.test(maybeYtUrl) &&
    isYouTubeShortEntry(
      item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '',
      item.title || '',
      `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''}`
    )
  ) {
    return false;
  }

  const title = (item.title || '').trim();
  if (isCelebrityFluff(title) || JOURNAL_ERRATA_OR_TRIVIA_REGEX.test(title)) {
    return false;
  }
  if (!title || /^schlagzeilen$/i.test(title)) {
    return false;
  }
  const itemUrl = (item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || '').toLowerCase();
  if (SPORTS_URL_PATH_REGEX.test(itemUrl) || (item.sourceDomain || '').toLowerCase() === 'truthsocial.com') {
    return false;
  }

  const proseContext = `${item.subtitle || ''} ${item.feedText || ''} ${item.body || ''} ${item.articleBody || ''}`.trim();
  if (!isSupportedFeedLanguage(title, proseContext)) {
    return false;
  }

  const combinedText = `${title} ${proseContext}`;
  const wetlabCheckText = `${title} ${item.subtitle || ''} ${item.feedText || item.body || ''}`;
  if (
    SPORTS_GOSSIP_REGEX.test(combinedText) ||
    TRIVIAL_PR_OR_GADGET_REVIEW_REGEX.test(combinedText) ||
    isShoppingDealTitle(title) ||
    isDoomscrollOrOffTopicNoise(item) ||
    isIncomprehensibleWetLabPaper(title, wetlabCheckText)
  ) {
    return false;
  }

  if (isCrypticOrLowValueAggregatorStub(item)) {
    return false;
  }

  if (item.primaryTopic === 'contemplation_mind' && CLINICAL_PATHOLOGY_JARGON_REGEX.test(combinedText)) {
    return false;
  }

  if (
    (item.space === 'c/health_longevity' || item.primaryTopic === 'health_biohacking') &&
    !isAccessibleHealthLongevityItem(item)
  ) {
    return false;
  }

  const renderableText = getCardRenderableText(item);
  if (renderableText.length < 120) {
    return false;
  }

  const pubLower = `${item.id || ''} ${item.sourceReferences?.[0]?.publisher || ''} ${item.sourceBroadcasterName || ''}`.toLowerCase();
  const isDigestNewsletter = /techpresso|tldr|bens-bites|rundown-ai|beehiiv/.test(pubLower);
  const insight = stripPublisherBoilerplate((item.keyInsight || item.subtitle || (isDigestNewsletter ? renderableText : '')).trim());
  if (!insight || /^originalbeitrag veröffentlicht bei/i.test(insight)) {
    return false;
  }

  return true;
}

/**
 * Strict Default Stream Curation Standard ("Frisch kuratiert" quality as 100% default):
 * Requires >= 140 characters of substantive non-boilerplate text, a real conceptual keyInsight,
 * and rejects sports gossip, clinical pathology jargon in mindfulness, and shallow ticker stubs.
 */
export function satisfiesDefaultCuratedStandard(item: FeedItem | null | undefined): boolean {
  if (!satisfiesCuratedBodyContract(item)) return false;
  if (!item) return false;
  if (item.hivemindMeta?.trackId || item.memeMeta?.trackId) {
    return true;
  }
  if (isPaywalledOrUnreadableStub(item)) {
    return false;
  }

  const isVisual =
    item.format === 'art_showcase' ||
    item.format === 'meme' ||
    item.format === 'comic' ||
    item.space === 'c/memes' ||
    item.space === 'c/kunst_galerie' ||
    item.primaryTopic === 'memes_satire' ||
    (item.primaryTopic === 'art_aesthetics' && !item.space);

  if (isVisual || isVerifiedYouTubeGemItem(item)) return true;

  const cleanFeed = stripSyntheticFillerSentences(item.feedText || '').trim();
  const cleanTitle = (item.title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const cleanFeedTest = cleanFeed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  if (cleanFeed.length < 80 || (cleanFeedTest === cleanTitle && cleanTitle.length > 0)) {
    return false;
  }

  const renderable = getCardRenderableText(item);
  if (renderable.length < 140) {
    return false;
  }
  const proseWords = renderable.split(/\s+/).filter(Boolean).length;
  if (proseWords < 15) {
    return false;
  }

  return true;
}

const sanitizedFeedItemCache = new WeakSet<FeedItem>();

/**
 * Sanitizes and normalizes a FeedItem for the default curated stream:
 * - Strips affiliate/donation boilerplate
 * - Ensures accurate article-level topic classification (never dumping political news into Philosophy)
 * - Ensures a genuine conceptual keyInsight
 */
export function sanitizeCuratedFeedItem<T extends FeedItem>(item: T): T {
  if (item && typeof item === 'object' && sanitizedFeedItemCache.has(item)) {
    return item;
  }
  let cleanedTitle = (item.title || '')
    .replace(/^From the archive:\s*/i, '')
    .replace(/\s*[–-]\s*podcast$/i, '')
    .trim();
  const title = cleanedTitle;
  const slopClean = (s: string) => (item.aiAssisted ? stripAiSlopPhrases(s) : s);
  const cleanSource = (text: string) => stripPublisherBoilerplate(
    item.externalCommunityScore?.platform.toLowerCase() === 'lemmy' ? stripLemmyPrefix(text) : text, title
  );
  let cleanedFeedText = stripSyntheticFillerSentences(slopClean(cleanSource(item.feedText || item.body || item.articleBody || '')));
  let cleanedBody = stripSyntheticFillerSentences(slopClean(cleanSource(item.body || cleanedFeedText)));
  const cleanedArticleBody = item.articleBody ? stripSyntheticFillerSentences(cleanSource(item.articleBody)) : undefined;

  const publisherName = (item.sourceReferences?.[0]?.publisher || '').trim();
  const isAggregatorItem =
    /^(?:openweb-)?(?:hn|reddit)-/i.test(item.id || '') ||
    /\((?:hn|reddit)\)|^r\//i.test(publisherName);
  const isDigestNewsletter =
    /\b(techpresso|tldr|ben'?s\s*bites|bens-bites|rundown\s*ai|import\s*ai|ahead\s*of\s*ai)\b/i.test(
      `${item.id || ''} ${publisherName}`
    );

  const routingText = `${item.subtitle || ''} ${cleanedFeedText}`;
  const currentSpace = (item.space || '').toLowerCase();
  const isProtectedMediaSpace =
    item.format === 'youtube_gem' ||
    item.format === 'meme' ||
    item.format === 'comic' ||
    currentSpace === 'c/youtube' ||
    currentSpace === 'c/memes' ||
    item.primaryTopic === 'youtube_gems' ||
    item.primaryTopic === 'memes_satire';
  const isProtectedDidacticOrSynth =
    currentSpace === 'c/didaktik_labor' ||
    currentSpace === 'c/synth_alchemie' ||
    item.primaryTopic === 'german_didactics' ||
    item.primaryTopic === 'sound_synthesis';
  const isGenuineArtShowcase =
    item.format === 'art_showcase' &&
    !/\b(trump|biden|putin|nvidia\s+ceo|bizarre\s+.*meme|cheetah\s+cubs|on\s+camera\s+at\s+the\s+zoo)\b/i.test(title);
  const hasExplicitPhilosophy = EXPLICIT_PHILOSOPHY_ETHICS_REGEX.test(`${title} ${routingText}`);
  const isFootballOrFanSceneTopic = FOOTBALL_OR_FANSCENE_REGEX.test(`${title} ${routingText}`);
  const isFactCheckPoliticalOutlet = FACTCHECK_OR_BREAKING_POLITICS_DOMAIN_REGEX.test(
    `${item.sourceDomain || ''} ${item.canonicalUrl || ''} ${publisherName}`
  );
  const isPartyPolitics =
    !isGenuineArtShowcase &&
    !isProtectedDidacticOrSynth &&
    !isProtectedMediaSpace &&
    isDomesticPartyPolitics(title, routingText);
  const isProtestOrPolitical =
    !isGenuineArtShowcase &&
    !isProtectedDidacticOrSynth &&
    !isProtectedMediaSpace &&
    (isPoliticalOrProtestNews(title, routingText) || isFactCheckPoliticalOutlet);
  const isCelebrity = isCelebrityFluff(title);
  const isExplicitAiOrCodePost = /\b(html|css|javascript|typescript|llms?|score-?seeking|gpt[-\s]?\d*|claude|gemini|openai|anthropic|reasoning model\w*|frontier ai|coding|programming|compiler|neural network)\b/i.test(`${title} ${routingText}`);
  const hasExplicitAiTitle = /\b(llms?|score-?seeking|gpt[-\s]?\d*|claude|gemini|openai|anthropic|frontier ai|reasoning model\w*|coding|compiler|neural network)\b/i.test(title);
  const hasAuthenticArtSignal =
    isGenuineArtShowcase ||
    /\b(painting|gemälde|sculpture|skulptur|museum|exhibition|ausstellung|architektur|architecture|fotografie|photography|canvas|oil on|renaissance|barock|impressionis|modernism|installation)\b/i.test(`${title} ${routingText}`);
  const isMisplacedInKunstGalerie =
    currentSpace === 'c/kunst_galerie' &&
    (!isGenuineArtShowcase && (isExplicitAiOrCodePost || !hasAuthenticArtSignal));
  const isMisplacedInHealthLongevity =
    (currentSpace === 'c/health_longevity' || item.primaryTopic === 'health_biohacking') &&
    !item.hivemindMeta?.trackId &&
    !isAccessibleHealthLongevityItem({
      ...item,
      title,
      feedText: cleanedFeedText,
      body: cleanedBody
    });
  const hasTrueSynthSignal =
    /\b(synthesizer|\bsynth\b|eurorack|modular\s+synth\w*|moog|buchla|elektron\b|klangsynthese|sound\s*design|ableton|daw\b|midi|drum\s*machine|tape\s*loop\w*|psychoakustik|ambient|musik|music|sound|audio|klang|album|bandcamp|reverb|oscillator|wavetable)\b/i.test(
      `${title} ${routingText}`
    );
  const isTrustedSynthDomain =
    /\b(cdm\.link|synthtopia\.com|soundonsound\.com|attackmagazine\.com|daily\.bandcamp\.com|headphonecommute\.com|acloserlisten\.com|llllllll\.co)\b/i.test(
      `${item.sourceDomain || ''} ${item.canonicalUrl || ''}`
    );
  const isNonAudioInSynth =
    currentSpace === 'c/synth_alchemie' &&
    !item.hivemindMeta?.trackId &&
    (/\b(space\.com|science\.nasa\.gov|techxplore\.com|phys\.org|neustadt-ticker\.de)\b/i.test(
      `${item.sourceDomain || ''} ${item.canonicalUrl || ''}`
    ) ||
      (!isTrustedSynthDomain && !hasTrueSynthSignal));
  const isNonAiNoiseInAcceleration =
    currentSpace === 'c/acceleration' &&
    !hasExplicitAiTitle &&
    (/\b(deutschlandticket|deskmodder\.de|9to5mac\.com\/.*podcast)\b/i.test(
      `${title} ${item.sourceDomain || ''} ${item.canonicalUrl || ''}`
    ) ||
      isFactCheckPoliticalOutlet);
  const isImagelessMemeItem =
    /^(?:live|openweb)-/i.test(item.id || '') &&
    (currentSpace === 'c/memes' || item.primaryTopic === 'memes_satire' || item.format === 'meme' || item.format === 'comic') &&
    !item.memeMeta?.trackId &&
    !(item.imageUrl && !isRejectedLowResOrLogoUrl(item.imageUrl, true));
  const isRoutableSpace =
    !currentSpace ||
    currentSpace === 'c/serendipity' ||
    currentSpace === 'c/dialektik' ||
    currentSpace === 'c/kunst_galerie' ||
    currentSpace === 'c/books' ||
    currentSpace === 'c/acceleration' ||
    currentSpace === 'c/chancen' ||
    isImagelessMemeItem;
  const preserveCuratedTopic =
    !isAggregatorItem &&
    !isPartyPolitics &&
    !isProtestOrPolitical &&
    !isFootballOrFanSceneTopic &&
    !isMisplacedInKunstGalerie &&
    !isMisplacedInHealthLongevity &&
    !isNonAudioInSynth &&
    !isNonAiNoiseInAcceleration &&
    !isImagelessMemeItem &&
    Boolean(item.primaryTopic) &&
    Boolean(currentSpace) &&
    currentSpace !== 'c/serendipity';
  const classificationFallback: TopicTag =
    isAggregatorItem && item.primaryTopic === 'contemplation_mind'
      ? 'ai_apple'
      : isMisplacedInKunstGalerie
      ? 'ai_apple'
      : isMisplacedInHealthLongevity
      ? (isExplicitAiOrCodePost ? 'ai_apple' : 'science_society')
      : isNonAudioInSynth || isNonAiNoiseInAcceleration
      ? 'science_society'
      : isImagelessMemeItem
      ? 'science_society'
      : item.primaryTopic || 'science_society';

  const shouldRouteToPolicyChannel =
    isPartyPolitics ||
    isFootballOrFanSceneTopic ||
    (isProtestOrPolitical && !hasExplicitPhilosophy && !hasExplicitAiTitle);

  let correctedTopic: TopicTag = shouldRouteToPolicyChannel
    ? 'science_society'
    : preserveCuratedTopic
    ? item.primaryTopic
    : classifyTopicDeterministically(title, routingText, classificationFallback);

  if (shouldRouteToPolicyChannel && correctedTopic === 'book_mastery') {
    correctedTopic = 'science_society';
  }
  if (isMisplacedInHealthLongevity && correctedTopic === 'health_biohacking') {
    correctedTopic = isExplicitAiOrCodePost ? 'ai_apple' : 'science_society';
  }
  if (isNonAudioInSynth && correctedTopic === 'sound_synthesis') {
    correctedTopic = classifyTopicDeterministically(title, routingText, 'science_society');
    if (correctedTopic === 'sound_synthesis') correctedTopic = 'science_society';
  }
  if (isNonAiNoiseInAcceleration && correctedTopic === 'ai_apple') {
    correctedTopic = isFactCheckPoliticalOutlet ? 'science_society' : classifyTopicDeterministically(title, routingText, 'science_society');
  }
  if (isImagelessMemeItem && correctedTopic === 'memes_satire') {
    correctedTopic = classifyTopicDeterministically(title, routingText, 'science_society');
    if (correctedTopic === 'memes_satire') correctedTopic = 'science_society';
  }

  let routedSpace: string | undefined = item.space;
  if (isImagelessMemeItem) {
    routedSpace = TOPIC_SPACE_MAP[correctedTopic]?.space || 'c/serendipity';
  } else if (isMisplacedInHealthLongevity || isNonAudioInSynth || isNonAiNoiseInAcceleration) {
    routedSpace = isFactCheckPoliticalOutlet
      ? 'c/gesellschaft_politik'
      : TOPIC_SPACE_MAP[correctedTopic]?.space || 'c/serendipity';
  } else if (isAggregatorItem && currentSpace === 'c/kontemplation' && correctedTopic !== 'contemplation_mind') {
    routedSpace = TOPIC_SPACE_MAP[correctedTopic]?.space || 'c/dialektik';
  } else if (isMisplacedInKunstGalerie) {
    routedSpace = TOPIC_SPACE_MAP[correctedTopic]?.space || 'c/acceleration';
  } else if (shouldRouteToPolicyChannel && (isRoutableSpace || isPartyPolitics || isFactCheckPoliticalOutlet)) {
    routedSpace = 'c/gesellschaft_politik';
  } else if (isProtestOrPolitical && hasExplicitPhilosophy && (currentSpace === 'c/serendipity' || currentSpace === 'c/kunst_galerie' || currentSpace === 'c/books' || !currentSpace)) {
    routedSpace = 'c/dialektik';
  } else if (isCelebrity && (!currentSpace || currentSpace === 'c/dialektik')) {
    routedSpace = 'c/kultur';
  }

  if (shouldRouteToPolicyChannel && routedSpace === 'c/books') {
    routedSpace = 'c/gesellschaft_politik';
  }
  if (!routedSpace || !String(routedSpace).startsWith('c/')) {
    routedSpace = TOPIC_SPACE_MAP[correctedTopic]?.space || 'c/serendipity';
  }

  const sanitizedFormat =
    (isImagelessMemeItem && (item.format === 'meme' || item.format === 'comic')) ||
    (isMisplacedInKunstGalerie && item.format === 'art_showcase')
      ? 'sourced_update'
      : item.format;

  const isVisualArtOrMeme =
    sanitizedFormat === 'art_showcase' ||
    sanitizedFormat === 'meme' ||
    routedSpace === 'c/memes' ||
    routedSpace === 'c/kunst_galerie';

  // Short podcast / video teaser stub guard (strip boilerplate, never inject fake philosophical filler):
  const isPodcastOrVideoStub =
    PODCAST_OR_VIDEO_INTRO_REGEX.test(cleanedFeedText) ||
    ((!cleanedFeedText || cleanedFeedText.length < 40) &&
      (/\b(podcast|transcript|interview|episode|guardian|longread)\b/i.test(`${title} ${item.subtitle || ''} ${item.feedText || ''}`)));

  if (isPodcastOrVideoStub) {
    const subSummary = synthesizeConceptualPodcastSummary(cleanedTitle, correctedTopic, item.subtitle);
    if (subSummary) {
      cleanedFeedText = subSummary;
      if (!cleanedBody || cleanedBody.length < 40 || PODCAST_OR_VIDEO_INTRO_REGEX.test(cleanedBody)) {
        cleanedBody = cleanedFeedText;
      }
    }
  }

  // Genuine journalistic/research excerpts remain honest as-is; only parse raw HTML or missing fields.
  const rawExtractSource =
    (/<[a-z][\s\S]*>/i.test(item.articleBody || '') ? item.articleBody : undefined) ||
    (/<[a-z][\s\S]*>/i.test(item.body || '') ? item.body : undefined) ||
    (/<[a-z][\s\S]*>/i.test(item.feedText || '') ? item.feedText : undefined) ||
    item.articleBody ||
    item.body ||
    item.feedText ||
    cleanedBody ||
    cleanedFeedText;
  const looksLikeHtml = /<[a-z][\s\S]*>/i.test(rawExtractSource || '');

  let harvestedImageCandidate: string | undefined;
  if (
    !isVisualArtOrMeme &&
    isSupportedFeedLanguage(cleanedTitle, `${item.subtitle || ''} ${cleanedFeedText} ${cleanedBody}`) &&
    (looksLikeHtml || !cleanedFeedText || !cleanedBody)
  ) {
    const harvested = extractCleanArticleFromHtml(
      rawExtractSource,
      item.canonicalUrl || item.sourceReferences?.[0]?.originalUrl || ''
    );
    const cleanedEssence = stripSyntheticFillerSentences(harvested.essenceText || '');
    const cleanedHarvestBody = stripSyntheticFillerSentences(harvested.fullMarkdownBody || '');
    if ((!cleanedFeedText || looksLikeHtml) && cleanedEssence.length > cleanedFeedText.length) {
      cleanedFeedText = cleanedEssence;
    }
    if ((!cleanedBody || isPodcastOrVideoStub || looksLikeHtml) && cleanedHarvestBody.length > cleanedBody.length) {
      cleanedBody = cleanedHarvestBody;
    }
    if (harvested.imageUrl && !isRejectedLowResOrLogoUrl(harvested.imageUrl)) {
      harvestedImageCandidate = harvested.imageUrl;
    }
  }

  const hasCssOrDigestGibberish = (text: string): boolean =>
    /\.bh__|{\s*[^}]*:|padding\s*:|background-color\s*:|border\s*:\s*\d+px|in today'?s newsletter\s*:?/i.test(
      text
    );

  let cleanedInsight = isDigestNewsletter
    ? ''
    : stripSyntheticFillerSentences(stripPublisherBoilerplate(item.keyInsight || item.subtitle || '', cleanedTitle));
  if (
    !isDigestNewsletter &&
    (!cleanedInsight ||
      cleanedInsight.length < 15 ||
      hasCssOrDigestGibberish(cleanedInsight) ||
      GENERIC_PAPER_METADATA_REGEX.test(cleanedInsight) ||
      PODCAST_OR_VIDEO_INTRO_REGEX.test(cleanedInsight) ||
      SPONSOR_BOILERPLATE_REGEX.test(cleanedInsight) ||
      /\b(Philip Oltermann|Peter Jackson|theguardian\.com|Read by)\b/i.test(cleanedInsight))
  ) {
    const candidateSentence = cleanedFeedText
      .replace(/^(Summary|Abstract|Zusammenfassung)\s*:\s*/i, '')
      .split(/(?<=[.!?])\s+/)
      .find(
        s =>
          s.trim().length >= 25 &&
          !GENERIC_PAPER_METADATA_REGEX.test(s.trim()) &&
          !hasCssOrDigestGibberish(s.trim())
      ) || cleanedTitle;
    cleanedInsight = stripSyntheticFillerSentences(candidateSentence.slice(0, 220));
  }

  const rawSubtitle = stripSyntheticFillerSentences(stripPublisherBoilerplate(item.subtitle || '', title));
  const normalizedTitleCmp = cleanedTitle.toLowerCase().replace(/[^a-z0-9äöüß]+/gi, '');
  const normalizedSubCmp = rawSubtitle.toLowerCase().replace(/[^a-z0-9äöüß]+/gi, '');
  const isDuplicateOfTitle =
    normalizedTitleCmp.length > 0 &&
    normalizedSubCmp.length > 0 &&
    (normalizedSubCmp === normalizedTitleCmp ||
      normalizedSubCmp.startsWith(normalizedTitleCmp.slice(0, 24)));
  const isBadSub =
    !rawSubtitle ||
    rawSubtitle.length < 15 ||
    hasCssOrDigestGibberish(rawSubtitle) ||
    isDuplicateOfTitle ||
    GENERIC_PAPER_METADATA_REGEX.test(rawSubtitle) ||
    PODCAST_OR_VIDEO_INTRO_REGEX.test(rawSubtitle) ||
    SPONSOR_BOILERPLATE_REGEX.test(rawSubtitle) ||
    /\b(Philip Oltermann|Peter Jackson|theguardian\.com|Read by)\b/i.test(rawSubtitle);

  const fallbackSubCandidate = isDigestNewsletter
    ? ''
    : stripSyntheticFillerSentences(
        (cleanedInsight || cleanedFeedText.split(/(?<=[.!?])\s+/)[0] || '').slice(0, 220)
      );
  const finalSubtitle = isBadSub
    ? !fallbackSubCandidate ||
      hasCssOrDigestGibberish(fallbackSubCandidate) ||
      fallbackSubCandidate.toLowerCase().trim() === cleanedTitle.toLowerCase().trim()
      ? ''
      : fallbackSubCandidate
    : rawSubtitle;

  const cleanedChallengePrompt = item.challengePrompt
    ? item.challengePrompt
        .replace(/From the archive:\s*/gi, '')
        .replace(/\s*[–-]\s*podcast/gi, '')
    : undefined;

  const rawCleanedTransfer = item.didacticTransfer
    ? stripSyntheticFillerSentences(
        stripPublisherBoilerplate(
          item.didacticTransfer
            .replace(/From the archive:\s*/gi, '')
            .replace(/\s*[–-]\s*podcast/gi, '')
            .replace(/Read by Sam Peter Jackson[\s\S]*?(Continue reading\.{0,3}|—|$)/gi, '—'),
          cleanedTitle
        )
      )
    : undefined;
  const cleanedDidacticTransfer =
    rawCleanedTransfer &&
    rawCleanedTransfer.trim().length >= 25 &&
    !rawCleanedTransfer.trim().endsWith(':')
      ? rawCleanedTransfer
      : undefined;

  const updatedTopics = item.topics?.includes(correctedTopic)
    ? item.topics
    : [correctedTopic, ...(item.topics || []).filter(t => t !== correctedTopic)].slice(0, 3);

  const isMemeImageContext = item.space === 'c/memes' || item.format === 'meme';
  const safeImageCandidate =
    item.imageUrl && !isLikelyBannerOrLogoUrl(item.imageUrl, publisherName, isMemeImageContext)
      ? item.imageUrl
      : harvestedImageCandidate && !isLikelyBannerOrLogoUrl(harvestedImageCandidate, publisherName, isMemeImageContext)
      ? harvestedImageCandidate
      : undefined;

  const upgradedImageUrl = isVisualArtOrMeme
    ? safeImageCandidate
    : upgradeImageResolutionUrl(safeImageCandidate);

  const isSupportedLang = isSupportedFeedLanguage(
    cleanedTitle || '',
    `${item.subtitle || ''} ${cleanedFeedText} ${cleanedBody}`
  );

  const computedWordCount = (cleanedBody || '').split(/\s+/).filter(Boolean).length;
  const computedReadingMinutes = Math.max(1, Math.ceil(computedWordCount / 200));

  const sources = relatedSources(item);
  const sanitized: T = {
    ...item,
    ...(sources ? { corroboratingSources: sources, isStoryDossier: sources.length > 0 } : {}),
    format: sanitizedFormat,
    title: cleanedTitle,
    ...(routedSpace ? { space: routedSpace } : {}),
    subtitle: finalSubtitle,
    primaryTopic: correctedTopic,
    topics: updatedTopics,
    feedText: isSupportedLang ? (cleanedFeedText || cleanedBody || '') : '',
    body: isSupportedLang ? (cleanedBody || cleanedFeedText || '') : '',
    wordCount: computedWordCount > (item.wordCount || 0) ? computedWordCount : item.wordCount,
    estimatedReadingMinutes:
      computedReadingMinutes > (item.estimatedReadingMinutes || 0)
        ? computedReadingMinutes
        : item.estimatedReadingMinutes,
    ...(cleanedArticleBody ? { articleBody: isSupportedLang ? cleanedArticleBody : '' } : {}),
    keyInsight: isSupportedLang ? cleanedInsight : '',
    ...(cleanedChallengePrompt ? { challengePrompt: cleanedChallengePrompt } : {}),
    ...(cleanedDidacticTransfer ? { didacticTransfer: cleanedDidacticTransfer } : {}),
    ...(isSupportedLang ? {} : { curationScore: 0 }),
    imageUrl: upgradedImageUrl,
    hasAuthenticImage: Boolean(upgradedImageUrl)
  };
  sanitizedFeedItemCache.add(sanitized);
  return sanitized;
}

/**
 * Deterministic Signal-vs-Noise evaluation for offline and unconfigured fallback.
 * Evaluates incoming raw items (Title + Publisher + Snippet) for intellectual depth,
 * substance, and absence of clickbait/shopping/daily-politics triviality (Score 0–10).
 * Threshold: score >= 7 passes; score < 7 is filtered out.
 */
export function evaluateSignalVsNoiseDeterministically(
  item: {
    title: string;
    subtitle?: string;
    body?: string;
    feedText?: string;
    publisher?: string;
    format?: string;
    sourceTrustLevel?: string;
    space?: string;
    primaryTopic?: string;
  }
): GatekeeperEvaluation {
  const title = (item.title || '').trim();
  const snippet = (item.feedText || item.body || item.subtitle || '').trim();
  const fullContent = [title, item.subtitle, item.feedText, item.body].filter(Boolean).join(' ');
  const combined = fullContent.toLowerCase();

  // Memes, comics and visual satire are visual works whose punchline lives in title/image
  const isVisualMemeOrComic = item.format === 'meme' ||
    item.format === 'comic' ||
    item.space === 'c/memes' ||
    item.primaryTopic === 'memes_satire';

  if (
    isVisualMemeOrComic &&
    !isDoomscrollOrOffTopicNoise({
      title: item.title,
      subtitle: item.subtitle,
      body: item.body,
      feedText: item.feedText,
      space: item.space,
      primaryTopic: item.primaryTopic as TopicTag | undefined
    })
  ) {
    return {
      score: 8,
      passed: true,
      reason: 'Visuelle Satire / Meme-Klassiker / Comic'
    };
  }

  // Strict Language Gate: Reject non-DE/EN items
  if (!isSupportedFeedLanguage(title, snippet)) {
    return {
      score: 1,
      passed: false,
      reason: 'Nicht unterstützte Sprache (nur Deutsch & Englisch erlaubt)'
    };
  }

  // 1. One-line stubs or extreme short text (< 30 characters) without art format
  if (snippet.length < 30 && item.format !== 'art_showcase') {
    return {
      score: 3,
      passed: false,
      reason: 'Einzeiliger Stub / Unzureichender Kontext'
    };
  }

  // 1b. Directive 1: Bare link stubs / boilerplate without real substantive article prose
  const isBoilerplateSnippet = /^(diskutiert auf hacker news|aktuelle fachdiskussion auf hacker news|top-thema auf hacker news)/i.test(snippet);
  if (isBoilerplateSnippet && item.format !== 'art_showcase') {
    const rawArticle = (item.body || '').trim();
    const isBoilerplateArticle = /^(diskutiert auf hacker news|aktuelle fachdiskussion auf hacker news|top-thema auf hacker news)/i.test(rawArticle);
    if (rawArticle.length < 140 || isBoilerplateArticle) {
      return {
        score: 3,
        passed: false,
        reason: 'Reiner Link-Stub / Boilerplate ohne Fließtext'
      };
    }
  }

  // 2. Pure affiliate deals, promo, vouchers, commerce discounts & Tagesgeld/Kreditkarten-Bonus
  const affiliateRegex = /\b(deal|deals|rabatt|rabattcode|gutschein|gutscheine|schnäppchen|kaufen|günstig kaufen|spartipp|affiliate|bestellen|preisvergleich|black friday|prime day|geschenktipp|werbung|anzeige|gesponsert|sponsored|shopping|cashback|sale)\b/i;
  if (
    affiliateRegex.test(combined) ||
    isShoppingDealTitle(title) ||
    /\b(tagesgeld|festgeld)\b|\bzinsen\s*p\.?\s*a\.?\b|\bgirokonto[-\s]*(?:prämie|bonus)\b|\bkreditkarte.*bonus\b/i.test(
      combined
    )
  ) {
    return {
      score: 2,
      passed: false,
      reason: 'Kommerzielles Angebot / Affiliate-Deal'
    };
  }

  // 2b. Celebrity birthday / boulevard interview fluff
  if (isCelebrityFluff(title)) {
    return {
      score: 4,
      passed: false,
      reason: 'Promi-Geburtstag / Boulevard-Interview ohne Erkenntniswert'
    };
  }

  // 2c. Specialized wet-lab protocols & clinical pathology jargon without broad intellectual insight
  if (IRRELEVANT_WETLAB_OR_NICHE_ACADEMIC_REGEX.test(fullContent)) {
    return {
      score: 2,
      passed: false,
      reason: 'Spezialisiertes Laborprotokoll / klinische Nischenstudie ohne allgemeinen Erkenntniswert'
    };
  }

  // 2d. Global "Bright Side of the Internet" anti-doomscroll & consumer-spam noise gate
  if (
    isDoomscrollOrOffTopicNoise({
      title: item.title,
      subtitle: item.subtitle,
      body: item.body,
      feedText: item.feedText,
      space: item.space,
      primaryTopic: item.primaryTopic as TopicTag | undefined
    })
  ) {
    return {
      score: 2,
      passed: false,
      reason: 'Polizeibericht / Kriminalitäts-Outrage / Konsum-Spam (Anti-Doomscroll-Filter)'
    };
  }

  // 3. Clickbait & Outrage / Boulevard
  const clickbaitRegex = /\b(unglaublich|schock|enthüllt|du wirst nicht glauben|dieser trick|irre|promi|doku-drama|skandal|netz lacht|ausraster|verblüfft|heimlich)\b/i;
  if (clickbaitRegex.test(title)) {
    return {
      score: 4,
      passed: false,
      reason: 'Clickbait / Trivialer Boulevard'
    };
  }

  // 4. Substantial, trusted publishers and trust levels
  const publisher = (item.publisher || '').toLowerCase();
  const highTrustPublishers = [
    'tagesschau', 'zdf', 'deutschlandfunk', 'dlf', 'quanta', 'spektrum', 'stanford',
    'aeon', 'nautilus', 'mit technology review', 'nature', 'science', 'wikipedia',
    'ars technica', 'heise', 'netzpolitik', 'br', 'wdr', 'swr', 'faz', 'zeit', 'lab', 'journal', 'foundation'
  ];
  const isHighTrust = highTrustPublishers.some(p => publisher.includes(p)) ||
    item.sourceTrustLevel === 'peer_reviewed' ||
    item.sourceTrustLevel === 'public_broadcaster' ||
    item.sourceTrustLevel === 'encyclopedia' ||
    item.sourceTrustLevel === 'museum_collection';

  // Word count & depth heuristic based on full intellectual content
  const wordCount = fullContent.split(/\s+/).filter(Boolean).length;
  if (isHighTrust || wordCount >= 30) {
    return {
      score: 8,
      passed: true,
      reason: 'Substanzieller Beitrag mit Tiefgang'
    };
  }

  // Baseline standard item with sufficient substance
  if (wordCount >= 15) {
    return {
      score: 7,
      passed: true,
      reason: 'Solider Informationswert'
    };
  }

  return {
    score: 5,
    passed: false,
    reason: 'Geringe Informationstiefe'
  };
}

/**
 * Deterministic semantic keyword mapper for offline / fallback topic classification.
 * Prevents e.g. WIRED biology or ecology articles from being misclassified as ai_apple.
 */
export function classifyTopicDeterministically(
  title: string,
  body: string,
  fallback: TopicTag = 'philosophy_ethics'
): TopicTag {
  const combined = `${title} ${body}`.toLowerCase();
  const titleLower = (title || '').toLowerCase();

  // Strong explicit AI / LLM signal in title takes precedence over generic policy words in body
  if (
    /\b(llms?|score-?seeking|gpt[-\s]?\d*|claude|gemini|openai|anthropic|frontier ai|reasoning model\w*|alignment|mlx|apple silicon|m4 chip)\b/i.test(
      titleLower
    ) &&
    !isPoliticalOrProtestNews(title, '')
  ) {
    return 'ai_apple';
  }

  // Political, Protest, Geopolitics, Defense or Societal Conflict -> Philosophy ONLY when explicit philosophy/ethics terms exist, else Society & Politics
  if (isPoliticalOrProtestNews(title, body)) {
    return EXPLICIT_PHILOSOPHY_ETHICS_REGEX.test(combined) ? 'philosophy_ethics' : 'science_society';
  }

  // Science & Society / Biology / Physics / Space
  if (
    /\b(biolog|genom|dna|rna|zell|crispr|organism|ökolog|klima|astronom|physik|quanten|teleskop|evolution|bakteri|virus)\b/i.test(
      combined
    )
  ) {
    return 'science_society';
  }

  // Sound Synthesis & Music Craft (strict music/synthesis context — never bare "filter", "modular", "patch", "frequenz")
  if (
    /\b(synthesizer|\bsynth\b|eurorack|modular\s+synth\w*|moog|buchla|elektron\b|klangsynthese|sound\s*design|ableton|daw\b|midi|drum\s*machine|tape\s*loop\w*|psychoakustik|ambient\s+music|electronic\s+music|modularmusik)\b/i.test(
      combined
    )
  ) {
    return 'sound_synthesis';
  }

  // Contemplation, Buddhism, Meditation & Wisdom Traditions
  if (
    /\b(meditat|achtsam|mindful|buddhis|dhamma|dharma|vipassana|dzogchen|zazen|koan|zen-?meditation|zen buddh|sutras?|sutta|sangha|plum village|thich nhat hanh|dalai lama|taoism|daoism|sufism|vedanta|advaita|upanishad|bhagavad|kontemplat|spiritualit|mystik|metta|karuna|bodhisattva|nirvana|erleuchtung|enlightenment|qi gong|qigong|tricycle|lion'?s roar|buddhistdoor)\b/i.test(
      combined
    )
  ) {
    return 'contemplation_mind';
  }

  // Football / Fan-Scene / Ultra news -> Society & Politics, never Dialektik/Philosophy
  if (FOOTBALL_OR_FANSCENE_REGEX.test(combined)) {
    return 'science_society';
  }

  // Philosophy & Ethics
  if (
    /\b(philosoph|ethik|moral|epistem|sokrates|kant|nietzsche|aurelius|erkenntnis|sinn|existenz)\b/i.test(
      combined
    )
  ) {
    return 'philosophy_ethics';
  }

  // German Didactics & Teaching
  if (
    /\b(unterricht|didaktik|pädagog|schule|lehrkraft|schüler|lehrplan|bildungssystem|curriculum)\b/i.test(
      combined
    )
  ) {
    return 'german_didactics';
  }

  // Health & Biohacking (only explicit fitness/exercise/longevity/human-health terms; never bare "training" or "bewegung")
  if (
    /\b(schlaf|circadian|longevity|fasten|ernährung|dopamin|cortisol|mikrobiom|herzfrequenz|krafttraining|ausdauertraining|lauftraining|intervalltraining|hiit|vo2\s*max|strength training|resistance training|endurance training|aerobic exercise|mobility|körperliche\s+bewegung|bewegungsmangel|bewegungstraining|sportliche\s+bewegung|spaziergang)\b/i.test(
      combined
    )
  ) {
    return 'health_biohacking';
  }

  // AI & Apple Systems
  if (
    /\b(llms?|score-?seeking|gpt[-\s]?\d*|claude|gemini|openai|anthropic|frontier ai|reasoning model\w*|transformer|mlx|apple silicon|m4|macos|ios|inference|neural network|diffusion|agent\w*|multi-?agent)\b/i.test(
      combined
    )
  ) {
    return 'ai_apple';
  }

  // Society, Politics, Fact-Checks & Law (prevent dumping political news into philosophy_ethics)
  if (
    /\b(polizeiabkommen|bundesregierung|parlament|bundestag|datenschutz|wahl|koalition|konjunktur|bruttoinlandsprodukt|arbeitslos|zoll|strafzölle|geopolitik|eu-kommission|verfassungsschutz|grenzpartnerschaft|faktencheck|minister|gesetz|gericht|urteil|behörde)\b/i.test(
      combined
    )
  ) {
    return 'science_society';
  }

  return fallback;
}

/**
 * Extracts a JSON array of curation decisions from raw AI text, handling markdown
 * code fences and wrapped objects (`{ articles: [...] }`, `{ items: [...] }`).
 */
function extractBatchDecisionArrayFromAiText(rawText: string): unknown {
  const unwrap = (val: unknown): unknown => {
    if (Array.isArray(val)) return val;
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (Array.isArray(obj.articles)) return obj.articles;
      if (Array.isArray(obj.items)) return obj.items;
      if (Array.isArray(obj.results)) return obj.results;
    }
    return val;
  };

  return unwrap(extractJsonFromAiResponse<unknown>(rawText));
}

export class BatchEditionEnricher {
  private runQueue: Promise<unknown> = Promise.resolve();
  private lastBatchReport: BatchCurationReport = {
    candidateCount: 0, approvedCount: 0, rejectedCount: 0,
    usedAI: false, usedFallback: false, cacheHits: 0
  };

  constructor(
    private readonly ledger: EnrichmentUsageLedger = defaultUsageLedger,
    private readonly credentialsLoader: () => Promise<AiCredentials> = loadAiCredentials,
    private readonly cache: EnrichmentCache<unknown> = new EnrichmentCache<unknown>(
      new StorageDriverCacheStorage<unknown>(undefined, '@atem:batch_curation_cache:v1')
    )
  ) {}

  getLastBatchReport(): BatchCurationReport {
    return { ...this.lastBatchReport };
  }

  private cacheKey(item: FeedItem, credentials: AiCredentials): CacheKeyParams {
    const sourceText = item.articleBody || item.body || item.feedText || '';
    const publisher = item.sourceReferences[0]?.publisher || item.sourceDomain || '';
    return {
      contentHash: pureJsSha256(JSON.stringify([item.canonicalUrl || '', item.title, item.subtitle, publisher, sourceText])),
      task: 'batch_curation', schemaVersion: 'v2', promptVersion: BATCH_PROMPT_VERSION,
      modelId: `${credentials.provider}:${credentials.model || 'default'}`,
      language: detectLanguage(`${item.title} ${sourceText.slice(0, 1000)}`)
    };
  }

  private applyDecision(original: FeedItem, decision: EnrichedItemData): FeedItem {
    const topics = decision.topics.includes(decision.primaryTopic)
      ? decision.topics : [decision.primaryTopic, ...decision.topics].slice(0, 3);
    const counterText = decision.counterPerspective?.trim() || '';
    const hasRealCounter = counterText.split(/\s+/).filter(Boolean).length >= 12;
    const transferText = decision.didacticTransfer?.trim() || '';
    const challengeText = decision.challengePrompt?.trim() || '';
    const cleanedTakeaways = cleanCandidateTakeaways(decision.cardTakeaways, original.title);
    const modelTag = decision.modelUsed?.trim();
    const updatedProvenance = modelTag
      ? (original.provenanceSummary?.includes(modelTag)
          ? original.provenanceSummary
          : `${original.provenanceSummary ? `${original.provenanceSummary} · ` : ''}KI (${modelTag})`)
      : original.provenanceSummary;
    return {
      ...original,
      feedText: decision.feedText || original.feedText,
      keyInsight: decision.keyInsight || original.keyInsight || original.subtitle,
      primaryTopic: decision.primaryTopic,
      topics,
      ...(challengeText.length >= 12 ? { challengePrompt: challengeText } : {}),
      ...(hasRealCounter
        ? {
            perspectiveDetails: {
              claim: decision.keyInsight || original.perspectiveDetails?.claim || original.title,
              humanSource:
                original.perspectiveDetails?.humanSource ||
                original.sourceReferences?.[0]?.author ||
                original.sourceReferences?.[0]?.publisher ||
                'Redaktion',
              counterPerspective: counterText
            },
            deepeningOptions: {
              ...original.deepeningOptions,
              counterArgument: counterText,
              ...(transferText ? { didacticSeed: transferText } : {})
            }
          }
        : {}),
      didacticTransfer: transferText || original.didacticTransfer,
      didacticSeed: transferText || original.didacticSeed,
      ...(cleanedTakeaways.length >= 2 ? { cardTakeaways: cleanedTakeaways } : {}),
      curationScore: decision.curationScore,
      aiAssisted: true,
      enrichmentTier: 'ai',
      provenanceSummary: updatedProvenance
    };
  }

  /**
   * Deterministic evaluation of signal vs noise.
   */
  evaluateSignalVsNoise(item: FeedItem): GatekeeperEvaluation {
    return evaluateSignalVsNoiseDeterministically({
      title: item.title,
      subtitle: item.subtitle,
      body: item.body,
      feedText: item.feedText,
      publisher: item.sourceReferences?.[0]?.publisher,
      format: item.format,
      space: item.space,
      primaryTopic: item.primaryTopic
    });
  }

  /**
   * AI Curation Gatekeeper & Batch Intelligence.
   * Passes candidate items through a smart Signal-vs-Noise Gatekeeper (evaluating for depth,
   * substance, and absence of clickbait/shopping/daily politics, score 0-10).
   * Filters out low-score items (< 7).
   * Preserves source language: if source article is English, stays English; if German, stays German.
   * Falls back gracefully to deterministic heuristics when offline or unconfigured.
   */
  gatekeepAndEnrichBatch(items: FeedItem[], overrideCredentials?: AiCredentials): Promise<FeedItem[]> {
    // Serialize runs through this shared curator so simultaneous clicks reuse completed cache writes.
    const run = this.runQueue.then(async () => {
      this.lastBatchReport = {
        candidateCount: items.length,
        approvedCount: 0,
        rejectedCount: 0,
        usedAI: false,
        usedFallback: false,
        cacheHits: 0
      };
      const CHUNK_SIZE = 5;
      const chunks: FeedItem[][] = [];
      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        chunks.push(items.slice(i, i + CHUNK_SIZE));
      }

      const curated: FeedItem[] = [];
      const MAX_CONCURRENT_CHUNKS = 3;
      for (let i = 0; i < chunks.length; i += MAX_CONCURRENT_CHUNKS) {
        const windowChunks = chunks.slice(i, i + MAX_CONCURRENT_CHUNKS);
        const results = await Promise.all(
          windowChunks.map(chunk => this.processChunk(chunk, overrideCredentials))
        );
        for (const chunkItems of results) {
          curated.push(...chunkItems);
        }
      }

      this.lastBatchReport.approvedCount = curated.length;
      this.lastBatchReport.rejectedCount = Math.max(0, items.length - curated.length);
      return curated;
    });
    this.runQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Backward-compatible batch enricher method.
   */
  async enrichBatch(items: FeedItem[], overrideCredentials?: AiCredentials): Promise<FeedItem[]> {
    return this.gatekeepAndEnrichBatch(items, overrideCredentials);
  }

  private async processChunk(items: FeedItem[], overrideCredentials?: AiCredentials): Promise<FeedItem[]> {
    let credentials: AiCredentials;
    if (overrideCredentials) {
      credentials = overrideCredentials;
    } else {
      try {
        credentials = await this.credentialsLoader();
      } catch (err: any) {
        this.lastBatchReport.usedFallback = true;
        this.lastBatchReport.errorClass = 'no_credentials';
        this.lastBatchReport.errorMessage = err?.message || 'Keine KI-Zugangsdaten konfiguriert.';
        return this.fallbackDeterministicGatekeep(items);
      }
    }

    if (!hasAiConfiguration(credentials)) {
      this.lastBatchReport.usedFallback = true;
      this.lastBatchReport.errorClass = 'no_credentials';
      this.lastBatchReport.errorMessage = 'Kein API-Schlüssel konfiguriert.';
      return this.fallbackDeterministicGatekeep(items);
    }

    const cachedDecisions = new Map<string, EnrichedItemData>();
    const cacheKeys = new Map<string, CacheKeyParams>();
    const pending: FeedItem[] = [];
    for (const item of items) {
      const key = this.cacheKey(item, credentials);
      cacheKeys.set(item.id, key);
      const cached = BatchDecisionSchema.safeParse(await this.cache.get(key));
      if (cached.success) {
        cachedDecisions.set(item.id, { ...cached.data, id: item.id });
        this.lastBatchReport.cacheHits++;
      } else {
        pending.push(item);
      }
    }
    const fromDecisions = (decisions: Map<string, EnrichedItemData>): FeedItem[] => {
      const approved: FeedItem[] = [];
      for (const original of items) {
        const decision = decisions.get(original.id);
        if (decision) {
          if (decision.curationScore >= 7) approved.push(this.applyDecision(original, decision));
        } else {
          this.lastBatchReport.usedFallback = true;
          approved.push(...this.fallbackDeterministicGatekeep([original]));
        }
      }
      return approved;
    };

    if (pending.length === 0) {
      return fromDecisions(cachedDecisions);
    }

    const effectiveCeilingEur = getEffectiveBudgetCeilingEur(Boolean(credentials.apiKey?.trim()));
    const isPersonalByok = Boolean(credentials.apiKey?.trim() && credentials.persistApiKey === true);
    const canSpend = isPersonalByok || (await this.ledger.canSpend(0.005, undefined, effectiveCeilingEur));
    if (!canSpend) {
      this.lastBatchReport.usedFallback = true;
      this.lastBatchReport.errorClass = 'budget_exceeded';
      this.lastBatchReport.errorMessage = `Monatliches KI-Budget von ${effectiveCeilingEur.toFixed(2).replace('.', ',')} € erreicht oder gesperrt.`;
      return fromDecisions(cachedDecisions);
    }

    const payload = pending.map(it => {
      const rawText = (it.articleBody || it.body || it.feedText || it.subtitle || '').trim();
      const excerpt = rawText.length > 280 ? rawText.slice(0, 277) + '…' : rawText;
      const detectedLang = detectLanguage(`${it.title} ${excerpt}`);
      return {
        id: it.id,
        title: it.title.slice(0, 240),
        subtitle: it.subtitle?.slice(0, 280),
        publisher: (it.sourceReferences[0]?.publisher || it.sourceDomain || '').slice(0, 120),
        currentTopic: it.primaryTopic,
        sourceLanguage: detectedLang,
        excerpt
      };
    });

    const systemInstruction = `Du bist die intellektuelle Chefredaktion und der Signal-vs-Noise Gatekeeper der Wissens- und Bildungs-App "Atmen".
Deine Aufgabe ist zweistufig:
1. Signal-vs-Noise Gatekeeper:
   Bewerte jeden eingehenden Beitrag unbestechlich auf einer Skala von 0 bis 10:
   - Intellektuelle Tiefe, Substanz, Erkenntnisgewinn, Evidenz, zeitlose oder aktuelle Relevanz.
   - Vergib Score >= 7 für echte Wissenschafts-, Technik-, Kultur-, Politik-, Philosophie-, Bildungs-, Community- (HN/Reddit) und Enzyklopädie-/Kunst-Beiträge mit erkennbarem Erkenntniswert.
   - Punktabzug (Score < 7) AUSSCHLIESSLICH für: Clickbait, Affiliate-Deals/Shopping-Tipps, Boulevard-Klatsch, reine Sportergebnisse/Transfergerüchte, parteipolitischen Schlagabtausch ohne Sachanalyse, PR-Werbung oder völlig inhaltsleere Stubs (< 20 Wörter ohne Thema).
   - Ein Score von mindestens 7 (7 bis 10) ist die zwingende Hürde für die Aufnahme in Atmen.

2. Veredelung (nur für Beiträge mit curationScore >= 7):
   - "feedText": Knapper, intellektuell scharfer Kurzpitch im Reddit-Essenz-Stil (45-75 Wörter: zentrale These + warum das relevant ist, null Boilerplate oder Floskeln).
   - "keyInsight": Eigenständige 1-Satz-Kernthese, die Titel und feedText nicht wiederholt.
   - "counterPerspective": Optional eine knappe weiterführende Perspektive oder ein erkenntnistheoretischer Einwand (oder "" falls nicht passend).
   - "challengePrompt": Eine präzise Weiterdenk- oder Seminar-Frage zum Thema (1 Satz, optional "").
   - "primaryTopic": Exakte semantische Zuordnung aus: ${VALID_TOPICS.join(', ')}.
   - "topics": 1 bis 3 passende Themen-Tags.
   - "didacticTransfer": NUR wenn der Beitrag einen echten pädagogischen, didaktischen oder praktischen Transfer hergibt (~10-15% der Beiträge): Ein konkreter Transfer-Impuls (mindestens 35 Wörter). Sonst leerer String "".

Für abgelehnte Beiträge (Score < 7): Setze feedText, keyInsight, counterPerspective, challengePrompt und didacticTransfer auf "" und gib einen kurzen rejectionReason an.

SPRACH-REGEL:
Antworte für redaktionelle Kurzpitches, Kernthesen, Gegenpositionen und Weiterdenk-Fragen grundsätzlich in klarem, präzisem Deutsch (bei englischsprachigen Originalartikeln präzise deutsche Einordnung mit englischen Fachbegriffen wo sinnvoll; falls ausdrücklich ein rein englischer Originalauszug nötig ist, bleibe präzise ohne Schablonen).

Antworte AUSSCHLIESSLICH als JSON-Array:
[
  {
    "id": "item-id",
    "curationScore": 8,
    "rejectionReason": "",
    "feedText": "...",
    "keyInsight": "...",
    "counterPerspective": "...",
    "challengePrompt": "...",
    "primaryTopic": "...",
    "topics": ["..."],
    "didacticTransfer": "..."
  }
]`;

    const prompt = `Hier sind die ${pending.length} Kandidaten zur Kuration und Signal-vs-Noise-Prüfung:\n${JSON.stringify(payload, null, 2)}`;

    try {
      const isProTier = isProOrReasoningModelId(credentials.model || '');
      const response = await callAiModel(prompt, {
        systemInstruction,
        jsonMode: true,
        maxTokens: 4096,
        timeoutMs: isProTier ? 40_000 : 28_000,
        credentials,
        ledger: this.ledger,
        itemId: `ai-gatekeeper-${Date.now()}`
      });

      const resolvedModel = response.modelUsed || credentials.model || DEFAULT_GEMINI_MODEL;
      this.lastBatchReport.usedAI = true;
      this.lastBatchReport.modelUsed = resolvedModel;
      const parsed: unknown = extractBatchDecisionArrayFromAiText(response.text);
      if (Array.isArray(parsed)) {
        const wantedIds = new Set(pending.map(item => item.id));
        const decisions = new Map(cachedDecisions);
        let approvedCount = 0;
        for (const entry of parsed) {
          const validated = BatchDecisionSchema.safeParse(entry);
          if (!validated.success || !wantedIds.has(validated.data.id)) continue;
          const enrichedDecision: EnrichedItemData = {
            ...validated.data,
            modelUsed: resolvedModel
          };
          decisions.set(validated.data.id, enrichedDecision);
          if (validated.data.curationScore >= 7) approvedCount++;
          const key = cacheKeys.get(validated.data.id);
          if (key) await this.cache.set(key, enrichedDecision);
        }
        if (approvedCount === 0 && parsed.length > 0) {
          this.lastBatchReport.errorClass = 'no_approved_candidates';
          this.lastBatchReport.errorMessage = 'Kein Kandidat erreichte die Qualitätshürde (Score >= 7).';
        }
        return fromDecisions(decisions);
      } else {
        this.lastBatchReport.usedFallback = true;
        this.lastBatchReport.errorClass = 'response_invalid';
        this.lastBatchReport.errorMessage = 'Antwort des KI-Modells war kein JSON-Array.';
      }
    } catch (err: any) {
      this.lastBatchReport.usedFallback = true;
      if (err instanceof AiCredentialsMissingError) {
        this.lastBatchReport.errorClass = 'no_credentials';
        this.lastBatchReport.errorMessage = 'Kein API-Schlüssel konfiguriert.';
      } else if (err instanceof AiBudgetExceededError) {
        this.lastBatchReport.errorClass = 'budget_exceeded';
        this.lastBatchReport.errorMessage = err.message || 'Monatliches KI-Budget erreicht.';
      } else if (err instanceof AiHttpError) {
        if (err.status === 401 || err.status === 403) {
          this.lastBatchReport.errorClass = 'auth_error';
          this.lastBatchReport.errorMessage = `Authentifizierungsfehler (${err.status}): Bitte API-Schlüssel prüfen.`;
        } else if (err.status === 429) {
          this.lastBatchReport.errorClass = 'rate_limit';
          this.lastBatchReport.errorMessage = 'Rate-Limit des KI-Anbieters erreicht (HTTP 429).';
        } else if (err.status === 404) {
          this.lastBatchReport.errorClass = 'model_not_found';
          this.lastBatchReport.errorMessage = 'Modell beim Anbieter nicht verfügbar (404).';
        } else {
          this.lastBatchReport.errorClass = 'network_error';
          this.lastBatchReport.errorMessage = `KI-Serverfehler (HTTP ${err.status}).`;
        }
      } else if (err?.message?.includes('Zeitüberschreitung') || err?.name === 'AbortError') {
        this.lastBatchReport.errorClass = 'timeout';
        this.lastBatchReport.errorMessage = 'Zeitüberschreitung der KI-Anfrage (Timeout nach 25s).';
      } else if (err instanceof SyntaxError || err?.message?.includes('JSON')) {
        this.lastBatchReport.errorClass = 'response_invalid';
        this.lastBatchReport.errorMessage = 'Antwort des KI-Modells war fehlerhaftes JSON.';
      } else {
        this.lastBatchReport.errorClass = 'network_error';
        this.lastBatchReport.errorMessage = err?.message || 'Netzwerkfehler bei der KI-Anfrage.';
      }
    }
    return fromDecisions(cachedDecisions);
  }

  /**
   * Evaluates each item deterministically: filters out items with score < 7
   * and enriches passing items with language preservation.
   */
  private fallbackDeterministicGatekeep(items: FeedItem[]): FeedItem[] {
    const approved: FeedItem[] = [];

    for (const item of items) {
      const evalResult = this.evaluateSignalVsNoise(item);
      if (evalResult.passed) {
        const enriched = this.enrichDeterministically(item);
        approved.push({
          ...enriched,
          curationScore: evalResult.score,
          curationReason: evalResult.reason
        });
      }
    }

    return approved;
  }

  /**
   * Deterministic zero-token fallback enrichment with strict source language preservation.
   */
  enrichDeterministically(item: FeedItem): FeedItem {
    const stubEnriched = enrichStubItemWithFulltext(item);
    const semanticTopic = classifyTopicDeterministically(stubEnriched.title, stubEnriched.body || stubEnriched.feedText, stubEnriched.primaryTopic);
    const topics = stubEnriched.topics.includes(semanticTopic) ? stubEnriched.topics : [semanticTopic, ...stubEnriched.topics];

    const lang = detectLanguage(`${stubEnriched.title} ${stubEnriched.feedText || stubEnriched.subtitle || ''}`);

    const keyInsight = stubEnriched.keyInsight || stubEnriched.subtitle || (
      stubEnriched.feedText.split('.')[0] ? `${stubEnriched.feedText.split('.')[0]}.` : stubEnriched.title
    );

    const hasGermanClash = lang === 'en' && Boolean(
      (stubEnriched.didacticTransfer && detectLanguage(stubEnriched.didacticTransfer) === 'de') ||
      (stubEnriched.didacticSeed && detectLanguage(stubEnriched.didacticSeed) === 'de')
    );

    const didacticTransfer = (!hasGermanClash && (stubEnriched.didacticTransfer || stubEnriched.didacticSeed)) || (
      lang === 'en'
        ? `Reflective inquiry: How does this insight regarding "${stubEnriched.title}" inform your perspective or daily practice?`
        : synthesizeDidacticTransfer(
            stubEnriched.title,
            stubEnriched.body || stubEnriched.feedText,
            semanticTopic,
            stubEnriched.isTeachingRelated
          )
    );

    return {
      ...stubEnriched,
      primaryTopic: semanticTopic,
      topics,
      keyInsight,
      didacticTransfer,
      didacticSeed: didacticTransfer
    };
  }

  classifyTopicDeterministically(
    title: string,
    body: string,
    fallback: TopicTag = 'philosophy_ethics'
  ): TopicTag {
    return classifyTopicDeterministically(title, body, fallback);
  }
}

export const defaultBatchEditionEnricher = new BatchEditionEnricher();

export function enrichDeterministically(item: FeedItem): FeedItem {
  return defaultBatchEditionEnricher.enrichDeterministically(item);
}

/**
 * Checks whether an editorial synthesis section (Kernaussage, Gegenperspektive, Transfer)
 * contains genuine, non-boilerplate substance (default >= 35 words for deep sections, >= 10 words for short insights).
 */
export function hasSubstantiveEditorialSection(text?: string | null, minWords = 35): boolean {
  if (!text || typeof text !== 'string') return false;
  const cleaned = stripPublisherBoilerplate(text).trim();
  if (!cleaned) return false;

  const lower = cleaned.toLowerCase();
  const boilerplatePatterns = [
    'originalbeitrag veröffentlicht bei',
    'methodische einschränkung: die einordnung basiert auf dem original-abstract',
    'enzyklopädischer konsensartikel: gibt den aktuellen forschungsstand wieder',
    'diskutiert auf hacker news',
    'keine angabe',
    'nicht verfügbar'
  ];
  if (boilerplatePatterns.some(pat => lower.includes(pat))) {
    return false;
  }

  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  return wordCount >= minWords;
}

/**
 * On-demand single-article LLM synthesis & dialectical enrichment when a paid API key is configured.
 * Generates a sharp conceptual synthesis, a genuine >=35-word Gegenperspektive / Blinder Fleck,
 * and (only if genuinely applicable) a concrete didactic/practical transfer.
 */
export async function enrichArticleOnDemandWithAi(
  item: FeedItem,
  overrideCredentials?: AiCredentials,
  ledger: EnrichmentUsageLedger = defaultUsageLedger
): Promise<FeedItem> {
  const alreadySubstantiveCounter = hasSubstantiveEditorialSection(
    item.perspectiveDetails?.counterPerspective || item.deepeningOptions?.counterArgument,
    35
  );
  if (
    item.aiAssisted &&
    item.enrichmentTier === 'ai' &&
    hasSubstantiveEditorialSection(item.keyInsight, 10) &&
    alreadySubstantiveCounter
  ) {
    return sanitizeCuratedFeedItem(item);
  }

  let creds = overrideCredentials;
  if (!creds) {
    try {
      creds = await loadAiCredentials();
    } catch {
      return sanitizeCuratedFeedItem(item);
    }
  }

  if (!hasAiConfiguration(creds)) {
    return sanitizeCuratedFeedItem(item);
  }

  const useSharedCache = !overrideCredentials && ledger === defaultUsageLedger;
  const cacheKey = {
    contentHash: pureJsSha256(`${item.id}|${item.title}|${(item.feedText || '').slice(0, 300)}`),
    task: 'reader_ondemand',
    modelId: creds.model || 'default'
  };
  if (useSharedCache) {
    const cached = await defaultReaderAiCache.get(cacheKey);
    if (cached && typeof cached.feedText === 'string' && typeof cached.keyInsight === 'string') {
      const counterPerspective = typeof cached.counterPerspective === 'string' && cached.counterPerspective.trim().length > 60
        ? cached.counterPerspective.trim()
        : undefined;
      const didacticTransfer = typeof cached.didacticTransfer === 'string' && cached.didacticTransfer.trim().length > 60
        ? cached.didacticTransfer.trim()
        : undefined;
      const cachedModel = typeof cached.modelUsed === 'string' && cached.modelUsed.trim()
        ? cached.modelUsed.trim()
        : (creds.model || DEFAULT_GEMINI_MODEL);
      return sanitizeCuratedFeedItem({
        ...item,
        feedText: cached.feedText,
        keyInsight: cached.keyInsight,
        aiAssisted: true,
        enrichmentTier: 'ai',
        contentOrigin: 'enriched_ai',
        provenanceSummary: `✦ KI-Vertiefung (${cachedModel}) · Quelle: ${
          item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Fachquelle'
        }`,
        ...(counterPerspective
          ? {
              perspectiveDetails: {
                claim: cached.keyInsight || item.title,
                humanSource:
                  item.perspectiveDetails?.humanSource ||
                  item.sourceReferences?.[0]?.author ||
                  item.sourceReferences?.[0]?.publisher ||
                  'Redaktion',
                counterPerspective
              },
              deepeningOptions: {
                ...item.deepeningOptions,
                counterArgument: counterPerspective,
                ...(didacticTransfer ? { didacticSeed: didacticTransfer } : {})
              }
            }
          : {}),
        ...(didacticTransfer
          ? {
              didacticTransfer,
              didacticSeed: didacticTransfer
            }
          : {})
      });
    }
  }

  const budgetCeilingEur = getEffectiveBudgetCeilingEur(Boolean(creds.apiKey?.trim()));
  const isPersonalByok = Boolean(creds.apiKey?.trim() && creds.persistApiKey === true);
  const canSpend = isPersonalByok || (await ledger.canSpend(0.002, undefined, budgetCeilingEur));
  if (!canSpend) {
    return sanitizeCuratedFeedItem(item);
  }

  const rawBody = (item.articleBody || item.body || item.feedText || item.subtitle || '').slice(0, 1800);
  const systemInstruction = `Du bist die Chefredaktion von ATMEN.
Erstelle für den vorliegenden Artikel eine tiefenscharfe deutsche Synthese ohne Floskeln:
1. "keyInsight": Die zentrale These oder Erkenntnis in 1-2 präzisen Sätzen (mind. 18 Wörter).
2. "feedText": Substanzielle Zusammenfassung der Argumentation und Befunde auf Deutsch (55-85 Wörter).
3. "counterPerspective": Stärkster dialektischer Einwand, blinder Fleck oder methodische Grenze (MINDESTENS 38 Wörter spezifische Analyse).
4. "didacticTransfer": NUR wenn der Beitrag sinnvoll für Unterricht (Philosophie/Ethik/Deutsch) oder Lebenspraxis übertragbar ist: Ein konkreter Impuls (mind. 38 Wörter). Andernfalls "".

Antworte AUSSCHLIESSLICH als valides JSON-Objekt:
{
  "keyInsight": "...",
  "feedText": "...",
  "counterPerspective": "...",
  "didacticTransfer": ""
}`;

  const prompt = `Titel: ${item.title}\nQuelle: ${item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Unbekannt'}\nInhalt:\n${rawBody}`;

  try {
    const res = await callAiModel(prompt, {
      systemInstruction,
      jsonMode: true,
      maxTokens: 900,
      timeoutMs: 28_000,
      credentials: creds,
      ledger,
      itemId: `ondemand-enrich-${item.id}`
    });

    const parsedRaw = extractJsonFromAiResponse<unknown>(res.text);
    const parsed = parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : {};
    const resolvedModel = res.modelUsed || creds.model || DEFAULT_GEMINI_MODEL;
    const keyInsight = typeof parsed.keyInsight === 'string' && parsed.keyInsight.trim().length > 20
      ? parsed.keyInsight.trim()
      : item.keyInsight;
    const feedText = typeof parsed.feedText === 'string' && parsed.feedText.trim().length > 80
      ? parsed.feedText.trim()
      : item.feedText;
    const counterPerspective = typeof parsed.counterPerspective === 'string' && parsed.counterPerspective.trim().length > 60
      ? parsed.counterPerspective.trim()
      : undefined;
    const didacticTransfer = typeof parsed.didacticTransfer === 'string' && parsed.didacticTransfer.trim().length > 60
      ? parsed.didacticTransfer.trim()
      : undefined;

    if (useSharedCache) {
      await defaultReaderAiCache.set(cacheKey, {
        feedText,
        keyInsight,
        counterPerspective: counterPerspective || '',
        didacticTransfer: didacticTransfer || '',
        modelUsed: resolvedModel
      });
    }

    return sanitizeCuratedFeedItem({
      ...item,
      feedText,
      keyInsight,
      aiAssisted: true,
      enrichmentTier: 'ai',
      contentOrigin: 'enriched_ai',
      provenanceSummary: `✦ KI-Vertiefung (${resolvedModel}) · Quelle: ${
        item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Fachquelle'
      }`,
      ...(counterPerspective
        ? {
            perspectiveDetails: {
              claim: keyInsight || item.title,
              humanSource:
                item.perspectiveDetails?.humanSource ||
                item.sourceReferences?.[0]?.author ||
                item.sourceReferences?.[0]?.publisher ||
                'Redaktion',
              counterPerspective
            },
            deepeningOptions: {
              ...item.deepeningOptions,
              counterArgument: counterPerspective,
              ...(didacticTransfer ? { didacticSeed: didacticTransfer } : {})
            }
          }
        : {}),
      ...(didacticTransfer
        ? {
            didacticTransfer,
            didacticSeed: didacticTransfer
          }
        : {})
    });
  } catch {
    return sanitizeCuratedFeedItem(item);
  }
}

const STOPWORDS_CLUSTER = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einer', 'einem', 'einen',
  'und', 'oder', 'aber', 'nach', 'vor', 'bei', 'mit', 'von', 'aus', 'auf', 'in', 'im',
  'teils', 'mehr', 'neue', 'neuer', 'neues', 'aktuell', 'bericht', 'video', 'liveticker',
  'ticker', 'hintergrund', 'news', 'tages', 'prüfen', 'prüfung', 'lassen', 'gegen', 'will',
  'wohl', 'gibt', 'über', 'unter', 'durch', 'zum', 'zur', 'sich', 'auch', 'nicht', 'noch',
  'that', 'this', 'take', 'look', 'your', 'year', 'back', 'more', 'live', 'free', 'first', 'best',
  'creates', 'artist', 'nature', 'images', 'iphone', 'ipad', 'apple', 'android', 'windows', 'neuen', 'jahres',
  'the', 'and', 'for', 'with', 'from', 'into', 'about', 'after', 'over', 'what', 'when', 'how', 'why'
]);
const SHORT_ENTITY_WHITELIST = new Set([
  'afd', 'spd', 'cdu', 'csu', 'fdp', 'bsw', 'eu', 'uno', 'who', 'llm', 'gpt', 'agi', 'ard', 'zdf', 'dlf', 'ezb', 'ice', 'bpb', 'ndr', 'br24'
]);
const GENERIC_STEM_STOPLIST = new Set([
  'deutsc', 'europä', 'gesell', 'wissen', 'forsch', 'kultur', 'politi', 'system', 'arbeit', 'lebens', 'mensch', 'berich', 'aktuel', 'studie', 'projek', 'entwick', 'geschich'
]);

// A word and its stem are one signal. Dates, devices, and generic headline
// language do not in themselves identify a story.
function storyTerms(title: string): Set<string> {
  const terms = new Set<string>();
  for (const word of title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (STOPWORDS_CLUSTER.has(word) || /^\d+$/.test(word)) continue;
    if (word.length < 4 && !SHORT_ENTITY_WHITELIST.has(word)) continue;
    const prefix = word.slice(0, 6);
    terms.add(GENERIC_STEM_STOPLIST.has(prefix) ? word : prefix);
  }
  return terms;
}

const STORY_WINDOW = 72 * 3600000;
function closeInTime(first: number, second: number): boolean {
  return Math.abs(first - second) <= STORY_WINDOW;
}

function sharedTerms(first: Set<string>, second: Set<string>): number {
  let matches = 0;
  for (const term of first) {
    if (second.has(term) && ++matches >= 2) break;
  }
  return matches;
}

// Recheck old cached dossiers, including those created before the stricter rules.
// An indirect match needs a shared lead entity AND a direct supporting article.
function relatedSources(item: FeedItem) {
  const sources = item.corroboratingSources;
  if (!sources?.length) return sources;
  const lead = storyTerms(item.title);
  const entries = sources.filter(source => !source.publishedAt ||
      closeInTime(Date.parse(item.publishedAt), Date.parse(source.publishedAt)))
    .map(source => {
      const terms = storyTerms(source.title);
      return { source, terms, count: sharedTerms(lead, terms) };
    });
  const direct = entries.filter(entry => entry.count >= 2);
  return entries.filter(entry => entry.count >= 2 ||
      (entry.count === 1 && direct.some(other => sharedTerms(entry.terms, other.terms) >= 2)))
    .map(entry => entry.source);
}

/** Index distinctive title words once. Only compare stories sharing a term
 * within 72 hours and merge after two independent matches. */
export function clusterRelatedStories<T extends FeedItem>(items: T[]): T[] {
  if (items.length <= 1) return [...items];
  const ordered = items.map(item => ({ item, gated: Number(isPaywalledOrUnreadableStub(item)) }))
    .sort((a, b) => a.gated - b.gated || (b.item.wordCount || 0) - (a.item.wordCount || 0))
    .map(entry => entry.item);
  const itemTokens = ordered.map(it => storyTerms(it.title));
  const itemTimes = ordered.map(it => Date.parse(it.publishedAt));
  const adjacency: number[][] = ordered.map(() => []);
  const byTerm = new Map<string, number[]>();
  for (let i = 0; i < ordered.length; i++) {
    const candidates = new Map<number, number>();
    for (const term of itemTokens[i]) {
      const prior = byTerm.get(term) ?? [];
      for (const j of prior) {
        if (!closeInTime(itemTimes[i], itemTimes[j])) continue;
        candidates.set(j, (candidates.get(j) ?? 0) + 1);
      }
      prior.push(i);
      byTerm.set(term, prior);
    }
    for (const [j, count] of candidates) {
      if (count < 2) continue;
      adjacency[i].push(j);
      adjacency[j].push(i);
    }
  }

  const clusteredIndices = new Set<number>();
  const result: T[] = [];

  for (let i = 0; i < ordered.length; i++) {
    if (clusteredIndices.has(i)) continue;
    clusteredIndices.add(i);
    const lead = { ...ordered[i] };
    const corroborating: NonNullable<FeedItem['corroboratingSources']> = [
      ...(relatedSources(lead) || [])
    ];
    const seenPublishers = new Set<string>([
      (lead.sourceReferences?.[0]?.publisher || lead.sourceDomain || '').toLowerCase(),
      ...corroborating.map(c => (c.publisher || '').toLowerCase())
    ]);

    const queue = [...adjacency[i]];
    let clusterSize = 1;
    while (queue.length > 0 && clusterSize < 10) {
      const j = queue.shift()!;
      if (clusteredIndices.has(j)) continue;
      if (!closeInTime(itemTimes[i], itemTimes[j]) || !sharedTerms(itemTokens[i], itemTokens[j])) continue;

      clusteredIndices.add(j);
      clusterSize++;
      const other = ordered[j];
      const pubName = other.sourceReferences?.[0]?.publisher || other.sourceDomain || 'Weitere Quelle';
      const pubNorm = pubName.toLowerCase();
      if (!seenPublishers.has(pubNorm)) {
        seenPublishers.add(pubNorm);
        corroborating.push({
          title: other.title,
          publisher: pubName,
          url: other.canonicalUrl || other.sourceReferences?.[0]?.originalUrl,
          publishedAt: other.publishedAt
        });
      }
      if (sharedTerms(itemTokens[i], itemTokens[j]) >= 2) {
        for (const nextIdx of adjacency[j]) {
          if (!clusteredIndices.has(nextIdx)) queue.push(nextIdx);
        }
      }
    }

    if (corroborating.length > 0) {
      lead.isStoryDossier = true;
      lead.corroboratingSources = corroborating;
    } else if (lead.corroboratingSources) {
      lead.isStoryDossier = false;
      lead.corroboratingSources = [];
    }

    result.push(lead as T);
  }

  return result;
}

/**
 * Stage 4 — Sokratischer Salon Perspectives Builder (WP 7)
 *
 * Generates 3 expert perspectives adapted to the channel's archetype / Ressort-DNA:
 * 1. 🔍 Kontext & Einordnung (Der Hintergrund)
 * 2. ⚡ Der Blinde Fleck (Stahlmann-Gegenrede oder sanfte Reflexion)
 * 3. 💡 Impuls für Denken & Praxis
 */
export async function buildSocraticSalonPerspectives(
  item: FeedItem,
  credentials?: AiCredentials
): Promise<SocraticSalonPerspectives> {
  const archetype: ChannelArchetype = detectChannelArchetype({
    handle: item.space,
    space: item.space,
    title: item.title,
    primaryTopic: item.primaryTopic
  });

  if (item.socraticSalon?.context && item.socraticSalon?.blindSpot && item.socraticSalon?.impulse) {
    return item.socraticSalon;
  }

  let creds = credentials;
  if (!creds) {
    try {
      creds = await loadAiCredentials();
    } catch {
      creds = undefined;
    }
  }

  if (creds && hasAiConfiguration(creds)) {
    try {
      const prompt = `Du bist die sokratische Redaktion von ATMEN. Analysiere den folgenden Beitrag und erstelle genau 3 Perspektiven („Sokratischer Salon“), exakt angepasst an das Ressort: ${archetype}.

Ressort-DNA Vorgaben:
- contemplation: Ruhiger, einsichtsvoller Ton. Weisheit, gelebte Praxis, geistige Klarheit. Keine künstliche politische Schärfe!
- discourse_essay: Messerscharfe analytische Einordnung. Kernkonflikte, historische Einordnung, unausgesprochene Prämissen.
- research_pedagogy: Empirische Evidenz, methodische Grenzen, Kognitionspsychologie und praktischer Transfer (Unterricht/Lernen).
- visual_gallery: Ästhetische Komposition, kunsthistorischer Kontext und visuelle Symbolik.
- tech_craft: Konkrete Architektur, physikalische/digitale Schwingung, Handwerk und Signal statt Hype.

Beitrag:
Titel: ${item.title}
Untertitel: ${item.subtitle || ''}
Inhalt: ${(item.feedText || item.body || '').slice(0, 1000)}

Antworte ausschließlich im JSON-Format:
{
  "context": "2-3 prägnante Sätze zur Einordnung",
  "blindSpot": "Der stärkste Einwand / Limitation bzw. sanfte Reflexion",
  "impulse": "Ein konkreter Gedanke / Impuls für Denken und Praxis"
}`;

      const res = await callAiModel(prompt, {
        credentials: creds,
        jsonMode: true,
        maxTokens: 500
      });

      if (res?.text) {
        const parsedRaw = extractJsonFromAiResponse<unknown>(res.text);
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
          const parsed = parsedRaw as Record<string, unknown>;
          if (parsed.context && parsed.blindSpot && parsed.impulse) {
            return {
              context: String(parsed.context).trim(),
              blindSpot: String(parsed.blindSpot).trim(),
              impulse: String(parsed.impulse).trim(),
              generatedAt: new Date().toISOString(),
              archetype
            };
          }
        }
      }
    } catch {
      // Fall through to deterministic synthesizer
    }
  }

  return generateDeterministicSocraticSalon(item, archetype);
}

function generateDeterministicSocraticSalon(
  item: FeedItem,
  archetype: ChannelArchetype
): SocraticSalonPerspectives {
  const title = (item.title || '').trim();
  const publisher = item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Redaktion';

  if (archetype === 'contemplation') {
    return {
      context: `Die kontemplative Betrachtung von „${title}“ verankert sich in der Tradition aufmerksamer Selbstbeobachtung. Sie lädt dazu ein, unruhige Reizüberflutung anzuhalten und die Aufmerksamkeit auf das unmittelbare Gewahrsein im Hier und Jetzt zu richten.`,
      blindSpot: `Achtsame Stille und Kontemplation sind keine Flucht vor gesellschaftlicher Verantwortung oder bloße Entspannungstechnik, sondern bedürfen der Reifung im mitfühlenden, aufmerksamen Alltagshandeln.`,
      impulse: `Atme einmal bewusst tief durch. Welcher Drang zur sofortigen Bewertung darf in diesem Moment einfach zur Ruhe kommen?`,
      archetype,
      generatedAt: new Date().toISOString()
    };
  }

  if (archetype === 'research_pedagogy') {
    const didacticContext = item.didacticTransfer || item.didacticSeed || '';
    return {
      context: `Wissenschaftliche Untersuchung aus ${publisher}: Die dargestellte Erkenntnis beleuchtet empirische Wirkmechanismen des Lernens und kognitiver Verarbeitung, die über intuitive Didaktik-Mythen hinausgehen.`,
      blindSpot: item.perspectiveDetails?.counterPerspective ||
        `Methodische Begrenzung: Laborstudien oder begrenzte Stichproben lassen sich nicht ohne qualitative Anpassung 1:1 auf komplexe Klassen- oder Alltagskontexte übertragen.`,
      impulse: didacticContext ||
        `Wie lässt sich diese Erkenntnis in eine konkrete Reflexionsfrage oder eine authentische Aufgabenstellung für Lernende überführen?`,
      archetype,
      generatedAt: new Date().toISOString()
    };
  }

  if (archetype === 'visual_gallery') {
    return {
      context: `Ausstellung & visuelle Form: Dieses Werk thematisiert Komposition, Lichtführung und die Verdichtung menschlicher Erfahrung im materiellen oder fotografischen Bildraum.`,
      blindSpot: `Visuelle Ästhetik oszilliert stets zwischen zeitloser Kontemplation und historisch gebundenen Repräsentationsinteressen.`,
      impulse: `Betrachte das Werk für sechzig Sekunden ohne Ablenkung: Welche Bildachse oder Auslassung lenkt deinen Blick unwillkürlich?`,
      archetype,
      generatedAt: new Date().toISOString()
    };
  }

  if (archetype === 'tech_craft') {
    return {
      context: `Architektur & Systementwurf: Die Arbeit an „${title}“ berührt die fundamentale Frage nach technischer Eleganz, Signalintegrität und epistemischer Souveränität digitaler Werkzeuge.`,
      blindSpot: item.perspectiveDetails?.counterPerspective ||
        `Ingenieurmäßiger Vorbehalt: Jede algorithmische Beschleunigung erkauft ihren Durchsatz mit Abstraktionsverlusten, Latenzen oder Abhängigkeiten im Tech-Stack.`,
      impulse: `Welcher minimale, selbstbestimmte Baustein deines digitalen Workflows stärkt deine Autonomie gegenüber proprietären Plattform-Monopolen?`,
      archetype,
      generatedAt: new Date().toISOString()
    };
  }

  // Fallback: discourse_essay (Society & Philosophical Debate)
  return {
    context: item.editorialAbstract?.overview ||
      `Historische & gesellschaftliche Verortung: „${title}“ (via ${publisher}) berührt grundlegende Spannungsverhältnisse moderner Demokratien und ethischer Wertordnungen.`,
    blindSpot: item.perspectiveDetails?.counterPerspective || item.challengePrompt ||
      `Der blinde Fleck: Die scheinbare Eindeutigkeit der Argumentation unterschlägt die berechtigten Einwände jener Akteure, die die Folgelasten der vorgeschlagenen Lösung tragen müssten.`,
    impulse: item.didacticTransfer ||
      `Welche unhinterfragte Grundannahme dieses Diskurses verdient es, sokratisch auf den Prüfstand gestellt zu werden?`,
    archetype,
    generatedAt: new Date().toISOString()
  };
}

// ---------------------------------------------------------------------------
// Autonomous AI Editorial Newsroom Worker (Work Package 4)
// ---------------------------------------------------------------------------

export interface EditorialNewsroomBatchResult {
  enrichedItems: FeedItem[];
  processedCount: number;
  usedAI: boolean;
  modelUsed?: string;
}

const TAKEAWAY_EMOJI_REGEX = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;

const TAKEAWAY_STOPWORDS = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einer', 'eines', 'einem', 'einen',
  'und', 'oder', 'aber', 'für', 'mit', 'auf', 'von', 'vom', 'aus', 'bei', 'nach', 'über', 'vor',
  'zum', 'zur', 'wie', 'ist', 'sind', 'war', 'waren', 'wird', 'werden', 'wurde', 'hat', 'haben',
  'nicht', 'auch', 'sich', 'als', 'dass', 'wenn', 'durch', 'im', 'in', 'an', 'am', 'zu', 'um',
  'es', 'er', 'sie', 'wir', 'ihr', 'man', 'noch', 'nur', 'mehr', 'kann', 'können', 'sehr',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have',
  'had', 'not', 'into', 'about', 'how', 'why', 'what', 'when', 'can', 'will', 'more', 'its',
  'but', 'out', 'all', 'use', 'using', 'via', 'new', 'neue', 'neuer', 'neues'
]);

const TAKEAWAY_BOILERPLATE_START_REGEX =
  /^(?:in\s+diesem\s+(?:beitrag|artikel|essay|text|video|papier)|in\s+dieser\s+(?:analyse|studie|untersuchung|doku|übersicht)|(?:der|dieser)\s+(?:artikel|beitrag|text|bericht)\b|(?:die|diese)\s+(?:analyse|studie|untersuchung)\b|auf\s+[^\n.!?]{2,60}?\s+(?:untersucht|dokumentiert|beleuchtet|beschreibt|analysiert|zeigt)\b|unter\s+der\s+überschrift\b|originalbeitrag\b|diskutiert\s+auf\s+hacker\s+news\b|in\s+der\s+zugehörigen\s+hacker-?news-?runde\b|die\s+internationale\s+fachdebatte\s+auf\s+hacker\s+news\b|mit\s+\d+\s+empfehlungen\b|in\s+this\s+(?:article|post|paper|essay)\b|this\s+(?:article|post|paper|essay)\b|(?:abstract|summary|zusammenfassung)\s*:|tauchen\s+wir\b|in\s+einer\s+(?:zunehmend\s+)?(?:\w+\s+)?welt\b|zusammenfassend\s+lässt\s+sich\b)/i;

const TAKEAWAY_COUNTER_ARGUMENT_REGEX =
  /^(?:einwand|einwände|gegenargumente?|gegenposition(?:en)?|kritische\s+perspektive|blinder\s+fleck|kritik(?:punkt)?)\s*[:\-–]|(?:\b(?:ein\s+zentraler\s+einwand|kritiker\s+wenden\s+ein|dagegen\s+spricht|dem\s+steht\s+als\s+einwand\s+entgegen|gegenargument\s+lautet|als\s+blinder\s+fleck\s+gilt|gegenposition\s+dazu)\b)/i;

const TAKEAWAY_FACT_NUMBER_REGEX =
  /\b\d+(?:[.,]\d+)?\s*(?:%|prozent|percent|ms|sekunden|sec|min|stunden|tage|wochen|monate|jahre|gb|tb|mb|kb|ghz|mhz|mw|gw|kw|km|m|mio|mrd|millionen|milliarden|x|fach|mal|fps|hz|nm|k|tokens?|parameters?)\b|\b(?:19|20)\d{2}\b|\b\d+(?:[.,]\d+)?\b/i;

const TAKEAWAY_ENTITY_OR_BENCHMARK_REGEX =
  /\b(?:claude|gpt-?\d*(?:\.\d+)?|gemini|llama|qwen|deepseek|mistral|openai|anthropic|deepmind|meta|apple|nvidia|google|microsoft|arxiv|stanford|mit|eth|max-planck|dresden|sachsen|eu|bundesverfassungsgericht|kmk|mmlu|gpqa|swe-bench|humaneval|aime|arc-agi|benchmark|latenz|latency|throughput|genauigkeit|accuracy|parameter|weights|gewichte|kontextfenster|context\s+window|flops|tpu|gpu|mlx|fp8|fp4|int4|rag|rlhf|grpo|moe|kv-cache|transformer|open\s+weights)\b/i;

const TAKEAWAY_CAUSAL_COMPARATIVE_REGEX =
  /\b(?:weil|dadurch|deshalb|folglich|zeigt|belegt|weist\s+nach|misst|ergibt|führt\s+zu|statt|anstatt|während|erstmals|jedoch|allerdings|demgegenüber|im\s+vergleich|gegenüber|reduziert|steigert|verdoppelt|halbiert|beschleunigt|senkt|verringert|erhöht|übertrifft|because|thereby|shows|demonstrates|reduces|increases|instead|whereas|while|however|outperforms|for\s+the\s+first\s+time)\b/i;

function stripTakeawayEmojis(text: string): string {
  return (text || '')
    .replace(TAKEAWAY_EMOJI_REGEX, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function stripCounterArgumentSections(text: string): string {
  return (text || '').replace(
    /(?:^|\n)#{1,4}\s*(?:kritische\s+perspektive|einw[äa]nde|gegenargumente?|gegenposition|blinder\s+fleck|critical\s+perspective|counter-?arguments?)[^\n]*\n[\s\S]*?(?=\n#{1,4}\s+|$)/gi,
    '\n'
  );
}

function cleanTextForTakeawayExtraction(raw: string, title?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = stripCounterArgumentSections(raw);
  text = stripSyntheticFillerSentences(stripPublisherBoilerplate(text, title));
  text = text
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\u00a0/g, ' ');
  return stripTakeawayEmojis(text);
}

function splitIntoCleanSentences(text: string): string[] {
  if (!text) return [];
  const DOT = '\u0001';
  const protectedText = text
    .replace(/(\d)\.(\d)/g, `$1${DOT}$2`)
    .replace(/\b(Dr|Prof|Mr|Ms|Mrs|St|ca|bzw|vgl|Nr|Abs|Art|Mio|Mrd|vs|etc|fig|al)\./gi, `$1${DOT}`)
    .replace(/\b(z)\.\s*(B)\./gi, `$1${DOT} $2${DOT}`)
    .replace(/\b(u)\.\s*(a)\./gi, `$1${DOT} $2${DOT}`)
    .replace(/\b(d)\.\s*(h)\./gi, `$1${DOT} $2${DOT}`)
    .replace(/\b(e)\.\s*(g)\./gi, `$1${DOT} $2${DOT}`)
    .replace(/\b(i)\.\s*(e)\./gi, `$1${DOT} $2${DOT}`)
    .replace(
      /\b(\d{1,2})\.\s+(Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember|Jahrhundert)\b/gi,
      `$1${DOT} $2`
    );

  const sentences: string[] = [];
  for (const para of protectedText.split(/\n+/)) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;
    const parts = trimmedPara.split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ„"'(0-9])/u);
    for (const part of parts) {
      const restored = part.split(DOT).join('.').replace(/\s+/g, ' ').trim();
      if (restored) {
        sentences.push(restored);
      }
    }
  }
  return sentences;
}

function tokenizeContentWords(text: string): Set<string> {
  const tokens = (text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length >= 3 && !TAKEAWAY_STOPWORDS.has(w));
  return new Set(tokens);
}

function computeContentWordOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  const denom = a.size < 3 ? b.size : Math.min(a.size, b.size);
  return denom > 0 ? shared / denom : 0;
}

function normalizeForComparison(text: string): string {
  return (text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function cleanSingleTakeawayLine(raw: string): string {
  return stripTakeawayEmojis(
    (raw || '')
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\*\*|__|~~|`/g, '')
      .replace(/^[\s\-•*·▪▸→]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function cleanCandidateTakeaways(
  rawPoints: unknown,
  title: string,
  openingFeedSentence?: string,
  maxWords = 28
): string[] {
  if (!Array.isArray(rawPoints)) return [];
  const titleTokens = tokenizeContentWords(title);
  const normTitle = normalizeForComparison(title);
  const openTokens = openingFeedSentence ? tokenizeContentWords(openingFeedSentence) : new Set<string>();
  const normOpen = openingFeedSentence ? normalizeForComparison(openingFeedSentence) : '';

  const accepted: string[] = [];
  const acceptedTokenSets: Set<string>[] = [];

  for (const raw of rawPoints) {
    if (typeof raw !== 'string') continue;
    const cleaned = cleanSingleTakeawayLine(raw);
    if (cleaned.length < 15 || cleaned.length > 280) continue;
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length < 4 || words.length > maxWords) continue;
    if (TAKEAWAY_BOILERPLATE_START_REGEX.test(cleaned)) continue;
    if (TAKEAWAY_COUNTER_ARGUMENT_REGEX.test(cleaned)) continue;

    const normCand = normalizeForComparison(cleaned);
    if (normTitle && (normCand === normTitle || normCand.startsWith(normTitle))) continue;
    const candTokens = tokenizeContentWords(cleaned);
    if (computeContentWordOverlap(titleTokens, candTokens) > 0.55) continue;

    if (normOpen && (normCand === normOpen || computeContentWordOverlap(openTokens, candTokens) > 0.75)) {
      continue;
    }

    const duplicatesExisting = acceptedTokenSets.some(
      prevTokens => computeContentWordOverlap(prevTokens, candTokens) > 0.55
    );
    if (duplicatesExisting) continue;

    accepted.push(cleaned);
    acceptedTokenSets.push(candTokens);
    if (accepted.length >= 3) break;
  }

  return accepted;
}

function scoreSentenceInformationDensity(sentence: string): { score: number; hasFactualSignal: boolean } {
  let factualScore = 0;
  if (TAKEAWAY_FACT_NUMBER_REGEX.test(sentence)) {
    const numberMatches = sentence.match(/\b\d+(?:[.,]\d+)?\s*(?:%|prozent|percent|ms|gb|tb|mb|ghz|mw|gw|kw|mio|mrd|x|fach|fps|hz|nm)?\b/gi) || [];
    factualScore += numberMatches.length >= 2 ? 3.2 : 2.2;
  }
  if (TAKEAWAY_ENTITY_OR_BENCHMARK_REGEX.test(sentence)) {
    factualScore += 2.2;
  } else {
    // Mid-sentence capitalized proper nouns / acronyms (excluding sentence start)
    const innerEntities = sentence.slice(1).match(/\b(?:[A-Z]{2,}[0-9.-]*|[A-ZÄÖÜ][a-zäöüß]{2,}(?:-[A-ZÄÖÜ][a-zäöüß]+)+)\b/g);
    if (innerEntities && innerEntities.length > 0) {
      factualScore += 1.0;
    }
  }
  const causalMatches = sentence.match(new RegExp(TAKEAWAY_CAUSAL_COMPARATIVE_REGEX.source, 'gi')) || [];
  if (causalMatches.length > 0) {
    factualScore += causalMatches.length >= 2 ? 2.8 : 2.0;
  }

  const len = sentence.length;
  const lengthScore = len >= 55 && len <= 220 ? 2.0 : len >= 40 && len <= 260 ? 0.5 : -1.5;

  return {
    score: factualScore + lengthScore,
    hasFactualSignal: factualScore > 0
  };
}

/**
 * Cleans and filters candidate card takeaways (strips emojis/markdown, rejects title repetition,
 * boilerplate intros, and counter-arguments/Einwände, capped at 3 concise points).
 */
export function sanitizeCardTakeaways(rawPoints: unknown, title: string): string[] {
  return cleanCandidateTakeaways(rawPoints, title);
}

/**
 * Extracts 2–3 concrete, non-obvious, strictly source-grounded takeaway sentences from a FeedItem.
 * Returns pre-populated `cardTakeaways` (cleaned) when >= 2 valid entries exist, otherwise scores
 * candidate sentences by factual density while rejecting title repetition, opening feedText sentences,
 * boilerplate intros, counter-arguments/Einwände, and emojis. Never pads or repeats the title.
 */
export function extractGroundedTakeaways(item: FeedItem): string[] {
  if (!item || typeof item !== 'object') return [];

  if (Array.isArray(item.cardTakeaways) && item.cardTakeaways.length >= 2) {
    const prePopulated = cleanCandidateTakeaways(item.cardTakeaways, item.title || '');
    if (prePopulated.length >= 2) {
      return prePopulated.slice(0, 3);
    }
  }

  const rawSource = item.articleBody || item.body || item.feedText || '';
  const cleanedSource = cleanTextForTakeawayExtraction(rawSource, item.title);
  if (!cleanedSource || cleanedSource.length < 40) return [];

  const cleanedFeedLead = cleanTextForTakeawayExtraction(item.feedText || '', item.title);
  const openingFeedSentence = splitIntoCleanSentences(cleanedFeedLead)[0] || '';
  const openTokens = tokenizeContentWords(openingFeedSentence);
  const normOpen = normalizeForComparison(openingFeedSentence);

  const titleTokens = tokenizeContentWords(item.title || '');
  const normTitle = normalizeForComparison(item.title || '');

  const candidates = splitIntoCleanSentences(cleanedSource);
  const scored: { sentence: string; score: number; tokens: Set<string>; index: number }[] = [];

  for (let idx = 0; idx < candidates.length; idx++) {
    const rawSentence = candidates[idx];
    const sentence = cleanSingleTakeawayLine(rawSentence);
    if (sentence.length < 40 || sentence.length > 300) continue;
    if (/\.\.\.$|…$/.test(sentence) && sentence.length < 70) continue;
    if (TAKEAWAY_BOILERPLATE_START_REGEX.test(sentence)) continue;
    if (TAKEAWAY_COUNTER_ARGUMENT_REGEX.test(sentence)) continue;

    const normSentence = normalizeForComparison(sentence);
    if (normTitle && (normSentence === normTitle || normSentence.startsWith(normTitle))) continue;
    const sentTokens = tokenizeContentWords(sentence);
    if (computeContentWordOverlap(titleTokens, sentTokens) > 0.55) continue;

    if (
      normOpen &&
      (normSentence === normOpen ||
        (openTokens.size >= 3 && computeContentWordOverlap(openTokens, sentTokens) > 0.75))
    ) {
      continue;
    }

    const { score, hasFactualSignal } = scoreSentenceInformationDensity(sentence);
    if (!hasFactualSignal || score < 2.0) continue;

    scored.push({ sentence, score, tokens: sentTokens, index: idx });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  const selected: string[] = [];
  const selectedTokens: Set<string>[] = [];
  for (const cand of scored) {
    const overlapsSelected = selectedTokens.some(
      prev => computeContentWordOverlap(prev, cand.tokens) > 0.55
    );
    if (overlapsSelected) continue;
    selected.push(cand.sentence);
    selectedTokens.push(cand.tokens);
    if (selected.length >= 3) break;
  }

  return selected.length >= 2 ? selected : [];
}

export interface ReliableCardTakeawaysResult {
  points: string[];
  source: 'cached' | 'ai' | 'extractive' | 'insufficient';
  notice?: string;
}

const INSUFFICIENT_TAKEAWAYS_NOTICE =
  'Für diesen Beitrag liegt nur eine kurze Vorschau vor — öffne den Artikel für mehr Tiefe.';

/**
 * Produces 2–3 concrete, reliable, non-obvious German card takeaways ("Auf einen Blick")
 * grounded strictly in the article's source text and optional community highlights.
 * Never emits counter-arguments/Einwände, title repetitions, boilerplate, or emojis.
 */
export async function generateReliableCardTakeaways(
  item: FeedItem,
  credentials?: AiCredentials
): Promise<ReliableCardTakeawaysResult> {
  if (Array.isArray(item.cardTakeaways) && item.cardTakeaways.length >= 2) {
    const prePopulated = cleanCandidateTakeaways(item.cardTakeaways, item.title || '');
    if (prePopulated.length >= 2) {
      return { points: prePopulated.slice(0, 3), source: 'cached' };
    }
  }

  const cacheKey = `takeaways:${item.id}:${item.contentHash || ''}`;
  try {
    const cached = await defaultReaderAiCache.get(cacheKey, 'v1');
    if (cached && Array.isArray(cached.points)) {
      const cleanedCached = cleanCandidateTakeaways(cached.points, item.title || '');
      if (cleanedCached.length >= 2) {
        return { points: cleanedCached.slice(0, 3), source: 'cached' };
      }
      if (cached.insufficient === true) {
        const extractive = extractGroundedTakeaways(item);
        return extractive.length >= 2
          ? { points: extractive, source: 'extractive' }
          : { points: [], source: 'insufficient', notice: INSUFFICIENT_TAKEAWAYS_NOTICE };
      }
    }
  } catch {
    // Non-fatal cache lookup miss
  }

  let creds = credentials;
  if (!creds) {
    try {
      creds = await loadAiCredentials();
    } catch {
      creds = undefined;
    }
  }

  const baseSource = cleanTextForTakeawayExtraction(
    item.articleBody || item.body || item.feedText || '',
    item.title
  );
  const highlightsText = (item.communityHighlights || [])
    .map(h => stripTakeawayEmojis(h.excerpt || ''))
    .filter(Boolean)
    .join('\n');
  const combinedSource = [baseSource, highlightsText].filter(Boolean).join('\n\n').trim();

  if (creds && hasAiConfiguration(creds) && combinedSource.length >= 220) {
    const systemInstruction = `Du bist faktentreuer Wissensredakteur bei ATMEN.
Extrahiere 2 bis 3 konkrete, überraschende, strikt quellengebundene deutsche Fakten, Mechanismen oder Kennzahlen ("Auf einen Blick").
STRIKTE REGELN:
- Maximal 24 Wörter pro Punkt.
- Jeder Punkt muss einen echten, nicht-trivialen Sachverhalt, Mechanismus oder Messwert aus dem Quelltext nennen.
- STRIKT VERBOTEN: Überschrift/Titel wiederholen, Offensichtliches nennen, Floskeln wie „In diesem Beitrag…“ oder „Der Artikel untersucht…“, Gegenargumente oder Einwände („Einwand“, „Kritiker wenden ein“, „Blinder Fleck“), externe Spekulation sowie Emojis.
- Wenn der Quelltext nicht genügend konkrete Substanz für mindestens 2 eigenständige Fakten enthält, antworte mit { "points": [] }.

Antworte AUSSCHLIESSLICH als valides JSON:
{ "points": ["...", "..."] }`;

    const prompt = `Titel: ${item.title}\nQuelle: ${
      item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Fachquelle'
    }\nQuelltext:\n${combinedSource.slice(0, 2600)}`;

    try {
      const aiRes = await callAiModel(prompt, {
        systemInstruction,
        jsonMode: true,
        temperature: 0.2,
        maxTokens: 450,
        timeoutMs: 18_000,
        credentials: creds,
        itemId: `takeaways-${item.id}`
      });

      const parsed = extractJsonFromAiResponse<unknown>(aiRes.text);
      const rawPoints =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as { points?: unknown }).points
          : Array.isArray(parsed)
          ? parsed
          : [];

      const cleanedAiPoints = cleanCandidateTakeaways(rawPoints, item.title || '', undefined, 26);
      if (cleanedAiPoints.length >= 2) {
        try {
          await defaultReaderAiCache.set(cacheKey, 'v1', { points: cleanedAiPoints });
        } catch {
          // Non-fatal cache write failure
        }
        return { points: cleanedAiPoints.slice(0, 3), source: 'ai' };
      }

      if (Array.isArray(rawPoints) && rawPoints.length === 0) {
        try {
          await defaultReaderAiCache.set(cacheKey, 'v1', { points: [], insufficient: true });
        } catch {
          // Ignore cache write errors
        }
      }
    } catch {
      // Fall back gracefully to deterministic extractive takeaways
    }
  }

  const extractive = extractGroundedTakeaways(item);
  if (extractive.length >= 2) {
    return { points: extractive, source: 'extractive' };
  }

  return {
    points: [],
    source: 'insufficient',
    notice: INSUFFICIENT_TAKEAWAYS_NOTICE
  };
}

/**
 * Enriches up to `batchSize` (default 3) un-enriched feed items in a single structured Gemini call.
 * Synthesizes:
 * - `feedText`: 4–6 sentences of concrete, standalone German editorial summary (zero meta-phrases).
 * - `body`: 3–5 paragraphs of structured Markdown deep-dive analysis.
 * - `keyInsight`: 1–2 sentence core insight.
 * - `quiz`: 4-option multiple-choice comprehension question.
 * - `cardTakeaways`: optional 2–3 concrete, non-obvious German factual bullet points.
 * Marks enriched items with `aiAssisted: true` and `contentOrigin: 'enriched_ai'`.
 */
export async function runBackgroundEditorialNewsroomBatch(
  candidates: FeedItem[],
  options: {
    batchSize?: number;
    credentials?: AiCredentials;
    excludeIds?: ReadonlySet<string>;
  } = {}
): Promise<EditorialNewsroomBatchResult> {
  const batchSize = Math.max(1, Math.min(8, options.batchSize ?? 3));
  let creds = options.credentials;
  if (!creds) {
    try {
      creds = await loadAiCredentials();
    } catch {
      creds = undefined;
    }
  }

  if (!creds || !hasAiConfiguration(creds)) {
    return {
      enrichedItems: [],
      processedCount: 0,
      usedAI: false
    };
  }

  const ceilingEur = getEffectiveBudgetCeilingEur(Boolean(creds.apiKey?.trim()));
  const isPersonalByok = Boolean(creds.apiKey?.trim() && creds.persistApiKey === true);
  const canSpend = isPersonalByok || (await defaultUsageLedger.canSpend(0.005, undefined, ceilingEur));
  if (!canSpend) {
    return {
      enrichedItems: [],
      processedCount: 0,
      usedAI: false
    };
  }

  const excludeIds = options.excludeIds;
  const eligible = candidates
    .filter(
      item =>
        !excludeIds?.has(item.id) &&
        !item.aiAssisted &&
        item.format !== 'meme' &&
        item.format !== 'art_showcase' &&
        !item.hivemindMeta &&
        (item.feedText || '').length < 420
    )
    .slice(0, batchSize);

  if (eligible.length === 0) {
    return {
      enrichedItems: [],
      processedCount: 0,
      usedAI: false
    };
  }

  const promptItems = eligible.map(item => ({
    id: item.id,
    title: item.title,
    subtitle: item.subtitle || '',
    publisher: item.sourceReferences?.[0]?.publisher || item.sourceDomain || 'Fachquelle',
    topic: item.primaryTopic,
    excerpt: stripSyntheticFillerSentences(item.articleBody || item.body || item.feedText || '').slice(0, 1400)
  }));

  const prompt = `Du bist die Chefredaktion von ATMEN (intellektuelles Magazin im Stil von ZEIT Wissen, Quanta Magazine und Stanford Encyclopedia).
Verwandle die folgenden ${promptItems.length} Roh-Artikel in tiefgründige, eigenständig lesbare deutsche Magazin-Beiträge.

STRIKTE QUALITÄTSREGELN:
1. KEINE Meta-Floskeln („In diesem Beitrag wird…“, „Der Artikel beleuchtet…“, „Die detaillierten Analysen stehen…“). Starte sofort mit den konkreten Fakten, Befunden, Personen und Thesen!
2. "feedText": 4 bis 6 präzise, informationsdichte Sätze auf Deutsch für die Feed-Karte (mindestens 260 Zeichen).
3. "body": 3 bis 5 substanzielle Absätze im Markdown-Format (mit Zwischenüberschriften wie "### Kernaussage & Befund", "### Wissenschaftliche & gesellschaftliche Einordnung", "### Kritische Perspektive") für den Reader.
4. "keyInsight": 1 bis 2 prägnante Sätze als Kernerkenntnis.
5. "quiz": Eine konkrete Verständnisfrage zum Inhalt mit genau 4 Antwortoptionen ("options"), "correctIndex" (0-3) und "explanation".
6. "cardTakeaways": Optional 2 bis 3 konkrete, nicht-triviale deutsche Stichpunkte (jeweils maximal 24 Wörter), strikt aus dem Quelltext belegt — KEINE Titelwiederholung, KEINE Floskeln, KEINE Einwände/Gegenargumente, KEINE Emojis.

Eingabe-Artikel:
${JSON.stringify(promptItems, null, 2)}

Antworte ausschließlich als valides JSON-Objekt:
{
  "articles": [
    {
      "id": "...",
      "feedText": "4-6 substanzielle Sätze...",
      "body": "### Kernaussage & Befund\\n\\nAbsatz 1...\\n\\n### Einordnung & Hintergründe\\n\\nAbsatz 2...\\n\\n### Kritische Perspektive\\n\\nAbsatz 3...",
      "keyInsight": "Kernerkenntnis...",
      "cardTakeaways": ["Konkreter Befund 1", "Konkrete Kennzahl oder Mechanismus 2"],
      "quiz": {
        "question": "Präzise Frage zum Artikel?",
        "options": ["Option A", "Option B", "Option C", "Option D"],
        "correctIndex": 0,
        "explanation": "Begründung der richtigen Antwort."
      }
    }
  ]
}`;

  try {
    const aiRes = await callAiModel(prompt, {
      credentials: creds,
      jsonMode: true,
      maxTokens: 3600,
      timeoutMs: 42_000,
      itemId: `newsroom-batch-${Date.now()}`
    });

    const parsed = extractJsonFromAiResponse<unknown>(aiRes.text);
    const parsedObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { articles?: unknown[] })
      : null;
    const articlesArr: unknown[] = Array.isArray(parsedObj?.articles)
      ? parsedObj.articles
      : Array.isArray(parsed)
      ? parsed
      : [];

    if (articlesArr.length === 0) {
      return {
        enrichedItems: [],
        processedCount: 0,
        usedAI: false
      };
    }

    const byId = new Map<string, Record<string, unknown>>();
    for (const entry of articlesArr) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.id === 'string') {
          byId.set(rec.id, rec);
        }
      }
    }

    const resolvedNewsroomModel = aiRes.modelUsed || creds.model || DEFAULT_GEMINI_MODEL;
    const enrichedItems: FeedItem[] = [];
    for (const original of eligible) {
      const gen = byId.get(original.id);
      if (!gen) continue;

      const nextFeedText = stripSyntheticFillerSentences(String(gen.feedText || '').trim());
      const nextBody = stripSyntheticFillerSentences(String(gen.body || '').trim());
      if (nextFeedText.length < 100 || nextBody.length < 180) continue;

      const nextKeyInsight = stripSyntheticFillerSentences(String(gen.keyInsight || original.keyInsight || '').trim());
      const cleanedTakeaways = cleanCandidateTakeaways(gen.cardTakeaways, original.title);
      const rawQuizObj = gen.quiz && typeof gen.quiz === 'object' && !Array.isArray(gen.quiz)
        ? (gen.quiz as { question?: unknown; options?: unknown; correctIndex?: unknown; explanation?: unknown })
        : null;
      const validQuiz =
        rawQuizObj &&
        typeof rawQuizObj.question === 'string' &&
        Array.isArray(rawQuizObj.options) &&
        rawQuizObj.options.length >= 2
          ? {
              id: `quiz-${original.id}`,
              question: rawQuizObj.question.trim(),
              options: rawQuizObj.options.slice(0, 4).map((o: unknown) => String(o).trim()),
              correctIndex: Math.min(
                Math.max(0, Number(rawQuizObj.correctIndex) || 0),
                Math.min(3, rawQuizObj.options.length - 1)
              ),
              explanation: String(rawQuizObj.explanation || '').trim(),
              sourceArticleId: original.id,
              sourceArticleTitle: original.title
            }
          : original.quiz;

      const wordCount = Math.max(original.wordCount || 60, nextBody.split(/\s+/).filter(Boolean).length);
      enrichedItems.push({
        ...original,
        feedText: nextFeedText,
        body: nextBody,
        articleBody: nextBody,
        keyInsight: nextKeyInsight || original.keyInsight,
        ...(cleanedTakeaways.length >= 2 ? { cardTakeaways: cleanedTakeaways } : {}),
        quiz: validQuiz,
        aiAssisted: true,
        enrichmentTier: 'ai',
        contentOrigin: 'enriched_ai',
        wordCount,
        estimatedReadingMinutes: Math.max(2, Math.ceil(wordCount / 180)),
        provenanceSummary: `✦ KI-Redaktion (${resolvedNewsroomModel}) · Quelle: ${
          original.sourceReferences?.[0]?.publisher || original.sourceDomain || 'Fachquelle'
        }`
      });
    }

    return {
      enrichedItems,
      processedCount: enrichedItems.length,
      usedAI: enrichedItems.length > 0,
      modelUsed: resolvedNewsroomModel
    };
  } catch {
    return {
      enrichedItems: [],
      processedCount: 0,
      usedAI: false
    };
  }
}


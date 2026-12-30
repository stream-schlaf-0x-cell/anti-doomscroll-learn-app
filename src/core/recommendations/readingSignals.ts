import type { FeedItem, TopicTag } from '../domain/types';

// Source categories often describe an entire publication. Only count connections
// supported by the actual headline / lead, never by generated follow-up prompts.
const SUBJECTS: readonly [TopicTag, RegExp][] = [
  ['philosophy_ethics', /\b(?:philosoph\w*|ethik|ethics|ethical|urteilskraft|erkenntnistheorie|epistem\w*|moral(?:ity|isch\w*)?|gedankenexperiment\w*|thought experiment\w*|wahrheit|truth|phenomenology|phänomenologie|gerechtigkeit|bewusstsein|consciousness|meaning of life)\b/i],
  ['german_didactics', /\b(?:deutschunterricht|ethikunterricht|unterricht\w*|didaktik|lehrkräfte\w*|schulen?|schul(?:politik|bildung|system|alltag|fach|jahr|recht|entwicklung|buch)\w*|bildungspolitik|abitur|lesekompetenz|literacy|schoolwork|classroom\w*|schools?|pedagogy|teaching)\b/i],
  ['contemplation_mind', /\b(?:buddhis\w*|dharma|zen|achtsamkeit|mindful\w*|meditation\w*|contemplat\w*|kontemplation|mitgefühl|compassion|aufmerksamkeit)\b/i],
  ['sound_synthesis', /\b(?:synthesizers?|synthesiser\w*|klangsynthese|klangkunst|sound design|sound synthesis|electronic music|elektronische[rs]? musik|eurorack|ableton|max for live|field recording\w*|generative music|polyrhythm\w*|modular synth\w*|ambient music|logic pro)\b/i],
  ['ai_apple', /\b(?:apple silicon|iphone|macos)\b/i],
  ['book_mastery', /\b(?:literatur\w*|literary|literature|poetry|roman(?:e|s)?|romanautor\w*|novels?|lyrik|gedicht\w*|fiction|reading of|lesen|reading habits)\b/i],
  ['health_biohacking', /\b(?:schlaf(?:qualität|mangel|rhythmus|störung\w*)?|sleep|circadian|atemübungen|breathwork|atemtechnik|ernährung|nutrition)\b/i],
  ['science_society', /\b(?:neurowissenschaft\w*|neuroscience|psychology|psychologie|kognitions\w*|cognitive science|democra\w*|demokratie\w*|klimawandel|climate change|grundgesetz|verfassungs\w*|mathematics|physik|physics|astronom\w*)\b/i]
];

const AI_SUBJECT = /\b(?:ai|ki|llms?|agentic|chatgpt|openai|deepmind|gemini|claude|anthropic|gpt-\d+|deepseek|mistral|gemma|llama|qwen|machine learning|sprachmodell\w*|language models?|künstlich\w* intelligenz|artificial intelligence)\b/i;
const AI_DEVELOPMENT = /\b(?:model(?:s|l\w*)?|llms?|agent(?:s|ic|en)?|benchmark\w*|open[- ](?:source|weights?)|inference|reasoning|training|fine[- ]?tuning|sprachmodell\w*|multimodal\w*|gpt-\d+)\b/i;
const PRACTICE = /\b(?:unterricht\w*|didaktik|arbeitsblatt|leseförderung|schreib\w*|teaching|classroom|lesson\w*|patch(?:es|ing)?|tutorial\w*|sequenc\w*|max for live|ableton|sound design|field recording|synthesis|synthese|klangsynthese|meditationspraxis|meditation practice|anleitung|exercise\w*|how to)\b/i;
const NOTICE = /^(?:marktbericht\b|interesting links\b|weekly links\b|year[- ]end audit\b|rule change\b|call for (?:papers|applications)\b|what are you doing this week\b|see you in 20\d\d\b)|\b(?:summer programs for|registration is open|jetzt anmelden|important security notice about)\b/i;

export function isRoutineNotice(title: string): boolean {
  return NOTICE.test(title.trim());
}

export function readingSignals(item: FeedItem) {
  const visual = ['meme', 'comic', 'art_showcase', 'youtube_gem'].includes(item.format);
  const textLength = (item.articleBody || item.body || item.feedText || '').trim().length;
  const notice = isRoutineNotice(item.title);
  const substantial = !visual && !notice && item.evidenceTier !== 'metadata_only' &&
    textLength >= 700 && (item.wordCount ?? 0) >= 140;
  const topics: TopicTag[] = [];
  const lead = [item.title, item.subtitle, item.feedText?.slice(0, 320)].join(' ');
  const ai = substantial && AI_SUBJECT.test(lead);
  // A passing mention of a teacher in an essay is not a teaching connection.
  const educationHeadline = /\b(?:teachers?|students?|schüler\w*|lehrer\w*)\b/i.test(item.title);

  if (substantial) {
    for (const [topic, pattern] of SUBJECTS) {
      if (pattern.test(lead) || (topic === 'ai_apple' && ai) ||
          (topic === 'german_didactics' && educationHeadline)) topics.push(topic);
    }
  }
  const practice = substantial && PRACTICE.test(lead) &&
    (item.isTeachingRelated || ['german_didactics', 'sound_synthesis', 'contemplation_mind'].includes(item.primaryTopic));
  const aiDevelopment = ai && AI_DEVELOPMENT.test(lead);
  return { substantial, notice, topics, practice, aiDevelopment };
}

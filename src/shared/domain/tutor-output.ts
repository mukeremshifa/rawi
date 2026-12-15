const CITATION = /(\s?)\[\[([^\]\s]{1,200})\]\]/g;

export type Grounding = 'materials' | 'mixed' | 'general' | 'insufficient' | 'translated';
export type EvidenceVerdict = 'sufficient' | 'partial' | 'absent' | 'conversational';

const STOP = new Set(
  'this that with from have they their them were what when which while would could should about there these those also into than then your some such more most only other because been being does just like make made many much must over very will after before again between through during under where who whom whose'.split(
    ' ',
  ),
);
const words = (text: string) => [
  ...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(w => !STOP.has(w))),
];
/** A crude stem, so `enforced` finds `enforcement`. Enough to compare a sentence with a passage. */
const stem = (word: string) => (word.length > 6 ? word.slice(0, Math.max(5, word.length - 3)) : word);
/** Share of a sentence's content words that a passage mentions. */
export function support(sentence: string, passage: string) {
  const own = words(sentence.replace(CITATION, ' '));
  if (!own.length) return 1;
  const text = passage.toLowerCase();
  return own.filter(w => text.includes(stem(w))).length / own.length;
}

/** The Latin-script words of a sentence, which is what a reply in Arabic quotes from English passages. */
const latinWords = (sentence: string) =>
  (sentence.replace(CITATION, ' ').match(/[A-Za-z][A-Za-z'-]*/g) ?? []).join(' ');

/** A citation stands when its sentence shares at least this much with the cited passage. */
const CITED_SUPPORT = 0.25;
/** A sentence counts as resting on the materials when a passage covers this much of it. */
const SENTENCE_SUPPORT = 0.4;
/** A reply that cites nothing is from the materials when at least this share of its claims rests on them. */
const MATERIALS_SHARE = 0.7;
/**
 * A reply with checked citations is from the materials when more than this share of its claims rests
 * on them and it brings in nothing the passages never name. Its other sentences tie the cited points
 * together or work an example, which word overlap cannot see.
 */
const CITED_SHARE = 0.5;
/** Words that may follow a colon with a capital and are not names. */
const STARTERS = new Set(
  'after also although another anyone because before both each either even every everyone everything finally first hence however instead keep last look many most much neither next nothing notice once only other overall recall remember second since some someone something still such take then there therefore these third those though thus together unless unlike well what whether when where whereas which while why within without'.split(
    ' ',
  ),
);

/**
 * Framing: a sentence that talks to the student about their answer, the session or what comes
 * next, sets up an example, or sums up what the reply already said, rather than stating something
 * new about the subject. Such as "You answered X, which is the wrong term here.", "Here is an
 * example to make it concrete." or "So the two are related, but they are not the same thing."
 */
const FRAMING_START =
  /^\W*(you|your|you're|you've|you'd|i|i'm|i'll|i've|i'd|let's|let me|we|we'll|we're|here is|here's|here are|good|great|nice|well done|exactly|not quite|almost|correct|that's|that is|(that|this) (name|term|word|answer|choice|option)|so|in other words|put simply|to sum up|in short|suppose|imagine|picture|think( of| about)?|for example|for instance|try|consider|tell me|have a go|take a moment)\b/i;
const FRAMING_ABOUT =
  /\b(you (answered|wrote|said|chose|picked|gave|asked|mentioned)|your (answer|question|planner|plan|notes|materials|reading|own words)|(the|this|that) question\b(?! of)|i'll|i've|i will|i have|let's|let me)/i;
/** A sentence saying the reply goes beyond the materials, as the tutor's rules ask before any outside claim. */
const BEYOND =
  /(material|notes|reading|course|source|passage)s?[^.]{0,80}\b(do not|don't|does not|doesn't|did not|didn't)\b[^.]{0,40}\b(cover|say|mention|include|address|discuss|explain|go into)\b|beyond (your|the) (course )?(materials|notes|reading)|not (covered by|in|from) (your|the) (course )?(materials|notes|reading)|outside (of )?(your|the) (course )?(materials|notes|reading)|general knowledge/i;

/** Rawi's own sentences use no em dashes, and some models write them whatever they are told. A comma stands in. */
export const plainDashes = (text: string) => text.replace(/\s*\u2014\s*/g, ', ');

/**
 * Checks a finished reply against the passages it was given. Citations to unknown passages are
 * removed, and so are citations whose sentence the passage does not support. Grounding is
 * worked out here from the retrieval verdict, the checked citations and how many of the reply's
 * claims the passages cover. Framing, such as what the student answered or an example being set
 * up, is no claim. The model is never asked for it.
 *
 * A reply written in another language than its passages cannot be compared word by word. Its
 * citations are checked only against the words it quotes in the passages' language, a sentence
 * that quotes nothing keeps a citation to a real passage, and its grounding says it is a
 * translation of the cited passages rather than claiming they cover it.
 */
export function finishTutorText(
  raw: string,
  passages: { id: string; text: string }[],
  verdict: EvidenceVerdict,
  crossLanguage = false,
) {
  // Older prompts asked for a trailer after the reply. Anything from it onwards is dropped.
  const at = raw.lastIndexOf('@@meta');
  const body = plainDashes(at >= 0 ? raw.slice(0, at) : raw).trim();
  const byId = new Map(passages.map(p => [p.id, p.text]));
  const sentences = body.split(/(?<=[.!?])\s+|\n+/).filter(s => s.trim());
  const citations: string[] = [];
  let dropped = 0,
    unsupported = 0;
  const kept = sentences.map(sentence =>
    sentence.replace(CITATION, (_match, space: string, id: string) => {
      const passage = byId.get(id);
      if (passage === undefined) {
        dropped++;
        return '';
      }
      const compared = crossLanguage ? latinWords(sentence) : sentence;
      if (compared.trim() && support(compared, passage) < CITED_SUPPORT) {
        unsupported++;
        return '';
      }
      if (!citations.includes(id)) citations.push(id);
      return `${space}[[${id}]]`;
    }),
  );
  let text = body;
  // Rebuild in place so the reply keeps its own line breaks.
  // A function replacement, so `$$` in a formula is kept as written and never read as a pattern.
  sentences.forEach((s, i) => {
    text = text.replace(s, () => kept[i]!);
  });

  // Statements are sentences of six words or more that are not questions to the student. The share
  // the passages cover says whether the reply used them at all.
  const statements = sentences.filter(s => !s.trim().endsWith('?') && s.split(/\s+/).length >= 6);
  const used = statements.filter(s => passages.some(p => support(s, p.text) >= SENTENCE_SUPPORT)).length;
  const usedShare = statements.length ? used / statements.length : 0;

  // Claims are statements with three content words or more that say something about the subject:
  // not framing. A claim rests on the materials when it keeps a checked citation, or when a passage
  // covers enough of its words and it names nothing the passages never mention.
  const claims = sentences.flatMap((s, i) =>
    !s.trim().endsWith('?') &&
    s.split(/\s+/).length >= 6 &&
    words(s.replace(CITATION, ' ')).length >= 3 &&
    !FRAMING_START.test(s) &&
    !FRAMING_ABOUT.test(s)
      ? [i]
      : [],
  );
  // A name no passage mentions, such as a thinker the materials never discuss, is something the reply
  // brings from outside however many of its other words the passages share.
  // Only inside a sentence: a capital that starts one is no sign of a name. Names are compared by
  // stem, as support compares words, so the Canaries match a passage on the Canary Islands.
  const names = (s: string) =>
    (s.replace(CITATION, ' ').match(/(?<=[\p{L}\p{N},;:)]\s+)\p{Lu}\p{Ll}{3,}/gu) ?? []).filter(
      n =>
        !STOP.has(n.toLowerCase()) &&
        !STARTERS.has(n.toLowerCase()) &&
        !passages.some(p => p.text.toLowerCase().includes(stem(n.toLowerCase()))),
    );
  const cites = (t: string | undefined) => !!t && /\[\[[^\]\s]+\]\]/.test(t);
  // A citation written after the full stop, on its own, belongs to the sentence before it.
  const cited = (i: number) => cites(kept[i]) || (cites(kept[i + 1]) && !kept[i + 1]!.replace(CITATION, '').trim());
  const outside = claims.some(i => !cited(i) && names(sentences[i]!).length > 0);
  const rests = (i: number) =>
    cited(i) ||
    (!names(sentences[i]!).length && passages.some(p => support(sentences[i]!, p.text) >= SENTENCE_SUPPORT));
  const covered = claims.filter(rests).length;
  const share = claims.length ? covered / claims.length : citations.length ? 1 : 0;
  // A reply that says part of it goes beyond the materials, and states something they do not cover,
  // is partly beyond them however much of the rest they cover.
  const flagged = covered < claims.length && sentences.some(s => BEYOND.test(s));
  const fromMaterials =
    !flagged &&
    !outside &&
    (citations.length ? share > CITED_SHARE : verdict === 'sufficient' && share >= MATERIALS_SHARE);
  // Retrieval can find nothing for the question while the reply still rests on the session's
  // anchor passages. Kept citations or a real share of covered statements outweigh that verdict.
  const usedPassages = citations.length > 0 || usedShare >= 0.3;
  const grounding: Grounding | undefined =
    verdict === 'absent' && !usedPassages
      ? 'insufficient'
      : verdict === 'conversational'
        ? undefined
        : crossLanguage
          ? 'translated'
          : fromMaterials
            ? 'materials'
            : usedPassages || verdict === 'partial'
              ? 'mixed'
              : 'general';
  // The label above the reply already says it goes beyond the materials. A short uncited sentence
  // that only says so again, such as "This is general knowledge, not from your notes.", is dropped.
  // Models keep adding one whatever the prompt asks.
  if (grounding === 'general' || grounding === 'mixed')
    sentences.forEach((s, i) => {
      if (!cites(kept[i]) && s.split(/\s+/).length <= 20 && SOURCE_NOTE.test(s.trim()) && BEYOND.test(s))
        text = text.replace(kept[i]!, () => '');
    });
  return {
    text: text
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim(),
    citations,
    dropped,
    unsupported,
    grounding,
    supportedShare: share,
  };
}

/** A sentence about where the reply comes from rather than about the subject. */
const SOURCE_NOTE = new RegExp(
  "^\\W*(?:note:|please note|this|that|these|the above|the rest|the remainder|your (?:course )?(?:notes|materials|reading)|the (?:notes|materials|reading)|it (?:is|comes|draws|relies)|i(?:'m| am) (?:drawing|going|relying))\\b",
  'i',
);

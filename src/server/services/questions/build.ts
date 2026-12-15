import type { Difficulty, QuestionFormat } from '../../../shared/domain/types';
import type { FactKind } from '../knowledge/types';
import { blankForm } from '../../../shared/domain/marking';

/**
 * Questions built by code from a section's facts. No model is called: a cloze blanks a term the
 * fact states, matching pairs terms with their definitions, ordering uses steps in the order the
 * material gives them, and multiple choice on a definition or a number draws its wrong answers
 * from sibling facts of the same kind. Each builder returns nothing when the facts cannot support
 * a fair question.
 */
export interface Fact {
  id: string;
  sectionId: string;
  materialId: string;
  kind: FactKind;
  subject: string;
  text: string;
  value: number | null;
  unit: string | null;
  items: string[] | null;
  blockIds: string[];
  confidence: number;
}
/** What a section says about itself, for choosing and hinting blanks. */
export interface About {
  heading?: string | null;
  summary?: string | null;
}
export interface Built {
  format: QuestionFormat;
  difficulty: Difficulty;
  factIds: string[];
  blockIds: string[];
  prompt: string;
  explanation: string;
  answer?: string;
  options?: string[];
  correctIndices?: number[];
  pairs?: { left: string; right: string }[];
  sequence?: string[];
  template?: string;
  blanks?: string[][];
  /** A clue that names no answer, such as what a blanked term means or where it is taught. */
  hint?: string;
}

/** Facts code may build from. A lower bar would put an unsure reading in front of a student as fact. */
const SURE = 0.7;
const normal = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const clip = (text: string, chars: number) =>
  text.length <= chars
    ? text
    : `${text.slice(0, text.lastIndexOf(' ', chars) > chars / 2 ? text.lastIndexOf(' ', chars) : chars).trim()}…`;
/** A text as a sentence: one closing stop, also after a closing quote or bracket, as in `price."`. */
const sentence = (text: string) => {
  const t = text.trim().replace(/\s+/g, ' ');
  return /[.!?]["'”’)\]]*$/.test(t) ? t : `${t}.`;
};
/**
 * Raises the first letter, for a text that opens a sentence or stands alone as an option. A word
 * cased on purpose, such as "pH" or "iPhone", and a lone letter other than "a", such as a
 * variable, are left as written.
 */
export const capital = (text: string) => {
  const t = text.trimStart();
  const first = /^\S+/.exec(t)?.[0] ?? '';
  const word = first.replace(/[^\p{L}\p{N}'’-]/gu, '');
  if (!/^\p{Ll}/u.test(word) || /\p{Lu}/u.test(word) || (word.length === 1 && word !== 'a')) return t;
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OPENERS = new Set(
  'the a an this that these those it its in on of for to by as at when what which how'.split(' '),
);
/**
 * Lowers the first letter so a phrase can follow a prompt, unless it opens with an acronym
 * ("ANNs", "GDP") or a proper noun. A proper noun is a word the context also capitalises
 * mid-sentence, or one followed by another capitalised word ("New Spain"). Articles and other
 * openers are never one, so "The Encomienda system" still lowers.
 */
const lower = (text: string, context = text) => {
  const [first = '', second = ''] = text.trim().split(/\s+/);
  const word = first.replace(/[^\p{L}\p{N}'-]/gu, '');
  if (OPENERS.has(word.toLowerCase())) return text.charAt(0).toLowerCase() + text.slice(1);
  const proper =
    /[\p{Lu}\p{N}]/u.test(word.slice(1)) ||
    /^\p{Lu}\p{Ll}/u.test(second) ||
    (word.length > 1 && /^\p{Lu}/u.test(word) && new RegExp(`[^.!?:\\s]\\s+${escape(word)}\\b`, 'u').test(context));
  return proper ? text : text.charAt(0).toLowerCase() + text.slice(1);
};
/**
 * A definition split at its verb: "The standard error is the spread of…" gives the verb `is` and
 * the rest "the spread of…". The verb is null when the text does not open with its term. Null when
 * the rest still names the term, since asking for it would give it away.
 */
const definitionParts = (f: Fact) => {
  const m = new RegExp(
    `^(?:(the|a|an)\\s+)?${escape(f.subject)}\\s*(?:\\([^)]*\\)\\s*)?(is defined as|refers to|is|are|means|describes)\\s+`,
    'i',
  ).exec(f.text.trim());
  const rest = m ? f.text.trim().slice(m[0].length) : f.text.trim();
  if (rest.length < 12 || ` ${normal(rest)} `.includes(` ${normal(f.subject)} `)) return null;
  return { article: m?.[1]?.toLowerCase() ?? null, verb: m?.[2]?.toLowerCase() ?? null, rest };
};
/** What a definition says without its term: "The standard error is the spread of…" gives "the spread of…". */
const meaning = (f: Fact) => definitionParts(f)?.rest ?? null;

/**
 * A term as it reads inside a sentence. Facts keep the case of the sentence they came from, so
 * "Total revenue" opening one sentence and "equilibrium" inside another would otherwise sit side
 * by side. The case is lowered unless the term is a name or an acronym, judged against the
 * material's own sentences.
 */
const termOf = (f: Fact, context: string) => lower(f.subject.trim(), context);
/** A term opening a sentence, or standing alone as an option or one side of a pair. */
const Term = (f: Fact, context: string) => capital(termOf(f, context));
/** The facts' sentences, ended so a term opening one never reads as capitalised mid-sentence. */
const contextOf = (facts: Fact[]) => facts.map(f => sentence(f.text)).join(' ');
/** Words that open a noun phrase, so a definition that starts with one reads after "means". */
const PHRASE = /^(?:the|a|an|any|each|every|one|two|how|what|whether|when|where)\b/i;
/**
 * A definition as one sentence that names its term: "Total revenue is the price times the
 * quantity sold." A definition the material gives without its term, such as "The amount sellers
 * are willing and able to sell at a given price", reads "Quantity supplied means the amount…".
 */
function defines(f: Fact, context: string) {
  const parts = definitionParts(f);
  if (!parts) return capital(sentence(f.text));
  const rest = lower(sentence(parts.rest), f.text);
  if (parts.verb)
    return `${parts.article ? capital(`${parts.article} ${termOf(f, context)}`) : Term(f, context)} ${parts.verb} ${rest}`;
  return PHRASE.test(parts.rest) ? `${Term(f, context)} means ${rest}` : `${Term(f, context)}: ${rest}`;
}

/** A unit as written after a number. A pure number, such as an elasticity, has none. */
function unitOf(f: Fact) {
  const unit = (f.unit ?? '').replace(/\([^)]*\)/g, '').trim();
  return /^(?:dimensionless|unitless|none|n\/?a|ratio|number|index|coefficient|elasticity|value|score)?$/i.test(unit)
    ? ''
    : unit;
}
/** A number with its unit, such as "240 pounds" or "25%", or the number alone. */
const withUnit = (shown: string, unit: string) => (!unit ? shown : unit === '%' ? `${shown}%` : `${shown} ${unit}`);
/**
 * Where a number fact's text states its value, as the material writes it. A number inside an
 * equation, such as the 20 in "Qs = 20 + 2P", is not the value stated, and neither is one followed
 * by another unit, such as the 2 in "2 pounds" for an elasticity.
 */
function writtenValue(f: Fact) {
  if (f.value === null) return null;
  const unit = unitOf(f);
  const stem = (w: string) => normal(w).split(' ')[0]?.replace(/s$/, '') ?? '';
  for (const m of f.text.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
    if (Number(m[0].replace(/,/g, '')) !== f.value) continue;
    const before = f.text.slice(0, m.index).trimEnd();
    const after = f.text.slice(m.index! + m[0].length).trimStart();
    if (/[=+×*/÷^<>]$/.test(before) || /^[=+×*/÷^<>]/.test(after)) continue;
    const money = /[£$€¥]$/.test(before);
    // For a pure number, a plural word after it, such as "pounds" or "loaves", is another unit.
    const next = /^\p{L}+/u.exec(after)?.[0] ?? '';
    const counted = /s$/i.test(next) && !/^(?:is|was|has|as|this|its|thus|across|plus|minus)$/i.test(next);
    if (
      unit === '%'
        ? !/^(?:%|per ?cent)/i.test(after)
        : unit
          ? !money && stem(after) !== stem(unit)
          : money || /^%/.test(after) || counted
    )
      continue;
    return m;
  }
  return null;
}
/**
 * A number fact as a sentence that gives the value. A text that states it is used as written. A
 * text that only describes the quantity, such as "The estimated short-run price elasticity of
 * demand for petrol, classed as inelastic", is finished with the value.
 */
function statesNumber(f: Fact, shown: string, context: string) {
  if (writtenValue(f)) return capital(sentence(f.text));
  const body = f.text.trim().replace(/[.!?]+$/, '');
  if (/^(?:the|a|an|this|its|their)\s/i.test(body) && !/\b(?:is|are|was|were|has|have|had)\b/i.test(body))
    return `${capital(body)}${body.includes(',') ? ',' : ''} is ${shown}.`;
  const phrase = lower(f.subject.trim().replace(/[.?!]+$/, ''), context);
  const article = DETERMINERS.has(phrase.split(/\s+/)[0]!.toLowerCase()) ? '' : 'the ';
  return `${capital(`${article}${phrase}`)} is ${shown}. ${capital(sentence(f.text))}`;
}
/** A sentence, unless it was clipped short. */
const ending = (text: string) => (text.endsWith('…') ? text : sentence(text));
/** A phrase as the end of a question: no closing full stop, and a question mark. */
const asked = (text: string) => `${text.trim().replace(/[.!?:]+$/, '')}?`;
/** Whether a term appears in a text as whole words, ignoring case. */
const mentions = (text: string, term: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escape(term)}(?![\\p{L}\\p{N}])`, 'iu').test(text);

/** Words that carry no meaning of their own when two definitions are compared. */
const FILLER = new Set(
  'the and for are but not does did have were its was one has can may all any into from with that this these those which while such each other than then also only more most less very what when where whose there their them they used uses using usually often commonly typically called known'.split(
    ' ',
  ),
);
/** Content words, crudely stemmed, so `reduces` meets `reducing`. */
const words = (text: string) =>
  new Set(
    (normal(text).match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter(w => w.length >= 3 && !FILLER.has(w))
      .map(w => (w.length > 5 ? w.slice(0, 5) : w.replace(/s$/, ''))),
  );
/** Initials of a multiword name, so "Convolutional Neural Network" gives `cnn`. */
const initials = (text: string) => {
  const w = normal(text.replace(/\([^)]*\)/g, ''))
    .split(' ')
    .filter(Boolean);
  return w.length >= 2 ? w.map(x => x[0]).join('') : '';
};
/** A term's names: itself, what it puts in brackets, and the bracketed name's initials. */
const names = (subject: string) => {
  const inner = /\(([^)]+)\)/.exec(subject)?.[1];
  return new Set(
    [normal(subject.replace(/\([^)]*\)/g, '')), ...(inner ? [normal(inner)] : []), initials(subject)].filter(Boolean),
  );
};

/**
 * Whether two terms are one term under two names: one name contains or abbreviates the other
 * (`pooling`, `pooling layers`, `CNN`), or one is defined as nothing but the other's name, as in
 * "s is the sample standard deviation".
 */
function alias(p: Fact, q: Fact) {
  const a = names(p.subject),
    b = names(q.subject);
  for (const x of a)
    for (const y of b) if (x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `)) return true;
  const within = (f: Fact, name: string) => {
    const m = words(meaning(f) ?? ''),
      n = words(name);
    return m.size > 0 && [...m].every(w => n.has(w));
  };
  return within(p, q.subject) || within(q, p.subject);
}

/**
 * Whether a sibling term could also answer "which term means" for the key, which would make two
 * options right: an alias, or a definition that says most of what the key's says. Code cannot see
 * a synonym worded differently, such as "a fixed value that does not change" beside "a fixed
 * number that does not move".
 */
function overlaps(key: Fact, other: Fact) {
  if (alias(key, other)) return true;
  const x = words(meaning(key) ?? key.text),
    y = words(meaning(other) ?? other.text);
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared >= 2 && shared / Math.max(1, Math.min(x.size, y.size)) >= 0.6;
}

/** A stable order that does not put the key first, from the question's own text. */
function placeKey<T>(key: T, others: T[], seed: string) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const at = h % (others.length + 1);
  return { options: [...others.slice(0, at), key, ...others.slice(at)], index: at };
}

export function flashcards(facts: Fact[], siblings: Fact[] = []): Built[] {
  const prose = contextOf([...facts, ...siblings]);
  return facts
    .filter(f => f.confidence >= SURE && (f.kind === 'definition' || f.kind === 'formula'))
    .map(f => ({
      format: 'flashcard',
      difficulty: 'recall',
      factIds: [f.id],
      blockIds: f.blockIds,
      prompt:
        f.kind === 'definition'
          ? `What is meant by ${termOf(f, prose)}?`
          : `What is the formula for ${lower(f.subject, f.text)}?`,
      answer: f.kind === 'definition' ? capital(sentence(f.text)) : `$${f.text}$`,
      explanation: f.kind === 'definition' ? defines(f, prose) : `${Term(f, prose)}: $${f.text}$`,
    }));
}

/**
 * A cloze blanks one thing the fact itself states: the term a definition defines, a number as the
 * material writes it, or a key term of the section that appears in a fact. A key term is blanked
 * only when the material defines it, the section's heading or summary names it, or more than one
 * fact states it, and never where it is possessive or part of a longer word, so a word the digest happened to list, such as "stopgap",
 * is not asked for. The explanation adds what the
 * material says beside the sentence: the term's definition, or another fact on the same thing. The
 * hint gives that definition, or the section the term belongs to, before the term's shape.
 */
export function clozes(facts: Fact[], keyTerms: string[], siblings: Fact[] = [], section: About = {}): Built[] {
  const heading = section.heading ?? '';
  const out: Built[] = [];
  const sure = facts.filter(f => f.confidence >= SURE);
  const material = [...sure, ...siblings.filter(g => g.confidence >= SURE)];
  const prose = contextOf([...facts, ...siblings]);
  const where = heading.trim() ? `It comes from the section "${heading.trim()}".` : undefined;
  // The summary's opening sentence, for when the material gives nothing else beside a fact. It is
  // left out when it says much the same as the fact.
  const gist = (section.summary ?? '').trim().split(/(?<=[.!?])\s+/)[0] ?? '';
  const context = (f: Fact) => {
    const x = words(gist),
      y = words(f.text);
    let shared = 0;
    for (const w of x) if (y.has(w)) shared++;
    return gist.length >= 20 && shared / Math.max(1, x.size) < 0.6 ? sentence(gist) : null;
  };
  /** Another fact of this section on the same thing, to say beside the one asked about. */
  const beside = (f: Fact, about: (g: Fact) => boolean) => sure.find(g => g.id !== f.id && about(g));
  const definitionOf = (term: string) =>
    [...sure, ...siblings].find(
      g => g.kind === 'definition' && g.confidence >= SURE && normal(g.subject) === normal(term) && meaning(g),
    );
  for (const f of sure) {
    if (f.kind === 'definition') {
      const parts = definitionParts(f);
      if (!parts) continue;
      const also = beside(f, g => g.kind !== 'definition' && mentions(g.text, f.subject));
      // The blank takes the definition's own verb, or "means" when the material gives the meaning
      // alone, so the stem reads as a sentence: "___ is the price times the quantity sold."
      const verb = parts.verb ?? (PHRASE.test(parts.rest) ? 'means' : null);
      const article = parts.verb ? parts.article : null;
      out.push({
        format: 'cloze',
        difficulty: 'recall',
        factIds: [f.id],
        blockIds: f.blockIds,
        prompt: 'Fill in the term.',
        template: `${article ? `${capital(article)} ___` : '___'}${verb ? ` ${verb} ` : ': '}${lower(sentence(parts.rest), f.text)}`,
        blanks: [distinctAnswers([article ? termOf(f, prose) : Term(f, prose), f.subject])],
        explanation: [defines(f, prose), also ? capital(sentence(also.text)) : context(f)].filter(Boolean).join(' '),
        hint: where,
      });
    } else if (f.kind === 'number' && f.value !== null) {
      const written = writtenValue(f);
      if (!written) continue;
      // Beside a number goes another figure on the same measure, so the explanation gives a comparison.
      const unit = normal(f.unit ?? '');
      const also = beside(
        f,
        g => g.kind === 'number' && g.value !== null && g.value !== f.value && !!unit && normal(g.unit ?? '') === unit,
      );
      out.push({
        format: 'cloze',
        difficulty: 'recall',
        factIds: [f.id],
        blockIds: f.blockIds,
        prompt: 'Fill in the number.',
        template: sentence(f.text.slice(0, written.index) + '___' + f.text.slice(written.index! + written[0].length)),
        blanks: [distinctAnswers([written[0], String(f.value)])],
        explanation: [
          capital(sentence(f.text)),
          also
            ? `The section also gives: ${lower(statesNumber(also, withUnit(formatNumber(also.value!, also.value!), unitOf(also)), prose), also.text)}`
            : context(f),
        ]
          .filter(Boolean)
          .join(' '),
        hint: where,
      });
    } else if (f.kind === 'fact') {
      const term = keyTerms
        .filter(
          t =>
            t.length >= 4 &&
            mentions(f.text, t) &&
            !new RegExp(`(?<![\\p{L}\\p{N}])${escape(t)}(?:'s|’s|-\\p{L})`, 'iu').test(f.text) &&
            (definitionOf(t) ||
              mentions(`${heading} ${section.summary ?? ''}`, t) ||
              material.filter(g => mentions(g.text, t)).length >= 2),
        )
        .sort((a, b) => b.length - a.length)[0];
      if (!term) continue;
      const at = new RegExp(`(?<![\\p{L}\\p{N}])${escape(term)}(?![\\p{L}\\p{N}])`, 'iu').exec(f.text)!;
      const defined = definitionOf(term);
      const also = defined ? null : beside(f, g => mentions(g.text, term));
      const parts = defined && definitionParts(defined);
      out.push({
        format: 'cloze',
        difficulty: 'recall',
        factIds: [f.id],
        blockIds: f.blockIds,
        prompt: 'Fill in the missing term.',
        template: sentence(f.text.slice(0, at.index) + '___' + f.text.slice(at.index + at[0].length)),
        blanks: [distinctAnswers([at[0], term])],
        explanation: [
          capital(sentence(f.text)),
          defined ? defines(defined, prose) : also ? capital(sentence(also.text)) : context(f),
        ]
          .filter(Boolean)
          .join(' '),
        hint: parts
          ? `It ${parts.verb === 'describes' || parts.verb === 'refers to' ? parts.verb : 'means'} ${lower(ending(clip(parts.rest, 160)), defined.text)}`
          : where,
      });
    }
  }
  return out;
}

/** Terms matched to what they mean, three to five at a time, from one section and then its neighbours. */
export function matchings(own: Fact[], nearby: Fact[]): Built[] {
  const pool = [...own, ...nearby].filter(f => f.kind === 'definition' && f.confidence >= SURE && meaning(f));
  const seen = new Set<string>(),
    unique: Fact[] = [];
  for (const f of pool) {
    const k = normal(f.subject);
    if (k && !seen.has(k)) {
      seen.add(k);
      unique.push(f);
    }
  }
  const out: Built[] = [];
  const prose = contextOf([...own, ...nearby]);
  // Each group holds at least one of this section's own terms.
  for (let start = 0; start < unique.length; start += 5) {
    let group = unique.slice(start, start + 5);
    if (group.length < 3) group = unique.slice(Math.max(0, unique.length - 3));
    if (group.length < 3 || !group.some(f => own.includes(f))) break;
    const rights = group.map(f => capital(clip(meaning(f)!, 140)));
    if (new Set(rights.map(normal)).size !== rights.length) continue;
    out.push({
      format: 'matching',
      difficulty: 'recall',
      factIds: group.map(f => f.id),
      blockIds: [...new Set(group.flatMap(f => f.blockIds))],
      prompt: 'Match each term to its meaning.',
      pairs: group.map((f, i) => ({ left: Term(f, prose), right: rights[i]! })),
      // One definition a line, each naming its term once.
      explanation: group.map(f => `- ${defines(f, prose)}`).join('\n'),
    });
    if (start + 5 >= unique.length) break;
  }
  return out;
}

/** Steps in the order the material gives them. */
export function orderings(facts: Fact[]): Built[] {
  return facts
    .filter(
      f =>
        f.kind === 'steps' &&
        f.confidence >= SURE &&
        f.items &&
        f.items.length >= 3 &&
        f.items.length <= 8 &&
        new Set(f.items.map(normal)).size === f.items.length,
    )
    .map(f => ({
      format: 'ordering',
      difficulty: 'reasoning',
      factIds: [f.id],
      blockIds: f.blockIds,
      prompt: `Put the steps of ${lower(f.subject, f.text)} in order.`,
      sequence: f.items!.map(i => clip(i, 200)),
      explanation: f.items!.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    }));
}

const formatNumber = (n: number, like: number) => {
  const decimals = (String(like).split('.')[1] ?? '').length;
  const year = Number.isInteger(like) && like >= 1000 && like <= 2100;
  return year
    ? String(Math.round(n))
    : n.toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
};
/** Wrong values near a number: years a few decades off, other quantities scaled. */
function nearby(value: number) {
  if (Number.isInteger(value) && value >= 1000 && value <= 2100)
    return [value - 25, value + 25, value + 50].filter(v => v !== value);
  return [value * 0.5, value * 1.5, value * 2]
    .map(v => (Number.isInteger(value) ? Math.round(v) : Math.round(v * 100) / 100))
    .filter(v => v !== value);
}

/**
 * "Which term describes the membrane as…?" when the material says the term describes it, "Which
 * term refers to…?" when it says that, and "Which term means…?" otherwise.
 */
function definitionStem(f: Fact) {
  const { verb, rest } = definitionParts(f)!;
  const asks = verb === 'describes' || verb === 'refers to' ? verb : 'means';
  return `Which term ${asks} ${asked(lower(rest, f.text))}`;
}

/** Words that open a noun phrase already, so no article goes before them. */
const DETERMINERS = new Set('the a an this that these those its their his her each every one'.split(' '));
/**
 * The question for a number, from what the fact counts. A count names its unit first ("bales of
 * cotton landed at Port Calloway in 1760") and is asked "How many…?" when a verb follows, or "What
 * is the number of…?". Anything else is a quantity and is asked "What is the…?".
 */
function numberStem(f: Fact) {
  const subject = f.subject.trim().replace(/[.?!]+$/, '');
  const unit = normal(f.unit ?? '');
  if (unit && ` ${normal(subject)} `.startsWith(` ${unit} `)) {
    // "bales of cotton landed at Port Calloway" reads as a question after "how many", but
    // "tenants surveyed" needs "were", which code cannot tell, so it is asked as a number of.
    const after = normal(subject).slice(unit.length).trim();
    return /^(?:of [\p{L} ]+? )?\p{L}+ed (?:at|in|on|into|from|to|by|during|between|over|per)\b/u.test(after)
      ? `According to the material, how many ${asked(lower(subject, f.text))}`
      : `According to the material, what is the number of ${asked(lower(subject, f.text))}`;
  }
  const first = subject.split(/\s+/)[0]!.toLowerCase();
  const phrase = lower(subject, f.text);
  const article = DETERMINERS.has(first) || phrase.charAt(0) !== phrase.charAt(0).toLowerCase() ? '' : 'the ';
  return `According to the material, what is ${article}${asked(phrase)}`;
}

/**
 * Multiple choice that needs no model. A definition is asked as "which term means", with sibling
 * terms as the wrong answers. A number is asked for its value, with sibling values of the same
 * unit, or near values when there are too few.
 */
export function choices(own: Fact[], siblings: Fact[]): Built[] {
  const out: Built[] = [];
  const prose = contextOf([...own, ...siblings]);
  for (const f of own.filter(f => f.confidence >= SURE)) {
    if (f.kind === 'definition') {
      const rest = meaning(f);
      if (!rest) continue;
      // Wrong answers are sibling terms read as surely as the key that cannot also fit, and no
      // two of them are one term.
      const picked: Fact[] = [];
      for (const s of [...siblings, ...own]) {
        if (picked.length >= 3) break;
        if (
          s.kind !== 'definition' ||
          s.confidence < SURE ||
          s.id === f.id ||
          overlaps(f, s) ||
          picked.some(p => alias(p, s))
        )
          continue;
        picked.push(s);
      }
      if (picked.length < 3) continue;
      // Options are terms standing alone, so each opens with a capital, as written ones do.
      const { options, index } = placeKey(
        Term(f, prose),
        picked.map(s => Term(s, prose)),
        f.id,
      );
      out.push({
        format: 'multiple-choice',
        difficulty: 'recall',
        factIds: [f.id],
        blockIds: f.blockIds,
        prompt: definitionStem(f),
        options,
        correctIndices: [index],
        answer: Term(f, prose),
        explanation: defines(f, prose),
      });
    } else if (f.kind === 'number' && f.value !== null) {
      const same = siblings
        .filter(
          s =>
            s.kind === 'number' &&
            s.value !== null &&
            s.value !== f.value &&
            normal(s.unit ?? '') === normal(f.unit ?? ''),
        )
        .map(s => s.value!);
      const values = [...new Set([...same, ...nearby(f.value)])].filter(v => v !== f.value).slice(0, 3);
      if (values.length < 3) continue;
      const show = (v: number) => withUnit(formatNumber(v, f.value!), unitOf(f));
      const { options, index } = placeKey(show(f.value), values.map(show), f.id);
      if (new Set(options).size !== options.length) continue;
      out.push({
        format: 'multiple-choice',
        difficulty: 'recall',
        factIds: [f.id],
        blockIds: f.blockIds,
        prompt: numberStem(f),
        options,
        correctIndices: [index],
        answer: show(f.value),
        explanation: statesNumber(f, show(f.value), prose),
      });
    }
  }
  return out;
}

/** Every question code can build for a section in the formats asked for. */
export function buildAll(
  formats: QuestionFormat[],
  own: Fact[],
  siblings: Fact[],
  keyTerms: string[],
  section: About = {},
): Built[] {
  const out: Built[] = [];
  if (formats.includes('flashcard')) out.push(...flashcards(own, siblings));
  if (formats.includes('cloze')) out.push(...clozes(own, keyTerms, siblings, section));
  if (formats.includes('matching')) out.push(...matchings(own, siblings));
  if (formats.includes('ordering')) out.push(...orderings(own));
  if (formats.includes('multiple-choice')) out.push(...choices(own, siblings));
  // An explanation or hint opens a sentence, whatever case its fact was read in.
  return out.map(b => ({ ...b, explanation: capital(b.explanation), ...(b.hint ? { hint: capital(b.hint) } : {}) }));
}

/** A blank's accepted answers, each kept once: the wording as written in the material goes first. */
function distinctAnswers(answers: string[]) {
  return answers.filter((a, i) => answers.findIndex(b => blankForm(b) === blankForm(a)) === i);
}

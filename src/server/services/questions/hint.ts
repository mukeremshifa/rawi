import type { Question } from '../../../shared/domain/types';

/**
 * A hint for a question that is not marked yet. A hint written with the question points to the
 * idea it turns on, and is used when it names no answer. Otherwise it is built from the question
 * for its format, and never states the accepted answer: a cloze says how each missing term or
 * number is shaped, multiple choice rules out one wrong option, and a numeric question gives the
 * method without the value. A built cloze leads with its clue, what the term means or the section
 * it comes from, and then gives only the term's first letter. Ordering and matching give one part
 * of the answer, never all of it.
 * The same question always gets the same hint, since a run is read again on every visit.
 * Flashcards and self-checks are marked by the student and have none.
 */
export function hintFor(q: Question): string | null {
  const written = q.hint?.trim();
  if (written && q.format !== 'flashcard' && q.format !== 'self-check') {
    const answers = [...(q.blanks?.flat() ?? []), ...(q.correctIndices ?? []).map(i => q.options?.[i] ?? '')];
    if (!answers.some(a => says(written, a)))
      return q.format === 'cloze' ? guard(`${written} ${cloze(q, true)}`, q.blanks?.flat() ?? []) : written;
  }
  switch (q.format) {
    case 'cloze':
      return guard(cloze(q), q.blanks?.flat() ?? []);
    case 'multiple-choice':
      return choice(q);
    case 'numeric':
      return numeric(q);
    case 'ordering':
      return q.sequence?.[0] ? `The first step is "${quoted(q.sequence[0])}".` : FALLBACK;
    case 'matching': {
      const pair = q.pairs?.length ? q.pairs[seed(q.id) % q.pairs.length]! : null;
      return pair ? `"${quoted(pair.left)}" goes with "${quoted(pair.right)}".` : FALLBACK;
    }
    default:
      return null;
  }
}

const FALLBACK = 'Find the idea this question turns on in your material, then try again.';
const normal = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** Whether a phrase appears in a text as whole words, ignoring case and punctuation. */
const says = (text: string, phrase: string) => !!normal(phrase) && ` ${normal(text)} `.includes(` ${normal(phrase)} `);
/** The fallback when a hint would still name one of the answers. */
const guard = (hint: string, answers: string[]) => (answers.some(a => says(hint, a)) ? FALLBACK : hint);
const seed = (text: string) => {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
};
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** A part of the answer as quoted inside a hint's sentence, without a closing stop of its own. */
const quoted = (text: string) => text.trim().replace(/[.,;:]+$/, '');
const NUMBER = /^[-−]?\d[\d,]*(?:\.\d+)?$/;

/**
 * The shape of each blank's first accepted answer: its first letter and length, or its digits.
 * After a clue a single term gives its first letter only.
 */
function cloze(q: Question, clued = false) {
  const shapes = (q.blanks ?? []).map(accepted => {
    const answer = accepted[0]?.trim() ?? '';
    if (NUMBER.test(answer)) {
      const [whole = '', decimals] = answer.replace(/[-−,]/g, '').split('.');
      return {
        noun: 'number',
        shape: decimals
          ? `has ${count(whole.length, 'digit')} before the decimal point`
          : `is a whole number with ${count(whole.length, 'digit')}`,
      };
    }
    const words = answer.split(/\s+/).filter(Boolean).length;
    const letters = answer.replace(/[^\p{L}\p{N}]/gu, '').length;
    const first = /[\p{L}\p{N}]/u.exec(answer)?.[0]?.toUpperCase() ?? '';
    return {
      noun: 'term',
      shape:
        words > 1
          ? `is ${count(words, 'word')}, starting with ${first}`
          : letters >= 3
            ? clued
              ? `starts with ${first}`
              : `starts with ${first} and has ${count(letters, 'letter')}`
            : `has ${count(letters, 'letter')}`,
    };
  });
  if (!shapes.length) return FALLBACK;
  if (shapes.length === 1) return `The missing ${shapes[0]!.noun} ${shapes[0]!.shape}.`;
  return shapes.map((s, i) => `Blank ${i + 1} ${s.shape}.`).join(' ');
}

/** Rules out one wrong option, chosen by the question's id, so the choice still takes thought. */
function choice(q: Question) {
  const options = q.options ?? [];
  const key = q.correctIndices?.[0];
  const right = key === undefined ? undefined : options[key];
  if (right === undefined) return FALLBACK;
  const out = options
    .filter((o, i) => i !== key && !says(o, right))
    .sort((a, b) => seed(`${q.id}${a}`) - seed(`${q.id}${b}`))
    .slice(0, options.length > 2 ? 1 : 0)
    .map(o => `"${quoted(o)}"`);
  if (!out.length) return FALLBACK;
  return `It is not ${out.length === 1 ? out[0] : `${out.slice(0, -1).join(', ')} or ${out.at(-1)}`}.`;
}

/**
 * The first sentence of the worked method that does not show the value, or what comes before the
 * last equals sign of one that does. A numeric question's explanation ends with "The answer is …"
 * when code computed it, and that part is never used.
 */
function numeric(q: Question) {
  if (!q.numeric) return FALLBACK;
  const { value } = q.numeric;
  const near = Math.max(q.numeric.tolerance, Math.abs(value) * 1e-9);
  const shows = (s: string) =>
    (s.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).some(m => Math.abs(Number(m.replace(/,/g, '')) - value) <= near);
  const method = (s: string) => {
    if (!shows(s)) return s;
    const left = s.slice(0, s.lastIndexOf('=')).trim();
    return s.includes('=') && left && !shows(left) ? `${left}.` : '';
  };
  const line = q.explanation
    .replace(/\s*The answer is\b[\s\S]*$/, '')
    .split(/(?<=[.!?])\s+/)
    .map(s => method(s.trim()))
    .find(Boolean);
  return line || FALLBACK;
}

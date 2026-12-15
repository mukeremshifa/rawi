import { capital } from './build';
import type { NumericTemplate } from './types';

/**
 * A small, safe arithmetic evaluator for numeric templates: numbers, named parameters, + - * / ^,
 * brackets, and a few functions. Nothing else is accepted, so a model's expression can never run
 * as code.
 */
const FUNCTIONS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  ln: Math.log,
  log: Math.log10,
  exp: Math.exp,
  round: Math.round,
  min: Math.min,
  max: Math.max,
};
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

type Token = { kind: 'num'; value: number } | { kind: 'id'; name: string } | { kind: 'op'; op: string };
function tokens(text: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*)|(\*\*|[-+*/^(),]))/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while (at < text.length && (m = re.exec(text))) {
    at = re.lastIndex;
    if (m[1]) out.push({ kind: 'num', value: Number(m[1]) });
    else if (m[2]) out.push({ kind: 'id', name: m[2] });
    else if (m[3]) out.push({ kind: 'op', op: m[3] === '**' ? '^' : m[3] });
  }
  if (text.slice(at).trim()) throw new Error('unexpected text');
  return out;
}

/** Typeset symbols and {name} placeholders a model may write, read as plain operators and names. */
const plain = (text: string) =>
  text
    .replace(/\{(\w+)\}/g, '$1')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–]/g, '-')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/√\s*\(/g, 'sqrt(')
    .replace(/√\s*([A-Za-z_]\w*|\d+(?:\.\d+)?)/g, 'sqrt($1)');

/** Evaluates an expression with the given values. Throws on anything it does not understand. */
export function evaluate(expression: string, values: Record<string, number>): number {
  const list = tokens(plain(expression));
  let i = 0;
  const peek = () => list[i];
  const take = (op?: string) => {
    const t = list[i];
    if (op && !(t?.kind === 'op' && t.op === op)) throw new Error(`expected ${op}`);
    i++;
    return t;
  };
  const isOp = (op: string) => {
    const t = peek();
    return t?.kind === 'op' && t.op === op;
  };
  const sum = (): number => {
    let v = product();
    while (isOp('+') || isOp('-')) {
      const op = (take() as { op: string }).op;
      const r = product();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  const product = (): number => {
    let v = power();
    while (isOp('*') || isOp('/')) {
      const op = (take() as { op: string }).op;
      const r = power();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const power = (): number => {
    const base = unary();
    if (isOp('^')) {
      take();
      return Math.pow(base, power());
    }
    return base;
  };
  const unary = (): number => {
    if (isOp('-')) {
      take();
      return -unary();
    }
    if (isOp('+')) {
      take();
      return unary();
    }
    return atom();
  };
  const atom = (): number => {
    const t = take();
    if (!t) throw new Error('unexpected end');
    if (t.kind === 'num') return t.value;
    if (t.kind === 'op' && t.op === '(') {
      const v = sum();
      take(')');
      return v;
    }
    if (t.kind === 'id') {
      if (FUNCTIONS[t.name] && isOp('(')) {
        take('(');
        const args = [sum()];
        while (isOp(',')) {
          take();
          args.push(sum());
        }
        take(')');
        return FUNCTIONS[t.name]!(...args);
      }
      if (t.name in values) return values[t.name]!;
      if (t.name in CONSTANTS) return CONSTANTS[t.name]!;
    }
    throw new Error('unknown symbol');
  };
  const v = sum();
  if (i !== list.length) throw new Error('trailing input');
  return v;
}

const round = (n: number, decimals: number) => Math.round(n * 10 ** decimals) / 10 ** decimals;
const pick = (p: NumericTemplate['params'][number], random: () => number) => {
  const steps = Math.max(0, Math.floor((p.max - p.min) / p.step));
  return round(p.min + Math.floor(random() * (steps + 1)) * p.step, 6);
};
const show = (n: number) => n.toLocaleString('en-GB', { maximumFractionDigits: 4 });

/**
 * A parameter after an operator and before a lone capital letter is that variable's coefficient,
 * as in "20 + {d}P", so a value of 1 reads "20 + P" rather than "20 + 1P".
 */
const COEFFICIENT = /(?<=[-+=×*(]\s*)\{(\w+)\}(?=[A-Z](?![A-Za-z]))/g;
const coefficients = (text: string, values: Record<string, number>) =>
  text.replace(COEFFICIENT, (m, name: string) => (values[name] === 1 ? '' : m));

/** A parameter as {name}, or a worked value as {=expression}, such as {=price * quantity}. */
const SLOT = /\{(=)?\s*([^{}]+?)\s*\}/g;
/**
 * Text with each slot filled from the values: a parameter as given, a worked value computed and
 * rounded to the answer's decimal places, or two more for a step on the way to it.
 */
function fill(text: string, values: Record<string, number>, decimals: number) {
  return coefficients(text, values).replace(SLOT, (_m, worked: string | undefined, body: string) => {
    if (!worked) return body in values ? show(values[body]!) : `{${body}}`;
    return show(round(evaluate(body, values), Math.min(6, decimals + 2)));
  });
}
const PLACES = ['the nearest whole number', 'one decimal place', 'two decimal places', 'three decimal places'];
const places = (decimals: number) => PLACES[decimals] ?? `${decimals} decimal places`;
/** Whether a text gives the answer as it is marked, not a value that only rounds to it. */
const states = (text: string, answer: number) =>
  (text.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).some(m => Math.abs(Number(m.replace(/,/g, '')) - answer) <= 1e-9);

/**
 * A template is usable when every parameter has a sane range, the expression names only its
 * parameters and a few functions, sample values give finite answers, every slot in the
 * explanation fills, and the stem asks for one number.
 */
export function checkTemplate(t: NumericTemplate): string[] {
  const out: string[] = [];
  const names = t.params.map(p => p.name);
  // Six, so a small data set worked through by hand, such as five values and their mean, fits.
  if (!t.params.length || t.params.length > 6 || new Set(names).size !== names.length) out.push('params');
  if (t.params.some(p => !(p.step > 0) || !(p.max >= p.min) || (p.max - p.min) / p.step > 10_000)) out.push('ranges');
  if (names.some(n => !t.stem.includes(`{${n}}`))) out.push('stem_params');
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 4) out.push('decimals');
  if (asksForTwo(t.stem)) out.push('two_answers');
  // A variant whose values divide by zero is drawn again, so an odd one is fine, but most must work.
  try {
    let finite = 0;
    for (let k = 0; k < 8; k++) {
      const values = Object.fromEntries(t.params.map(p => [p.name, pick(p, Math.random)]));
      if (Number.isFinite(evaluate(t.expression, values))) finite++;
    }
    if (finite < 6) out.push('not_finite');
  } catch {
    out.push('expression');
  }
  try {
    const values = Object.fromEntries(t.params.map(p => [p.name, p.min]));
    if (/\{[^{}]*\}/.test(fill(t.explanation, values, t.decimals))) out.push('explanation_params');
  } catch {
    out.push('explanation_expression');
  }
  return out;
}

/**
 * A question that asks for two values, such as "the equilibrium price and quantity", while a
 * numeric answer holds one. Read from its last question: "What are" asks for more than one, and so
 * does a pair of measures joined by "and".
 */
export function asksForTwo(stem: string) {
  const asked =
    stem
      .split(/(?<=[.!?])\s+/)
      .filter(s => s.trim().endsWith('?'))
      .at(-1) ?? stem;
  const MEASURE =
    '(?:price|quantity|value|amount|number|rate|cost|level|output|revenue|profit|total|mean|median|change|elasticity|ratio|percentage|share|surplus|shortage|income|wage|tax|probability)s?';
  return (
    /\bwhat are\b/i.test(asked) ||
    new RegExp(`\\b${MEASURE}\\s+and\\s+(?:the\\s+)?(?:\\w+\\s+)?${MEASURE}\\b`, 'i').test(asked)
  );
}

/**
 * A fresh variant: values for the parameters, the question and its explanation with them filled
 * in, and the answer. Values whose answer comes out exact at the template's decimal places are
 * preferred. When the answer has to be rounded, the question says to what, and so does the
 * explanation, which ends with the answer when it does not already give it.
 */
export function variant(t: NumericTemplate, random: () => number = Math.random) {
  let rounded: { values: Record<string, number>; answer: number; explanation: string } | undefined;
  for (let attempt = 0; attempt < 12; attempt++) {
    const values = Object.fromEntries(t.params.map(p => [p.name, pick(p, random)]));
    let explanation: string;
    let exact: number;
    try {
      exact = evaluate(t.expression, values);
      explanation = capital(fill(t.explanation, values, t.decimals).trim());
    } catch {
      continue;
    }
    if (!Number.isFinite(exact)) continue;
    const answer = round(exact, t.decimals);
    if (Math.abs(exact - answer) <= 1e-9) return finish(t, values, answer, explanation, false);
    rounded ??= { values, answer, explanation };
  }
  return rounded ? finish(t, rounded.values, rounded.answer, rounded.explanation, true) : null;
}

function finish(t: NumericTemplate, values: Record<string, number>, answer: number, worked: string, rounded: boolean) {
  let stem = coefficients(t.stem, values).replace(/\{(\w+)\}/g, (_m, name: string) =>
    name in values ? values[name]!.toLocaleString('en-GB') : `{${name}}`,
  );
  if (rounded && !/decimal place|nearest|round/i.test(stem)) stem += ` Give your answer to ${places(t.decimals)}.`;
  // Half of the last decimal place, so a correctly rounded answer always counts.
  const tolerance = Math.max(0.5 * 10 ** -t.decimals, Math.abs(answer) * 1e-9);
  const given = `${answer.toLocaleString('en-GB')}${t.unit ? ` ${t.unit}` : ''}`;
  let explanation = worked && !/[.!?]$/.test(worked) ? `${worked}.` : worked;
  const last = explanation.split(/(?<=[.!?])\s+/).at(-1) ?? '';
  if (!states(last, answer)) {
    const close = rounded ? `To ${places(t.decimals)}, the answer is ${given}.` : `The answer is ${given}.`;
    explanation = `${explanation} ${close}`.trim();
  }
  return { stem, values, answer, tolerance, explanation };
}

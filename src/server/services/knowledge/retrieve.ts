import { and, eq, inArray, sql } from 'drizzle-orm';
import { blocks, courses, ingestJobs, knowledgeChunks, materials, materialVersions, sections } from '../../db/schema';
import type { BackendBindings } from '../../config';
import { embed, run, type CallContext } from '../../ai/engine';
import type { Language } from '../../ai/types';
import type { Citation } from '../../../shared/contracts/document';
import { blockMarkdown } from '../../../shared/domain/document-text';
import { reads } from '../../db/reads';
import { searchConfig } from './language';
import { answeredTask } from './tasks';

/**
 * Evidence for one tutor turn, chosen by what the turn needs.
 *
 * - A session started from a passage loads that passage and its neighbours from its blocks, in
 *   the version the student opened. When the material has a newer version the passage is
 *   marked as earlier, and current materials are searched as for any question.
 * - A question searches the course's current versions by text and by meaning together, fused
 *   by rank, then fills a budget with distinct passages, preferring other sections over more
 *   of the same one so that complementary passages are not crowded out.
 * - A follow-up is read with the last exchange before searching.
 *
 * The verdict compares the question's own terms with what the chosen passages say, and then
 * each asked part of the question with what one passage says, so a relation or a figure the
 * passages never state makes the evidence partial even when every word appears somewhere. Absent
 * evidence is answered without a model call. Partial evidence names the terms and parts it lacks,
 * so the reply can say what the materials leave out instead of filling the gap.
 */
export interface Passage {
  /** Short id the model cites, such as `p2`. */
  id: string;
  materialId: string;
  versionId: string;
  blockIds: string[];
  materialTitle: string;
  heading: string;
  text: string;
  sectionSummary: string | null;
  /** `figure` is a description Rawi generated from an image, not the material's own words. */
  kind: 'text' | 'figure';
  /** The session's own passage. */
  focus?: boolean;
  /** From a version the material has since replaced. */
  earlier?: boolean;
  /** In the scope the student is working on. True when there is no scope. */
  inScope: boolean;
  /** The other course a passage comes from, when it is not the session's course. */
  otherCourse?: string;
}
export type Verdict = 'sufficient' | 'partial' | 'absent' | 'conversational';
export interface Retrieval {
  passages: Passage[];
  verdict: Verdict;
  /** Terms of the question that no chosen passage mentions. */
  missing: string[];
  /** Current materials not yet searchable, so absent evidence may only mean not read yet. */
  pending: string[];
  via: string[];
  /**
   * Evidence was found beyond the scope and the reply may need it: some passages lie outside the scope,
   * and the scope's own passages are missing or do not cover the question. It shapes the prompt only.
   * Whether a reply went beyond the scope is decided from the passages it cites.
   */
  outsideScope: boolean;
}

/** English words that carry no topic. Other languages fall back to word length alone. */
const STOP = new Set(
  'the and for are but not you all any can had her was one our out has him his how its may now see two way who did get let put say she too use what when where which while with why would could should will this that these those them they their there then than from into about over under after before again also just only very more most some such each other because been being does doing done have having here like make made many much must need want know tell explain describe give example examples help please thanks thank okay yes yeah sure mean means meant really actually think thought question answer between your yours mine whose whom were ever every both either neither same something anything nothing still even quite rather maybe perhaps people thing things way ways happen happened catch detail details detailed several worked working example examples instance step steps simple simply briefly short long more less clear clearly own words'.split(
    ' ',
  ),
);

/** Content words of a text, lower case, without repeats. */
export function terms(text: string, language: Language) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words.filter(w => language !== 'en' || !STOP.has(w)))].slice(0, 24);
}

/**
 * Capitalised words inside a sentence, such as "Tordesillas" or "Okonkwo". The first word of each
 * sentence is capitalised anyway, so "What" after a full stop is not a name. Scripts without case
 * have none.
 */
function names(text: string, language: Language) {
  if (language !== 'en') return [];
  const words = text.split(/(?<=[.!?])\s+/).flatMap(sentence => (sentence.match(/\p{L}[\p{L}'’]*/gu) ?? []).slice(1));
  return [
    ...new Set(words.filter(w => /^\p{Lu}\p{Ll}/u.test(w)).map(w => w.replace(/['’]s$/, '').toLowerCase())),
  ].filter(w => w.length >= 3);
}

/** A crude stem, so `enforced` finds `enforcement`. Enough to compare a question with its evidence. */
const stem = (word: string) => (word.length > 6 ? word.slice(0, Math.max(5, word.length - 3)) : word);
const mentions = (text: string, word: string) => text.includes(stem(word));

/** Verbs that say little about what is asked, as in "what cargo did it carry". */
const LIGHT = new Set(
  'carry carried carries contain contained contains include included includes involve involved involves cause caused causes lead led leads take took takes make made makes give gave gives play played plays show showed shows become became becomes'.split(
    ' ',
  ),
);
/** A question that asks for an amount, a count or a figure, which only a number in the evidence answers. */
const QUANTITY =
  /\b(how (many|much)|(what|which)( \w+)? (year|date|percentage|proportion|share|fraction|number|amount|figure|total|rate|price|weight|size|tonnage))\b/i;
const NUMBER =
  /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|billion|half|third|quarter|dozen)\b/i;

/**
 * The parts of an English question the evidence does not answer. Each asked part ("which officials
 * enforced them", "how much is it worth") must find most of its own terms together in one
 * passage, and a part that asks for an amount must find a number beside them that the question
 * does not already give. Words scattered over unrelated passages are not an answer. A duration is
 * often written in words, such as "a single lifetime", so only counts and amounts need a number.
 */
function unanswered(question: string, passages: { heading: string; text: string }[], language: Language) {
  if (language !== 'en') return [];
  // A number the question gives, such as the year in "the New Laws of 1542", answers nothing.
  const fresh = (sentence: string) =>
    NUMBER.test(sentence.replace(/\d+(?:[.,]\d+)*/g, n => (question.includes(n) ? ' ' : n)));
  const texts = passages.map(p => `${p.heading}\n${p.text}`.toLowerCase());
  return questionParts(question)
    .filter(part => {
      const own = terms(part, language).filter(w => !LIGHT.has(w));
      if (!own.length) return false;
      const need = own.length <= 2 ? own.length : Math.ceil(0.6 * own.length);
      const quantity = QUANTITY.test(part);
      return !texts.some(
        p =>
          own.filter(w => mentions(p, w)).length >= need &&
          (!quantity || p.split(/(?<=[.!?])\s+|\n/).some(s => own.some(w => mentions(s, w)) && fresh(s))),
      );
    })
    .map(part => part.replace(/^\W+|\W+$/g, ''));
}

/** The asked parts of an English question: "what did they change, and which officials enforced them". */
const questionParts = (question: string) =>
  question
    .split(/[?;]|,?\s+(?:and|or|but)\s+(?=(?:what|which|who|whom|whose|when|where|why|how)\b)/i)
    .map(s => s.trim())
    .filter(Boolean);

/** How much of each passage the paraphrase check reads. It reads every chosen passage, since they are in reading order. */
const CHECK_CHARS = 1500;
/** The check runs before the reply's first token, so a slow answer leaves the verdict partial instead. */
const CHECK_MS = 3000;
const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\s"“”‘’'*_]+/g, ' ')
    .trim();

/**
 * The parts still unanswered once a model has looked for an answer worded differently. A quote
 * counts only when a passage contains it and it adds a word the question does not already use,
 * so restating the question is never an answer. Any failure or delay keeps every part unanswered.
 */
async function paraphrased(
  env: BackendBindings,
  ctx: CallContext,
  question: string,
  parts: string[],
  passages: { heading: string; text: string }[],
  language: Language,
) {
  const shown = passages.map(p => ({ heading: p.heading, text: p.text.slice(0, CHECK_CHARS) }));
  const texts = shown.map(p => flat(p.text));
  const asked = new Set(terms(question, language).map(stem));
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(CHECK_MS), ...(ctx.signal ? [ctx.signal] : [])]);
    const { value } = await run(env, { ...ctx, signal }, answeredTask, { language, parts, passages: shown });
    const answered = new Set(
      value
        .filter(v => {
          const quote = flat(v.quote).replace(/^\W+|\W+$/g, '');
          return (
            quote.split(' ').length >= 2 &&
            texts.some(t => t.includes(quote)) &&
            terms(quote, language).some(w => !asked.has(stem(w)))
          );
        })
        .map(v => v.part - 1),
    );
    return parts.filter((_, i) => !answered.has(i));
  } catch {
    return parts;
  }
}

/** Words that point back to the previous turn: "it", "they", "him", a bare "yes" or "why". */
const ANAPHORA =
  /\b(it|its|they|them|their|this|that|these|those|he|him|his|she|her|there|which|yes|yeah|ok|okay|why|how)\b/i;

/**
 * The search text for a turn. A short message that leans on the previous turn is read with the
 * last exchange, so "Who disagreed with him?" searches as a question about Larssen.
 */
export function resolveQuery(
  message: string,
  history: { role: 'user' | 'assistant'; text: string }[],
  language: Language,
) {
  const own = terms(message, language);
  const leans = own.length <= 4 && ANAPHORA.test(message);
  if (!leans || !history.length) return { query: message, context: '' };
  const lastStudent = [...history].reverse().find(h => h.role === 'user')?.text ?? '';
  const lastTutor = [...history].reverse().find(h => h.role === 'assistant')?.text ?? '';
  return { query: message, context: `${lastStudent}\n${lastTutor.slice(0, 600)}` };
}

/** Characters of evidence per turn, about 2,400 tokens, leaving room for history. */
const BUDGET_CHARS = 9600;
const MAX_PASSAGES = 6;
/** Rank fusion constant. Larger values flatten the gap between first and tenth place. */
const RRF = 20;
/** Cosine distance beyond which a passage is not about the question, for this embedding model. */
const FAR = 0.5;
const CLOSE = 0.3;

type Row = {
  id: string;
  courseId: string;
  materialId: string;
  versionId: string;
  blockIds: string[];
  heading: string;
  text: string;
  sectionId: string;
  ordinal: number;
  kind: 'text' | 'figure';
  materialTitle: string;
  summary: string | null;
};

/** Runs of three words. Parts of one long table or ledger share words but not runs. */
const shingles = (text: string) => {
  const w = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(w.slice(2).map((x, i) => `${w[i]} ${w[i + 1]} ${x}`));
};
/** Share of the smaller text's word runs found in the other. Near 1 means one repeats the other. */
function overlap(a: string, b: string) {
  const x = shingles(a),
    y = shingles(b);
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.max(1, Math.min(x.size, y.size));
}

/** Ranking boosts. The course comes before the rest of the workspace, and the scope before the course. */
const COURSE_BOOST = 1.2;
const SCOPE_BOOST = 1.5;

export interface RetrieveOptions {
  courseId: string;
  query: string;
  context?: string;
  language: Language;
  focus?: Citation | null;
  /** Current section ids of the scope. They rank first and never limit what can be found. */
  scope?: { name: string; sectionIds: Set<string> } | null;
}

/**
 * Search the whole workspace's current materials by text, and by meaning when text leaves the
 * question's terms uncovered. The course ranks above other courses and the scope above the course,
 * with a scope-only search alongside so a scope's passages are always considered. Whatever the
 * scope, the best evidence anywhere wins, and the result says when it lies outside the scope.
 */
export async function retrieve(env: BackendBindings, ctx: CallContext, opts: RetrieveOptions): Promise<Retrieval> {
  const { db, workspaceId } = ctx;
  const own = terms(opts.query, opts.language);
  const via: string[] = [];
  const empty = { missing: [], pending: [], via, outsideScope: false };
  // Nothing to look up, such as "thanks": the reply needs the conversation, not evidence.
  if (!own.length && !opts.context && !opts.focus) return { passages: [], verdict: 'conversational', ...empty };
  const searchTerms = [...new Set([...own, ...terms(opts.context ?? '', opts.language)])].slice(0, 24);
  const current = and(
    eq(knowledgeChunks.workspaceId, workspaceId),
    sql`${knowledgeChunks.versionId} in (select m.current_version_id from ${materials} m where m.workspace_id = ${workspaceId} and not m.archived)`,
  );
  const columns = {
    id: knowledgeChunks.id,
    courseId: knowledgeChunks.courseId,
    materialId: knowledgeChunks.materialId,
    versionId: knowledgeChunks.versionId,
    blockIds: knowledgeChunks.blockIds,
    heading: knowledgeChunks.heading,
    text: knowledgeChunks.text,
    sectionId: knowledgeChunks.sectionId,
    ordinal: knowledgeChunks.ordinal,
    kind: knowledgeChunks.kind,
    materialTitle: materials.title,
    summary: sections.summary,
  };
  const config = searchConfig(opts.language);
  const q = searchTerms.length ? searchTerms.join(' | ') : null;
  const rank = q
    ? sql<number>`ts_rank_cd(${knowledgeChunks.search}, to_tsquery(${config}::regconfig, ${q}), 32)`
    : sql<number>`0`;
  const matches = q ? sql`${knowledgeChunks.search} @@ to_tsquery(${config}::regconfig, ${q})` : sql`false`;
  const textSearch = (where: ReturnType<typeof and>, limit: number) =>
    db
      .select({ ...columns, rank })
      .from(knowledgeChunks)
      .innerJoin(materials, eq(materials.id, knowledgeChunks.materialId))
      .innerJoin(sections, eq(sections.id, knowledgeChunks.sectionId))
      .where(and(current, matches, where))
      .orderBy(sql`${rank} desc`)
      .limit(limit);
  const scopeIds = opts.scope?.sectionIds.size ? [...opts.scope.sectionIds] : null;
  // A problem the student sets with numbers of their own, such as heights with a mean of 170, is
  // judged on the course's own terms: the headings and key terms of its readings. Its numbers and
  // its setup appear in none, and a word the readings only use in passing, such as hours, is no term.
  const setup = own.filter(w => !/^\d+$/.test(w));
  const problem = (opts.query.match(/\d+(?:\.\d+)?/g) ?? []).length >= 2 && setup.length > 0;
  const vocabulary = problem
    ? db
        .select({ heading: sections.heading, keyTerms: sections.keyTerms })
        .from(sections)
        .innerJoin(materials, eq(materials.currentVersionId, sections.versionId))
        .where(
          and(
            eq(sections.workspaceId, workspaceId),
            eq(sections.courseId, opts.courseId),
            sql`not ${materials.archived}`,
            sql`${materials.kind} <> 'syllabus'`,
          ),
        )
        .limit(400)
    : null;
  const embedText = [opts.context?.slice(-600) ?? '', opts.query].join('\n').trim();

  // Everything independent runs together: the focus, the text searches and the materials that
  // cannot be searched yet.
  // The searches and the pending list go as one statement, so they share one connection.
  const [focus, found] = await Promise.all([
    opts.focus ? focusPassage(db, workspaceId, opts.focus) : Promise.resolve(null),
    reads(db, {
      ...(q && {
        wide: textSearch(undefined, 16),
        inCourse: textSearch(eq(knowledgeChunks.courseId, opts.courseId), 8),
      }),
      ...(q && scopeIds && { inScope: textSearch(inArray(knowledgeChunks.sectionId, scopeIds), 8) }),
      ...(vocabulary && { vocabulary }),
      pending: db
        .select({ title: materials.title })
        .from(materials)
        .innerJoin(materialVersions, eq(materialVersions.id, materials.currentVersionId))
        .leftJoin(ingestJobs, eq(ingestJobs.versionId, materialVersions.id))
        .where(
          and(
            eq(materials.workspaceId, workspaceId),
            eq(materials.courseId, opts.courseId),
            sql`not ${materials.archived}`,
            inArray(materialVersions.status, ['ready', 'partial']),
            sql`coalesce(${ingestJobs.readiness}, 'readable') = 'readable'`,
          ),
        )
        .limit(5),
    }),
  ]);
  const wide = found.wide ?? [],
    inCourse = found.inCourse ?? [],
    inScope = found.inScope ?? [];
  const textRows = [
    ...new Map([...wide, ...inCourse, ...inScope].sort((a, b) => b.rank - a.rank).map(r => [r.id, r])).values(),
  ];
  // Search by meaning only when the best text matches leave the question's terms uncovered.
  // A query embedding costs little but takes one to five seconds, all before the first token.
  // With none of the course's terms in it, the problem is judged on every word, so an unrelated
  // sum still finds nothing.
  const courseTerms = (found.vocabulary ?? [])
    .map(r => `${r.heading} ${r.keyTerms.join(' ')}`)
    .join(' ')
    .toLowerCase();
  const termed = setup.filter(w => mentions(courseTerms, w));
  const judged = termed.length ? termed : own;
  const topText = textRows
    .slice(0, 4)
    .map(r => `${r.heading}\n${r.text}`)
    .join('\n')
    .toLowerCase();
  const textCovers = textRows.length > 0 && judged.filter(w => mentions(topText, w)).length >= 0.75 * judged.length;
  // A name no text match mentions decides the verdict as absent whatever vectors find.
  const nameGap = names(opts.query, opts.language).some(
    w => !textRows.some(r => r.text.toLowerCase().includes(stem(w))),
  );
  const queryVector =
    searchTerms.length && !textCovers && !nameGap
      ? await embed(env, ctx, [embedText], 'query', opts.language, 'student')
      : null;
  const vector = queryVector ? `[${queryVector.vectors[0]!.join(',')}]` : null;
  const vectorRows = vector
    ? await db
        .select({ ...columns, distance: sql<number>`${knowledgeChunks.embedding} <=> ${vector}::vector` })
        .from(knowledgeChunks)
        .innerJoin(materials, eq(materials.id, knowledgeChunks.materialId))
        .innerJoin(sections, eq(sections.id, knowledgeChunks.sectionId))
        .where(and(current, eq(knowledgeChunks.embeddingModel, queryVector!.model)))
        .orderBy(sql`${knowledgeChunks.embedding} <=> ${vector}::vector`)
        .limit(16)
    : [];
  if (focus) via.push('focus');
  if (textRows.length) via.push('text');
  if (vectorRows.length) via.push('vector');

  // Reciprocal rank fusion of the two lists. Vector rows far from the question are left out.
  const fused = new Map<string, { row: Row; score: number }>();
  const add = (row: Row, score: number) => {
    const prior = fused.get(row.id);
    fused.set(row.id, { row, score: (prior?.score ?? 0) + score });
  };
  textRows.forEach((r, i) => add(r, 1 / (RRF + i)));
  // Exact numbers and names in the question pick out one part of a long table or ledger, where
  // every part shares the same words and ranks alike.
  const exact = [...own.filter(w => /\d/.test(w)), ...names(opts.query, opts.language)];
  for (const r of textRows) {
    const text = r.text.toLowerCase();
    for (const w of exact) if (text.includes(w)) add(r, 1 / RRF);
  }
  vectorRows.filter(r => r.distance < FAR).forEach((r, i) => add(r, 1 / (RRF + i)));
  // The course and then the scope rank first. Neither adds a passage nothing else found.
  for (const f of fused.values()) {
    if (f.row.courseId === opts.courseId) f.score *= COURSE_BOOST;
    if (opts.scope?.sectionIds.has(f.row.sectionId)) f.score *= SCOPE_BOOST;
  }
  if (inScope.length) via.push('scope');

  // Fill the budget in score order. Skip near repeats, and take at most two passages from one
  // section, so a second section that says something different still gets in.
  const chosen: Row[] = [];
  let used = focus?.text.length ?? 0;
  const perSection = new Map<string, number>();
  for (const { row } of [...fused.values()].sort((a, b) => b.score - a.score)) {
    if (chosen.length >= MAX_PASSAGES) break;
    if (used + row.text.length > BUDGET_CHARS) continue;
    // An earlier version is never a reason to leave out the current text.
    if (focus && !focus.earlier && overlap(row.text, focus.text) > 0.6) continue;
    if (chosen.some(c => overlap(c.text, row.text) > 0.6)) continue;
    if ((perSection.get(row.sectionId) ?? 0) >= 2) continue;
    // Another course's passage is used only when it answers the question by itself, so a stray
    // shared word in an unrelated subject never passes for evidence.
    if (
      row.courseId !== opts.courseId &&
      judged.filter(w => mentions(`${row.heading}\n${row.text}`.toLowerCase(), w)).length < 0.75 * judged.length
    )
      continue;
    chosen.push(row);
    used += row.text.length;
    perSection.set(row.sectionId, (perSection.get(row.sectionId) ?? 0) + 1);
  }
  chosen.sort((a, b) => (a.versionId === b.versionId ? a.ordinal - b.ordinal : 0));

  // The verdict: how many of the question's own terms the evidence mentions. A follow-up with
  // almost no terms of its own, such as "Did people follow it?", cannot be judged on words, so
  // it rests on whether the exchange it leans on found a passage.
  const evidence = [focus && !focus.earlier ? focus.text : '', ...chosen.map(c => `${c.heading}\n${c.text}`)]
    .join('\n')
    .toLowerCase();
  const missing = judged.filter(w => !mentions(evidence, w));
  const share = judged.length ? 1 - missing.length / judged.length : 1;
  const close = vectorRows.some(r => r.distance < CLOSE);
  // A name the student asks about that no passage mentions means the subject itself is missing.
  const subjectMissing = names(opts.query, opts.language).some(w => !mentions(evidence, w));
  const bare = !!opts.context && own.length < 2;
  const judgedWords: Verdict =
    (!chosen.length && !(focus && !focus.earlier)) || subjectMissing
      ? 'absent'
      : bare || share >= 0.75 || (close && share >= 0.5)
        ? 'sufficient'
        : share >= 0.4
          ? 'partial'
          : 'absent';
  // Words can all be there while the relation or the figure asked about is not. Then the evidence
  // covers only part of the question, and the reply is told which part it lacks.
  const judgedPassages = [...(focus && !focus.earlier ? [focus] : []), ...chosen];
  const gaps = judgedWords === 'sufficient' && !bare ? unanswered(opts.query, judgedPassages, opts.language) : [];
  // Strong passages can still answer in other words: most of the words are there but a clause
  // finds no passage, or half or more are there and the rest are worded differently. Only that
  // borderline case gets one capped model check, and a part counts as answered only by a quote
  // found in the passages. A question asking for an amount stays with the number rule.
  const reworded =
    judgedWords === 'partial' && share >= 0.5 && !bare && opts.language === 'en' ? questionParts(opts.query) : [];
  const doubtful = gaps.length ? gaps : reworded;
  const left =
    doubtful.length && !QUANTITY.test(opts.query)
      ? await paraphrased(env, ctx, opts.query, doubtful, judgedPassages, opts.language)
      : doubtful;
  const verdict: Verdict = gaps.length
    ? left.length
      ? 'partial'
      : 'sufficient'
    : reworded.length && !left.length
      ? 'sufficient'
      : judgedWords;
  if (verdict === 'sufficient') missing.length = 0;
  else missing.push(...(gaps.length ? left : []));

  const courseNames = new Map(
    (
      await courseTitles(db, workspaceId, [...new Set(chosen.map(c => c.courseId).filter(id => id !== opts.courseId))])
    ).map(c => [c.id, c.name]),
  );
  const passages: Passage[] = [
    ...(focus
      ? [
          {
            id: '',
            materialId: focus.materialId,
            versionId: focus.versionId,
            blockIds: focus.blockIds,
            materialTitle: focus.materialTitle,
            heading: focus.heading,
            text: focus.text,
            sectionSummary: null,
            kind: 'text' as const,
            focus: true,
            earlier: focus.earlier,
            inScope: true,
          },
        ]
      : []),
    ...chosen.map(r => ({
      id: '',
      materialId: r.materialId,
      versionId: r.versionId,
      blockIds: r.blockIds,
      materialTitle: r.materialTitle,
      heading: r.heading,
      text: r.text,
      kind: r.kind,
      sectionSummary: r.summary,
      inScope: !opts.scope || opts.scope.sectionIds.has(r.sectionId),
      ...(courseNames.has(r.courseId) ? { otherCourse: courseNames.get(r.courseId)! } : {}),
    })),
  ].map((p, i) => ({ ...p, id: `p${i + 1}` }));
  // Found, but not in what the student is working on: the scope's own passages do not cover the
  // question, or miss a name it asks about. The reply says so and shows where it is.
  const scoped = passages
    .filter(p => !p.focus && p.inScope)
    .map(p => `${p.heading}\n${p.text}`)
    .join('\n')
    .toLowerCase();
  const scopeShare = judged.length ? judged.filter(w => mentions(scoped, w)).length / judged.length : 1;
  // Only passages actually from outside the scope can make a reply go beyond it. When every passage is
  // in the scope, thin coverage is a gap in the materials, which the verdict already reports.
  const outsideScope =
    !!opts.scope &&
    (verdict === 'sufficient' || verdict === 'partial') &&
    passages.some(p => !p.focus && !p.inScope) &&
    (scopeShare < 0.6 || names(opts.query, opts.language).some(w => !mentions(scoped, w)));
  return {
    passages,
    verdict,
    missing,
    pending: found.pending.map(r => r.title),
    via,
    outsideScope,
  };
}

async function courseTitles(db: CallContext['db'], workspaceId: string, ids: string[]) {
  return ids.length
    ? db
        .select({ id: courses.id, name: courses.name })
        .from(courses)
        .where(and(eq(courses.workspaceId, workspaceId), inArray(courses.id, ids)))
    : [];
}

/**
 * The passage a session is about, read from its blocks in the version the student opened, with
 * one block either side for context. Marked as earlier when the material has a newer version.
 */
async function focusPassage(db: CallContext['db'], workspaceId: string, focus: Citation) {
  // One query: the material, whether this version is still current, and the blocks with a neighbour either side.
  const ids = `{${focus.blockIds.filter(id => /^[0-9a-f-]{36}$/i.test(id)).join(',')}}`;
  const rows =
    await db.execute(sql`with v as (select v.material_id, m.current_version_id, m.title from ${materialVersions} v join ${materials} m on m.id = v.material_id where v.workspace_id = ${workspaceId} and v.id = ${focus.versionId}),
      picked as (select min(ordinal) lo, max(ordinal) hi from ${blocks} where version_id = ${focus.versionId} and id = any(${ids}::uuid[]))
    select v.material_id, v.current_version_id, v.title, b.id, b.type, b.content from v, picked, ${blocks} b where b.version_id = ${focus.versionId} and b.ordinal between picked.lo - 1 and picked.hi + 1 order by b.ordinal`);
  const list = rows.rows as {
    material_id: string;
    current_version_id: string;
    title: string;
    id: string;
    type: string;
    content: unknown;
  }[];
  if (!list.length) return null;
  const heading = list.find(b => b.type === 'heading');
  const text = list
    .map(b => blockMarkdown(b as never).trim())
    .filter(Boolean)
    .join('\n\n')
    .slice(0, BUDGET_CHARS);
  return {
    materialId: list[0]!.material_id,
    materialTitle: list[0]!.title,
    versionId: focus.versionId,
    blockIds: focus.blockIds,
    heading: heading ? blockMarkdown(heading as never).replace(/^#+\s*/, '') : '',
    text,
    earlier: list[0]!.current_version_id !== focus.versionId,
  };
}

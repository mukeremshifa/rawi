import { transaction } from '../db/client';
import { reads, type Rows } from '../db/reads';
import { and, asc, desc, eq, gt, inArray, lte, ne, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  createSetInput,
  metadataInput,
  runWriteInput,
  transitionInput,
  writeInput,
  validResponse,
  sameAnswer,
  type VersionedQuestion,
  type LearningRun,
  type LearningAttempt,
} from '../../shared/contracts/learning';
import { attemptTotals, toQuestionAttempt } from '../../shared/domain/marking';
import { sectionLocked, locate } from '../../shared/domain/exam';
import {
  bankItems,
  learningSets,
  setItems,
  learningRuns,
  runAnswers,
  learningAttempts,
  learningOperations,
  workspaces,
  plannedSessions,
  preferences,
  scopes,
} from '../db/schema';
import { zonedParts } from '../../shared/contracts/planner';
import { hash, lockCourse } from './materials';
import { bumpPlanner } from './planning';
import { getCourse } from './workspace';
import { recordResults, resultSources } from './questions/results';
import { hintFor } from './questions/hint';
import { ApiError, conflict, notFound } from '../errors';
import type { ReadDb, SocketDb, Transaction } from '../db/client';

type Db = ReadDb | Transaction;
// Short workspace serialization makes operation receipts atomic with their writes.
// Provider calls and file transfers never run in this transaction.
export async function operation<T>(
  db: SocketDb,
  workspaceId: string,
  id: string,
  input: unknown,
  execute: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const fingerprint = await hash(JSON.stringify(input));
  return transaction(db, async tx => {
    // Lock the workspace and look for an earlier run of this request in one round trip.
    const [found] = await tx
      .select({ prior: learningOperations })
      .from(workspaces)
      .leftJoin(
        learningOperations,
        and(eq(learningOperations.workspaceId, workspaces.id), eq(learningOperations.id, id)),
      )
      .where(eq(workspaces.id, workspaceId))
      .for('update', { of: workspaces });
    const prior = found?.prior;
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new ApiError(
          409,
          'operation_conflict',
          'This request ID belongs to different changes. Resolve the previous request before editing.',
        );
      return prior.result as T;
    }
    const result = await execute(tx);
    await tx.insert(learningOperations).values({ workspaceId, id, fingerprint, result });
    return result;
  });
}
export async function ownSet(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(learningSets)
    .where(and(eq(learningSets.workspaceId, workspaceId), eq(learningSets.id, id)));
  if (!row) throw notFound();
  const { fingerprint: _fingerprint, workspaceId: _workspace, ...visible } = row;
  return visible;
}
export async function ownPracticeSet(db: Db, workspaceId: string, id: string) {
  const set = await ownSet(db, workspaceId, id);
  if (set.purpose !== 'practice') throw notFound();
  return set;
}
export function setQuestions(db: Db | SocketDb, workspaceId: string, setId: string | SQL) {
  return db
    .select({ id: setItems.id, itemId: bankItems.id, question: bankItems.content })
    .from(setItems)
    .innerJoin(
      bankItems,
      and(
        eq(bankItems.id, setItems.questionId),
        eq(bankItems.workspaceId, setItems.workspaceId),
        eq(bankItems.courseId, setItems.courseId),
      ),
    )
    .where(and(eq(setItems.workspaceId, workspaceId), eq(setItems.setId, setId)))
    .orderBy(asc(setItems.position));
}
export async function createSet(
  db: SocketDb,
  workspaceId: string,
  courseId: string,
  input: z.infer<typeof createSetInput>,
) {
  return operation(db, workspaceId, input.id, { action: 'create-set', courseId, input }, async tx => {
    await lockCourse(tx, workspaceId, courseId);
    const found = await tx
      .select({ id: bankItems.id })
      .from(bankItems)
      .where(
        and(
          eq(bankItems.workspaceId, workspaceId),
          eq(bankItems.courseId, courseId),
          inArray(bankItems.id, input.questionIds),
        ),
      );
    if (found.length !== input.questionIds.length) throw notFound();
    if (input.remediatesAttemptId) {
      const original = await attempt(tx, workspaceId, input.remediatesAttemptId);
      if (
        original.courseId !== courseId ||
        input.questionIds.some(id => !original.questions.some(q => q.question.id === id))
      )
        throw notFound();
    }
    const { questionIds, ...fields } = input;
    const [inserted] = await tx
      .insert(learningSets)
      .values({ ...fields, workspaceId, courseId, fingerprint: await hash(JSON.stringify(input)) })
      .onConflictDoNothing()
      .returning();
    if (!inserted) throw notFound();
    await tx.insert(setItems).values(
      questionIds.map((questionId, position) => ({
        id: crypto.randomUUID(),
        workspaceId,
        courseId,
        setId: input.id,
        questionId,
        position,
      })),
    );
    return ownSet(tx, workspaceId, input.id);
  });
}
export async function listSets(
  db: Db,
  workspaceId: string,
  courseId: string,
  archived: string,
  limit: number,
  cursor?: string,
) {
  await getCourse(db, workspaceId, courseId);
  const rows = await db
    .select({
      id: learningSets.id,
      courseId: learningSets.courseId,
      name: learningSets.name,
      archived: learningSets.archived,
      revision: learningSets.revision,
      feedback: learningSets.feedback,
      hintsAllowed: learningSets.hintsAllowed,
    })
    .from(learningSets)
    .where(
      and(
        eq(learningSets.workspaceId, workspaceId),
        eq(learningSets.courseId, courseId),
        eq(learningSets.purpose, 'practice'),
        archived === 'all' ? undefined : eq(learningSets.archived, archived === 'true'),
        cursor ? gt(learningSets.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(learningSets.id))
    .limit(limit + 1);
  return { sets: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}
export async function patchSet(db: SocketDb, workspaceId: string, id: string, input: z.infer<typeof metadataInput>) {
  return operation(db, workspaceId, input.operationId, { action: 'set-metadata', id, input }, async tx => {
    const row = await ownPracticeSet(tx, workspaceId, id);
    if (row.revision !== input.expectedRevision) throw conflict();
    await tx
      .update(learningSets)
      .set({ name: input.name, archived: input.archived, revision: row.revision + 1, updatedAt: new Date() })
      .where(eq(learningSets.id, id));
    return ownSet(tx, workspaceId, id);
  });
}
export async function ownRun(tx: Transaction, workspaceId: string, id: string) {
  const [run] = await tx
    .select()
    .from(learningRuns)
    .where(and(eq(learningRuns.workspaceId, workspaceId), eq(learningRuns.id, id)))
    .for('update');
  if (!run) throw notFound();
  return run;
}
export function publicQuestion(q: VersionedQuestion, show: boolean) {
  if (show) return q;
  // Supply only answer controls. Sorting choice pools does not encode a key, and a number shows its unit only.
  // The explanation states the answer, so it waits for marking. A hint is sent on its own.
  return {
    id: q.id,
    courseId: q.courseId,
    topicId: q.topicId,
    format: q.format,
    difficulty: q.difficulty,
    marks: q.marks,
    prompt: q.prompt,
    options: q.options,
    template: q.template,
    ...(q.numeric ? { numeric: { value: 0, tolerance: 0, ...(q.numeric.unit ? { unit: q.numeric.unit } : {}) } } : {}),
    explanation: '',
    ...(q.sequence ? { sequence: [...q.sequence].sort() } : {}),
    ...(q.pairs
      ? {
          pairs: [...q.pairs]
            .map(p => p.left)
            .sort()
            .map((left, i) => ({ left, right: q.pairs!.map(p => p.right).sort()[i]! })),
        }
      : {}),
  };
}
export async function runView(tx: Transaction, workspaceId: string, id: string): Promise<LearningRun> {
  return viewFor(tx, await reconcileRun(tx, await ownRun(tx, workspaceId, id)));
}
/** The view of a run already read and locked in this transaction, such as the row a write returned. */
async function viewFor(tx: Transaction, run: typeof learningRuns.$inferSelect): Promise<LearningRun> {
  return viewOf(run, await reads(tx, runReads(tx, run.workspaceId, run.id, run.setId)));
}
/** The set, its questions, the answers and any attempt of a run, for one round trip. */
function runReads(db: Db | SocketDb, workspaceId: string, id: string, setId: string | SQL) {
  return {
    set: db
      .select()
      .from(learningSets)
      .where(and(eq(learningSets.workspaceId, workspaceId), eq(learningSets.id, setId))),
    items: setQuestions(db, workspaceId, setId),
    answers: db
      .select()
      .from(runAnswers)
      .where(and(eq(runAnswers.workspaceId, workspaceId), eq(runAnswers.runId, id))),
    attempt: db
      .select({ id: learningAttempts.id })
      .from(learningAttempts)
      .where(and(eq(learningAttempts.workspaceId, workspaceId), eq(learningAttempts.runId, id))),
    topic: db
      .select({ topicId: scopes.topicId })
      .from(scopes)
      .innerJoin(learningRuns, eq(learningRuns.scopeId, scopes.id))
      .where(and(eq(learningRuns.workspaceId, workspaceId), eq(learningRuns.id, id), eq(scopes.kind, 'topic'))),
  };
}

/** A run's own reads, with the sources its marked answers are recorded against. */
function markReads(tx: Transaction, run: typeof learningRuns.$inferSelect) {
  return {
    ...runReads(tx, run.workspaceId, run.id, run.setId),
    sources: resultSources(
      tx,
      run.workspaceId,
      tx
        .select({ id: setItems.questionId })
        .from(setItems)
        .where(and(eq(setItems.workspaceId, run.workspaceId), eq(setItems.setId, run.setId))),
    ),
  };
}
/** What finishing a run also reads: the student's timezone and the planned sessions it may complete. */
function finishReads(tx: Transaction, run: typeof learningRuns.$inferSelect) {
  // Today in any timezone is one of these dates, so the student's today is among them.
  const now = Date.now();
  const dates = [-1, 0, 1].map(n => new Date(now + n * 86_400_000).toISOString().slice(0, 10));
  return {
    ...markReads(tx, run),
    prefs: tx
      .select({ timezone: preferences.timezone })
      .from(preferences)
      .where(eq(preferences.workspaceId, run.workspaceId)),
    planned: tx
      .select()
      .from(plannedSessions)
      .where(
        and(
          eq(plannedSessions.workspaceId, run.workspaceId),
          eq(plannedSessions.courseId, run.courseId),
          run.plannedSessionId ? sql`false` : inArray(plannedSessions.date, dates),
        ),
      ),
  };
}
type FinishRows = Rows<ReturnType<typeof finishReads>>;
/** The answers with these rows written over them, as the database now holds them. */
const withSaved = (answers: FinishRows['answers'], rows: FinishRows['answers']) => [
  ...answers.filter(a => !rows.some(r => r.itemId === a.itemId)),
  ...rows,
];

/**
 * A section can teach more than one topic, so a question keeps only its section's first topic.
 * In a run started for one topic, every question came from that topic's sections, so the run's
 * topic is the one to name.
 */
function inTopic(question: VersionedQuestion, topicId: string | null | undefined): VersionedQuestion {
  return topicId && question.topicId !== topicId ? { ...question, topicId, topicLabel: undefined } : question;
}
function viewOf(run: typeof learningRuns.$inferSelect, r: Rows<ReturnType<typeof runReads>>): LearningRun {
  const id = run.id;
  const [set] = r.set;
  if (!set) throw notFound();
  const { items, answers } = r;
  const [attempt] = r.attempt;
  const topicId = r.topic[0]?.topicId;
  return {
    id,
    flashcardReview: run.flashcardReview,
    scopeId: run.scopeId,
    pendingItems: run.pendingItems,
    pendingNote: run.pendingNote,
    courseId: run.courseId,
    setId: set.id,
    title: run.title,
    revision: run.revision,
    state: run.state,
    position: run.position,
    feedback: set.feedback,
    hintsAllowed: set.hintsAllowed,
    startedAt: run.startedAt.toISOString(),
    deadlineAt: run.deadlineAt?.toISOString(),
    exam: run.exam,
    serverNow: new Date().toISOString(),
    attemptId: attempt?.id ?? null,
    items: items
      .filter(item => !run.flashcardReview || run.flashcardReview.itemIds.includes(item.id))
      .map(item => {
        const a = answers.find(a => a.itemId === item.id);
        const response = a?.response ?? { kind: 'none' as const };
        const show = run.state === 'submitted' || (!run.exam && (!!a?.checked || !!a?.revealed));
        const hint = a?.hinted ? hintFor(item.question) : null;
        return {
          id: item.id,
          question: publicQuestion(inTopic(item.question, topicId), show),
          response,
          checked: !!a?.checked,
          revealed: !!a?.revealed,
          hinted: !!a?.hinted,
          ...(hint ? { hint } : {}),
          languageSupport: !!a?.languageSupport,
          ...((!run.exam && a?.checked) || run.state === 'submitted'
            ? { feedback: toQuestionAttempt(item.question, response, !!a?.hinted) }
            : {}),
        };
      }),
  };
}
/** A run as the page shows it. Passed deadlines are settled first, then everything is read in one round trip. */
export async function getRun(db: SocketDb, workspaceId: string, id: string) {
  await settleDeadlines(db, workspaceId, id);
  return readRun(db, workspaceId, id);
}
/** A run as it is stored, without settling deadlines. For runs that cannot have any, such as a tutor's check. */
export async function readRun(db: Db | SocketDb, workspaceId: string, id: string) {
  const setId = sql`(select ${learningRuns.setId} from ${learningRuns} where ${learningRuns.workspaceId} = ${workspaceId} and ${learningRuns.id} = ${id})`;
  const r = await reads(db, {
    run: db
      .select()
      .from(learningRuns)
      .where(and(eq(learningRuns.workspaceId, workspaceId), eq(learningRuns.id, id))),
    ...runReads(db, workspaceId, id, setId),
  });
  const [run] = r.run;
  if (!run) throw notFound();
  return viewOf(run, r);
}
/**
 * Expire an exam's passed deadlines in their own transaction, so the expiry stands even when the
 * write that follows is rejected. A run with nothing due costs one read.
 */
async function settleDeadlines(db: SocketDb, workspaceId: string, id: string) {
  const [run] = await db
    .select({ state: learningRuns.state, exam: learningRuns.exam, deadlineAt: learningRuns.deadlineAt })
    .from(learningRuns)
    .where(and(eq(learningRuns.workspaceId, workspaceId), eq(learningRuns.id, id)));
  if (!run) throw notFound();
  const now = Date.now();
  const due =
    run.state === 'active' &&
    !!run.exam &&
    ((run.deadlineAt && run.deadlineAt.getTime() <= now) ||
      Object.entries(run.exam.sectionDeadlines).some(
        ([section, deadline]) => new Date(deadline).getTime() <= now && !run.exam!.lockedSectionIds.includes(section),
      ));
  if (due) await transaction(db, async tx => void (await reconcileRun(tx, await ownRun(tx, workspaceId, id))));
}
export async function startRun(
  db: SocketDb,
  workspaceId: string,
  setId: string,
  id: string,
  plannedSessionId?: string,
) {
  return operation(db, workspaceId, id, { action: 'start-run', setId, id, plannedSessionId }, async tx => {
    const set = await ownPracticeSet(tx, workspaceId, setId);
    if (set.archived) throw new ApiError(409, 'archived', 'Restore this set before starting a new attempt.');
    if (plannedSessionId) await validatePlannedLink(tx, workspaceId, set.courseId, plannedSessionId, false);
    const [saved] = await tx
      .insert(learningRuns)
      .values({ id, workspaceId, courseId: set.courseId, setId, title: set.name, plannedSessionId })
      .onConflictDoNothing()
      .returning();
    if (!saved) throw notFound();
    return runView(tx, workspaceId, id);
  });
}
/**
 * Save a batch of answers against the run's questions and answers, read with the rest of the write.
 * Returns the run's answers as they now stand, so the write can show the run without reading it again.
 */
async function saveBatch(
  tx: Transaction,
  run: typeof learningRuns.$inferSelect,
  input: z.infer<typeof runWriteInput>,
  { items: all, answers, sources }: Pick<FinishRows, 'items' | 'answers' | 'sources'>,
) {
  const items = all.filter(item => !run.flashcardReview || run.flashcardReview.itemIds.includes(item.id));
  const saved: FinishRows['answers'] = [];
  if (run.exam && input.position !== run.position)
    throw new ApiError(400, 'exam_navigation', 'Use exam navigation to change position.');
  if (input.position >= items.length) throw new ApiError(400, 'invalid_input', 'Choose a question in this run.');
  for (const entry of input.answers) {
    const item = items.find(i => i.id === entry.itemId);
    if (!item) throw notFound();
    if (!validResponse(item.question, entry.response))
      throw new ApiError(400, 'invalid_response', 'The answer does not match this question.');
    if (run.exam) {
      if (run.deadlineAt && run.deadlineAt.getTime() <= Date.now())
        throw new ApiError(
          409,
          'run_expired',
          'The server deadline has passed. Rejected answers remain unsaved on this page.',
        );
      const runtime = { ...run.exam, answers: {} };
      const loc = locate(runtime, item.question.id);
      const section = loc && runtime.configSnapshot.sections[loc.sectionIndex];
      const entered =
        section &&
        (runtime.activatedSectionIds?.includes(section.id) ??
          (loc.sectionIndex === runtime.currentSectionIndex || !!runtime.sectionDeadlines[section.id]));
      const deadline = section && runtime.sectionDeadlines[section.id];
      if (
        !loc ||
        !entered ||
        sectionLocked(runtime, loc.sectionIndex) ||
        (runtime.configSnapshot.timing === 'per-section' && (!deadline || Date.parse(deadline) <= Date.now())) ||
        (runtime.configSnapshot.navigation === 'sequential' && items.findIndex(i => i.id === item.id) !== run.position)
      ) {
        throw new ApiError(409, 'section_locked', 'Open an eligible question before saving its answer.');
      }
    }
    const prior = answers.find(a => a.itemId === entry.itemId);
    if (prior?.checked && !sameAnswer(prior.response, entry.response))
      throw new ApiError(409, 'answer_locked', 'This answer was checked. Start a new attempt to answer it again.');
    if (entry.response.kind === 'self-rating' && !prior?.revealed)
      throw new ApiError(409, 'reveal_required', 'Reveal the flashcard before rating your recall.');
    // A self-check is marked against the model answer, so the answer must be written and revealed first.
    const marked = entry.response.kind === 'self-check' && entry.response.mark !== null;
    if (marked && !prior?.revealed)
      throw new ApiError(409, 'reveal_required', 'Show the model answer before marking your own.');
    const settled = entry.response.kind === 'self-rating' || marked;
    const [row] = await tx
      .insert(runAnswers)
      .values({
        workspaceId: run.workspaceId,
        courseId: run.courseId,
        runId: run.id,
        setId: run.setId,
        itemId: item.id,
        response: entry.response,
        checked: settled,
      })
      .onConflictDoUpdate({
        target: [runAnswers.runId, runAnswers.itemId],
        set: { response: entry.response, ...(settled ? { checked: true } : {}) },
      })
      .returning();
    saved.push(row!);
    if (settled && !run.exam)
      await recordResults(
        tx,
        run,
        [
          {
            itemId: item.itemId,
            result: toQuestionAttempt(item.question, entry.response, !!prior?.hinted),
            languageSupport: !!prior?.languageSupport,
          },
        ],
        false,
        sources,
      );
  }
  return withSaved(answers, saved);
}
export async function writeRun(
  db: SocketDb,
  workspaceId: string,
  id: string,
  input: z.infer<typeof runWriteInput>,
  submit: boolean,
) {
  // Commit deadline reconciliation even when the following write is rejected.
  await settleDeadlines(db, workspaceId, id);
  return operation(
    db,
    workspaceId,
    input.operationId,
    { action: submit ? 'submit' : 'save-answers', id, input },
    async tx => {
      const run = await reconcileRun(tx, await ownRun(tx, workspaceId, id));
      if (run.state === 'submitted') {
        if (submit && !input.answers.length) return runView(tx, workspaceId, id);
        throw new ApiError(409, 'run_submitted', 'This run is submitted. Open its result.');
      }
      if (run.revision !== input.expectedRevision) throw conflict();
      // Everything the save, the finish and the view read, in one round trip after the run is locked.
      const r = await reads(tx, finishReads(tx, run));
      const answers = await saveBatch(tx, run, input, r);
      if (submit) {
        const finished = (await finalizeRun(tx, run, 'manual', { ...r, answers }))!;
        return viewOf(finished.run, { ...r, answers, attempt: [{ id: finished.attemptId }] });
      }
      const [saved] = await tx
        .update(learningRuns)
        .set({ revision: run.revision + 1, position: input.position })
        .where(eq(learningRuns.id, id))
        .returning();
      return viewOf(saved!, { ...r, answers });
    },
  );
}
export async function transition(
  db: SocketDb,
  workspaceId: string,
  id: string,
  input: z.infer<typeof transitionInput>,
) {
  // Commit deadline reconciliation even when the following write is rejected.
  await settleDeadlines(db, workspaceId, id);
  return operation(db, workspaceId, input.operationId, { action: 'transition', id, input }, async tx => {
    const run = await reconcileRun(tx, await ownRun(tx, workspaceId, id));
    if (run.exam)
      throw new ApiError(
        409,
        'exam_feedback_locked',
        'Exam feedback is available only after submitting the whole paper.',
      );
    if (run.state !== 'active' || run.revision !== input.expectedRevision) throw conflict();
    // Everything the action, the answers it carries and the view read, in one round trip.
    const r = await reads(tx, markReads(tx, run));
    const [set] = r.set;
    if (!set) throw notFound();
    const item = r.items.find(i => i.id === input.itemId);
    if (!item || (run.flashcardReview && !run.flashcardReview.itemIds.includes(item.id))) throw notFound();
    const selfMarked = item.question.format === 'flashcard' || item.question.format === 'self-check';
    if (
      (input.action === 'reveal' && !selfMarked) ||
      (input.action === 'hint' && (!set.hintsAllowed || selfMarked)) ||
      (input.action === 'check' && (set.feedback !== 'immediate' || selfMarked)) ||
      (input.action === 'language' && item.question.format === 'flashcard')
    )
      throw new ApiError(400, 'invalid_transition', 'This action is unavailable for this question.');
    const answers = input.answers?.length
      ? await saveBatch(tx, run, { ...input, answers: input.answers, position: run.position }, r)
      : r.answers;
    const prior = answers.find(a => a.itemId === item.id);
    if (
      input.action === 'reveal' &&
      item.question.format === 'self-check' &&
      !(
        (prior?.response.kind === 'text' && prior.response.text.trim()) ||
        (prior?.response.kind === 'self-check' && prior.response.text.trim())
      )
    )
      throw new ApiError(409, 'answer_required', 'Write your answer before you see the model answer.');
    // Language support counts only before the answer is checked: afterwards it is reading, not help.
    const settledAlready = input.action === 'language' && !!prior?.checked;
    if (settledAlready && !input.answers?.length) return viewOf(run, r);
    const flag =
      input.action === 'check'
        ? { checked: true }
        : input.action === 'reveal'
          ? { revealed: true }
          : input.action === 'language'
            ? { languageSupport: true }
            : { hinted: true };
    const flagged = settledAlready
      ? []
      : await tx
          .insert(runAnswers)
          .values({
            workspaceId,
            courseId: run.courseId,
            runId: id,
            setId: set.id,
            itemId: item.id,
            response: { kind: 'none' },
            ...flag,
          })
          .onConflictDoUpdate({ target: [runAnswers.runId, runAnswers.itemId], set: flag })
          .returning();
    // A checked answer is marked now, so learner state follows the student through the run.
    if (input.action === 'check')
      await recordResults(
        tx,
        run,
        [
          {
            itemId: item.itemId,
            result: toQuestionAttempt(item.question, prior?.response ?? { kind: 'none' }, !!prior?.hinted),
            languageSupport: !!prior?.languageSupport,
          },
        ],
        set.purpose === 'tutor',
        r.sources,
      );
    const [saved] = await tx
      .update(learningRuns)
      .set({ revision: run.revision + 1 })
      .where(eq(learningRuns.id, id))
      .returning();
    return viewOf(saved!, { ...r, answers: withSaved(answers, flagged) });
  });
}
/** One second pass, with initial ratings retained as self-rated provenance. */
export async function revisitFlashcards(
  db: SocketDb,
  workspaceId: string,
  id: string,
  input: z.infer<typeof writeInput>,
) {
  return operation(db, workspaceId, input.operationId, { action: 'flashcard-review', id, input }, async tx => {
    const run = await ownRun(tx, workspaceId, id);
    if (run.state !== 'active' || run.revision !== input.expectedRevision) throw conflict();
    if (run.exam || run.flashcardReview)
      throw new ApiError(409, 'review_unavailable', 'This run cannot start another flashcard pass.');
    const items = await setQuestions(tx, workspaceId, run.setId);
    if (run.position !== items.length - 1)
      throw new ApiError(409, 'review_unavailable', 'Reach the last question before starting the second pass.');
    const answers = await tx.select().from(runAnswers).where(eq(runAnswers.runId, id));
    const firstRatings: NonNullable<LearningRun['flashcardReview']>['firstRatings'] = {};
    const itemIds = items
      .filter(item => {
        const answer = answers.find(a => a.itemId === item.id)?.response;
        if (item.question.format !== 'flashcard' || answer?.kind !== 'self-rating') return false;
        firstRatings[item.question.id] = answer;
        return answer.rating === 'again' || answer.rating === 'hard';
      })
      .map(item => item.id);
    if (!itemIds.length) throw new ApiError(409, 'review_unavailable', 'No difficult cards need a second pass.');
    await tx
      .update(runAnswers)
      .set({ checked: false, revealed: false })
      .where(and(eq(runAnswers.runId, id), inArray(runAnswers.itemId, itemIds)));
    await tx
      .update(learningRuns)
      .set({ flashcardReview: { itemIds, firstRatings }, position: 0, revision: run.revision + 1 })
      .where(eq(learningRuns.id, id));
    return runView(tx, workspaceId, id);
  });
}
export async function history(db: Db, workspaceId: string, courseId: string, limit: number, cursor?: string) {
  await getCourse(db, workspaceId, courseId);
  const completed = sql<string>`${learningAttempts.snapshot}->>'completedAt'`;
  const [pivot] = cursor
    ? await db
        .select({ at: completed })
        .from(learningAttempts)
        .where(
          and(
            eq(learningAttempts.workspaceId, workspaceId),
            eq(learningAttempts.courseId, courseId),
            eq(learningAttempts.id, cursor),
          ),
        )
    : [];
  if (cursor && !pivot) throw notFound();
  const rows = await db
    .select({ id: learningAttempts.id, snapshot: learningAttempts.snapshot })
    .from(learningAttempts)
    .where(
      and(
        eq(learningAttempts.workspaceId, workspaceId),
        eq(learningAttempts.courseId, courseId),
        pivot ? sql`(${completed}, ${learningAttempts.id}) < (${pivot.at}, ${cursor}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(completed), desc(learningAttempts.id))
    .limit(limit + 1);
  const current = rows.slice(0, limit).map(r => r.snapshot);
  return {
    attempts: current.map(a => ({
      id: a.id,
      title: a.title,
      completedAt: a.completedAt,
      marksAwarded: a.marksAwarded,
      marksAvailable: a.marksAvailable,
    })),
    nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
  };
}
export async function attempt(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select({ snapshot: learningAttempts.snapshot })
    .from(learningAttempts)
    .where(and(eq(learningAttempts.workspaceId, workspaceId), eq(learningAttempts.id, id)));
  if (!row) throw notFound();
  return row.snapshot;
}
export async function activeRuns(db: Db, workspaceId: string, courseId: string, limit: number, cursor?: string) {
  await getCourse(db, workspaceId, courseId);
  // The questions a tutor session posed live in the session, not among runs to resume.
  const rows = await db
    .select({
      id: learningRuns.id,
      title: learningRuns.title,
      startedAt: learningRuns.startedAt,
      revision: learningRuns.revision,
      exam: sql<boolean>`${learningRuns.exam} is not null`,
      total: sql<number>`(select count(*)::int from ${setItems} where ${setItems.setId} = ${learningRuns.setId})`,
      answered: sql<number>`(select count(*)::int from ${runAnswers} where ${runAnswers.runId} = ${learningRuns.id})`,
    })
    .from(learningRuns)
    .innerJoin(learningSets, eq(learningSets.id, learningRuns.setId))
    .where(
      and(
        eq(learningRuns.workspaceId, workspaceId),
        eq(learningRuns.courseId, courseId),
        eq(learningRuns.state, 'active'),
        ne(learningSets.purpose, 'tutor'),
        cursor ? gt(learningRuns.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(learningRuns.id))
    .limit(limit + 1);
  return { runs: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

/** Drops an unfinished run and its saved answers. Answers already marked stay in the learning record. */
export async function dropRun(db: SocketDb, workspaceId: string, id: string, input: z.infer<typeof writeInput>) {
  return operation(db, workspaceId, input.operationId, { action: 'drop-run', id, input }, async tx => {
    const run = await ownRun(tx, workspaceId, id);
    if (run.state !== 'active' || run.revision !== input.expectedRevision) throw conflict();
    await tx.delete(learningRuns).where(and(eq(learningRuns.workspaceId, workspaceId), eq(learningRuns.id, id)));
    return { id, courseId: run.courseId };
  });
}

/**
 * Submit a run: mark every answer, save the attempt and complete a planned session it does. A write
 * that finishes a run passes what it already read, with its own answers saved, so finishing reads
 * nothing more. Returns the submitted run and its attempt.
 */
export async function finalizeRun(
  tx: Transaction,
  run: typeof learningRuns.$inferSelect,
  finish: 'manual' | 'expired',
  read?: FinishRows,
) {
  if (run.state === 'submitted') return null;
  const completedAt = new Date();
  const r = read ?? (await reads(tx, finishReads(tx, run)));
  const [set] = r.set;
  if (!set) throw notFound();
  const topicId = r.topic[0]?.topicId;
  const answered = r.items.map(item => {
    const a = r.answers.find(a => a.itemId === item.id);
    return {
      itemId: item.itemId,
      question: inTopic(item.question, topicId),
      result: toQuestionAttempt(item.question, a?.response ?? { kind: 'none' }, !!a?.hinted),
      languageSupport: !!a?.languageSupport,
    };
  });
  const questions = answered.map(({ question, result }) => ({ question, result }));
  const plannedSessionId =
    run.plannedSessionId ?? matchingSession(run, topicId, r.planned, r.prefs[0]?.timezone ?? 'UTC');
  const snapshot: LearningAttempt = {
    id: crypto.randomUUID(),
    runId: run.id,
    courseId: run.courseId,
    title: run.title,
    startedAt: run.startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    markingVersion: 'objective-v2',
    flashcardReview: run.flashcardReview,
    questions,
    ...attemptTotals(questions.map(q => q.result)),
    exam: run.exam,
    plannedSessionId: plannedSessionId ?? undefined,
    remediatesAttemptId: set.remediatesAttemptId ?? undefined,
    ...(run.exam ? { finish } : {}),
  };
  await recordResults(tx, run, answered, false, r.sources);
  await tx.insert(learningAttempts).values({
    id: snapshot.id,
    workspaceId: run.workspaceId,
    courseId: run.courseId,
    runId: run.id,
    setId: run.setId,
    snapshot,
  });
  const [submitted] = await tx
    .update(learningRuns)
    .set({ revision: run.revision + 1, state: 'submitted', completedAt })
    .where(eq(learningRuns.id, run.id))
    .returning();
  if (plannedSessionId) {
    const [planned] = await tx
      .select()
      .from(plannedSessions)
      .where(
        and(
          eq(plannedSessions.workspaceId, run.workspaceId),
          eq(plannedSessions.courseId, run.courseId),
          eq(plannedSessions.id, plannedSessionId),
        ),
      )
      .for('update');
    if (planned && !planned.content.completedBy)
      await tx
        .update(plannedSessions)
        .set({
          content: {
            ...planned.content,
            status: 'completed',
            completedBy: snapshot.id,
            completedAt: completedAt.toISOString(),
          },
          revision: planned.revision + 1,
        })
        .where(eq(plannedSessions.id, planned.id));
  }
  await bumpPlanner(tx, run.workspaceId);
  return { run: submitted!, attemptId: snapshot.id };
}
/**
 * A run started outside the plan still does today's planned session for the same work: the
 * course, the kind of activity, and the run's topic, or any topic when the session names none.
 * `planned` holds the course's sessions around today, read with the rest of the finish.
 */
function matchingSession(
  run: typeof learningRuns.$inferSelect,
  topicId: string | null | undefined,
  planned: FinishRows['planned'],
  timezone: string,
) {
  const today = zonedParts(new Date(), timezone).date;
  const kinds = run.exam ? ['exam'] : ['practice', 'flashcards', 'review'];
  const match = planned
    .filter(r => r.date === today)
    .map(r => r.content)
    .filter(s => s.status === 'planned' && !s.completedBy && kinds.includes(s.activity))
    .sort((a, b) => a.startMinutes - b.startMinutes)
    .find(s => (topicId ? s.topicIds.includes(topicId) : false) || s.topicIds.length === 0);
  return match?.id;
}
export async function reconcileRun(tx: Transaction, run: typeof learningRuns.$inferSelect) {
  if (run.state !== 'active' || !run.exam) return run;
  const now = Date.now();
  if (run.deadlineAt && run.deadlineAt.getTime() <= now) {
    await finalizeRun(tx, run, 'expired');
    return ownRun(tx, run.workspaceId, run.id);
  }
  const exam = structuredClone(run.exam);
  let changed = false;
  for (const [sectionId, deadline] of Object.entries(exam.sectionDeadlines)) {
    if (new Date(deadline).getTime() <= now && !exam.lockedSectionIds.includes(sectionId)) {
      exam.lockedSectionIds.push(sectionId);
      exam.sectionOutcomes.push({ sectionId, ended: 'expired', endedAt: deadline });
      changed = true;
    }
  }
  if (changed && exam.configSnapshot.sections.every(s => exam.lockedSectionIds.includes(s.id))) {
    await finalizeRun(tx, { ...run, exam }, 'expired');
    return ownRun(tx, run.workspaceId, run.id);
  }
  if (changed) {
    const [next] = await tx
      .update(learningRuns)
      .set({ exam, revision: run.revision + 1 })
      .where(eq(learningRuns.id, run.id))
      .returning();
    return next!;
  }
  return run;
}
export async function reconcileExams(db: SocketDb) {
  const due = await db
    .select({ id: learningRuns.id, workspaceId: learningRuns.workspaceId })
    .from(learningRuns)
    .where(and(eq(learningRuns.state, 'active'), lte(learningRuns.deadlineAt, new Date())))
    .orderBy(asc(learningRuns.deadlineAt), asc(learningRuns.id))
    .limit(25);
  for (const row of due)
    await transaction(db, async tx => {
      await reconcileRun(tx, await ownRun(tx, row.workspaceId, row.id));
    });
  return { reconciled: due.length };
}

export async function validatePlannedLink(
  tx: Transaction,
  workspaceId: string,
  courseId: string,
  id: string,
  exam: boolean,
) {
  const [row] = await tx
    .select()
    .from(plannedSessions)
    .where(
      and(
        eq(plannedSessions.workspaceId, workspaceId),
        eq(plannedSessions.courseId, courseId),
        eq(plannedSessions.id, id),
      ),
    );
  if (
    !row ||
    (exam ? row.content.activity !== 'exam' : !['practice', 'flashcards', 'review'].includes(row.content.activity))
  )
    throw notFound();
  return row;
}

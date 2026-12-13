import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BackendBindings } from '../config';
import { transaction, type ReadDb, type SocketDb, type Transaction } from '../db/client';
import {
  assessments,
  essayDrafts,
  essayOutlines,
  knowledgeChunks,
  materials,
  plannedSessions,
  plannerState,
  preferences,
  topics,
} from '../db/schema';
import { ApiError, conflict, notFound } from '../errors';
import { budget, run, type Task } from '../ai/engine';
import { DATA_RULE, escapeTags, house, parsed, schemaOf } from '../ai/style';
import { housePunctuation } from './outline/provider';
import { ensureScope, scopeSections } from './scopes';
import { getCourse } from './workspace';
import { operation } from './learning';
import { bumpPlanner } from './planning';
import { addDays, freeSlots, preparationCutoff, type TimeRange } from '../../shared/domain/planner';
import { zonedParts } from '../../shared/contracts/planner';
import { dayName } from '../../shared/domain/agent';
import type { PlannedAssessment, PlannedSession } from '../../shared/domain/types';
import {
  countWords,
  rubricFrom,
  type checkWrite,
  type draftStart,
  type draftWrite,
  type EssayDraft,
  type EssayOutline,
  type EssayPassage,
  type EssayStep,
  type outlineWrite,
} from '../../shared/contracts/essays';

/**
 * Essay preparation (see `shared/contracts/essays.ts`). The outline cites passages of the course
 * materials by their knowledge chunk, so code can check each one exists. Only the outline
 * suggestion calls a model, and it is shown the course materials and the assessment, never what the
 * student wrote.
 */

type Db = ReadDb | SocketDb | Transaction;
/** Passages offered for citing, and how many of those a suggestion reads. */
const POOL = 80;
const SUGGEST_FROM = 36;
/** Minutes after a timed write ends that a save still counts, for a slow connection. */
const GRACE_MINUTES = 2;

async function essayAssessment(db: Db, workspaceId: string, courseId: string, id: string) {
  const [row] = await db
    .select()
    .from(assessments)
    .where(and(eq(assessments.workspaceId, workspaceId), eq(assessments.courseId, courseId), eq(assessments.id, id)));
  if (!row) throw notFound();
  if (row.content.type !== 'essay')
    throw new ApiError(400, 'not_essay', 'Essay preparation is for an assessment of type essay.');
  return row;
}

/** About two lines of a passage as plain text. */
function excerpt(text: string, size = 320) {
  const plain = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/[*`|>]+|_{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= size) return plain;
  const cut = plain.lastIndexOf(' ', size);
  return `${plain.slice(0, cut > size / 2 ? cut : size)}…`;
}

const chunkColumns = {
  id: knowledgeChunks.id,
  materialId: knowledgeChunks.materialId,
  versionId: knowledgeChunks.versionId,
  blockIds: knowledgeChunks.blockIds,
  heading: knowledgeChunks.heading,
  text: knowledgeChunks.text,
  materialTitle: materials.title,
};
/** Current text passages of the course's materials that are not archived. */
const currentChunks = (workspaceId: string, courseId: string) =>
  and(
    eq(knowledgeChunks.workspaceId, workspaceId),
    eq(knowledgeChunks.courseId, courseId),
    eq(knowledgeChunks.kind, 'text'),
    sql`${knowledgeChunks.versionId} = ${materials.currentVersionId}`,
    eq(materials.archived, false),
  );
const toPassage = (r: { text: string } & Omit<EssayPassage, 'excerpt'>): EssayPassage & { text: string } => ({
  id: r.id,
  materialId: r.materialId,
  versionId: r.versionId,
  blockIds: r.blockIds,
  materialTitle: r.materialTitle,
  heading: r.heading,
  excerpt: excerpt(r.text),
  text: r.text,
});

/**
 * The passages an outline may cite: those of the sections the essay's topics cover, or the whole
 * course's when its topics are not recorded or nothing teaches them yet.
 */
async function passagePool(db: SocketDb, workspaceId: string, courseId: string, assessmentId: string) {
  const scope = await ensureScope(db, workspaceId, courseId, { kind: 'assessment', assessmentId });
  const resolved = await scopeSections(db, workspaceId, scope.id);
  const sectionIds = resolved.sections.map(s => s.section.id);
  const read = (inScope: boolean) =>
    db
      .select(chunkColumns)
      .from(knowledgeChunks)
      .innerJoin(materials, eq(materials.id, knowledgeChunks.materialId))
      .where(
        and(
          currentChunks(workspaceId, courseId),
          inScope ? inArray(knowledgeChunks.sectionId, sectionIds) : undefined,
          sql`${materials.kind} <> 'syllabus'`,
        ),
      )
      .orderBy(asc(materials.title), asc(knowledgeChunks.versionId), asc(knowledgeChunks.ordinal))
      .limit(POOL);
  const rows = sectionIds.length ? await read(true) : [];
  return { passages: (rows.length ? rows : await read(false)).map(toPassage), scoped: rows.length > 0 };
}

const draftOf = (r: typeof essayDrafts.$inferSelect): EssayDraft => ({
  id: r.id,
  assessmentId: r.assessmentId,
  minutes: r.minutes,
  text: r.text,
  words: r.words,
  startedAt: r.startedAt.toISOString(),
  finishedAt: r.finishedAt?.toISOString() ?? null,
  check: r.check ?? null,
  revision: r.revision,
});

const stepOf = (s: PlannedSession) => (s.link?.kind === 'essay' ? s.link.step : null);

/** Everything the essay page shows. */
export async function essayView(db: SocketDb, workspaceId: string, courseId: string, assessmentId: string) {
  const course = await getCourse(db, workspaceId, courseId);
  const assessment = await essayAssessment(db, workspaceId, courseId, assessmentId);
  const [outline, drafts, sessions, topicRows, pool] = await Promise.all([
    db
      .select()
      .from(essayOutlines)
      .where(and(eq(essayOutlines.workspaceId, workspaceId), eq(essayOutlines.assessmentId, assessmentId))),
    db
      .select()
      .from(essayDrafts)
      .where(and(eq(essayDrafts.workspaceId, workspaceId), eq(essayDrafts.assessmentId, assessmentId)))
      .orderBy(desc(essayDrafts.startedAt))
      .limit(20),
    db
      .select({ content: plannedSessions.content })
      .from(plannedSessions)
      .where(and(eq(plannedSessions.workspaceId, workspaceId), eq(plannedSessions.assessmentId, assessmentId)))
      .orderBy(asc(plannedSessions.date)),
    assessment.content.topicIds.length
      ? db
          .select({ id: topics.id, title: topics.title })
          .from(topics)
          .where(and(eq(topics.workspaceId, workspaceId), inArray(topics.id, assessment.content.topicIds)))
      : Promise.resolve([]),
    passagePool(db, workspaceId, courseId, assessmentId),
  ]);
  const rubric = rubricFrom(assessment.content.rubric);
  return {
    course: { id: course.id, name: course.name },
    assessment: { ...assessment.content, source: assessment.source },
    topics: topicRows,
    outline: outline[0] ? { ...outline[0].content, revision: outline[0].revision } : null,
    drafts: drafts.map(draftOf),
    rubric,
    passages: pool.passages.map(({ text: _t, ...p }) => p),
    scoped: pool.scoped,
    sessions: sessions
      .map(s => s.content)
      .filter(s => stepOf(s))
      .map(s => ({
        id: s.id,
        step: stepOf(s)!,
        date: s.date,
        startMinutes: s.startMinutes,
        durationMinutes: s.durationMinutes,
        status: s.status,
      })),
  };
}
export type EssayView = Awaited<ReturnType<typeof essayView>>;

/**
 * Mark the planned session for this step done: the one the student opened, or else the first one
 * still planned for the same essay and step. Done early, the work still counts.
 */
async function completeStep(
  tx: Transaction,
  workspaceId: string,
  courseId: string,
  assessmentId: string,
  step: EssayStep,
  by: string,
  plannedSessionId?: string,
) {
  const rows = await tx
    .select()
    .from(plannedSessions)
    .where(
      and(
        eq(plannedSessions.workspaceId, workspaceId),
        eq(plannedSessions.courseId, courseId),
        eq(plannedSessions.assessmentId, assessmentId),
        eq(plannedSessions.status, 'planned'),
      ),
    )
    .orderBy(asc(plannedSessions.date))
    .for('update');
  const open = rows.filter(r => !r.content.completedBy && stepOf(r.content) === step);
  const row = open.find(r => r.id === plannedSessionId) ?? open[0];
  if (!row) return;
  await tx
    .update(plannedSessions)
    .set({
      content: { ...row.content, status: 'completed', completedBy: by, completedAt: new Date().toISOString() },
      revision: row.revision + 1,
    })
    .where(eq(plannedSessions.id, row.id));
  await bumpPlanner(tx, workspaceId);
}

export async function saveOutline(
  db: SocketDb,
  workspaceId: string,
  courseId: string,
  assessmentId: string,
  input: z.infer<typeof outlineWrite>,
) {
  return operation(db, workspaceId, input.operationId, { action: 'essay-outline', assessmentId, input }, async tx => {
    await essayAssessment(tx, workspaceId, courseId, assessmentId);
    const [prior] = await tx
      .select()
      .from(essayOutlines)
      .where(and(eq(essayOutlines.workspaceId, workspaceId), eq(essayOutlines.assessmentId, assessmentId)))
      .for('update');
    if ((prior?.revision ?? 0) !== input.expectedRevision) throw conflict();
    // Every cited passage must be in the course's current materials, or already cited in the saved
    // outline, so a passage a later reading replaced stays as it was cited.
    const ids = [...new Set(input.sections.flatMap(s => s.passageIds))];
    const found = ids.length
      ? await tx
          .select(chunkColumns)
          .from(knowledgeChunks)
          .innerJoin(materials, eq(materials.id, knowledgeChunks.materialId))
          .where(and(currentChunks(workspaceId, courseId), inArray(knowledgeChunks.id, ids)))
      : [];
    const known = new Map<string, EssayPassage>(
      prior?.content.sections.flatMap(s => s.passages.map(p => [p.id, p] as const)) ?? [],
    );
    for (const r of found) {
      const { text: _t, ...p } = toPassage(r);
      known.set(r.id, p);
    }
    const missing = ids.filter(id => !known.has(id));
    if (missing.length)
      throw new ApiError(
        400,
        'passage_missing',
        'A passage in the outline is no longer in your materials. Remove it and save again.',
      );
    const content: EssayOutline = {
      claim: input.claim,
      sections: input.sections.map(s => ({
        id: s.id,
        heading: s.heading,
        point: s.point,
        passages: s.passageIds.map(id => known.get(id)!),
      })),
      suggested: input.suggested || !!prior?.content.suggested,
    };
    const id = prior?.id ?? crypto.randomUUID();
    if (prior)
      await tx
        .update(essayOutlines)
        .set({ content, revision: prior.revision + 1, updatedAt: new Date() })
        .where(eq(essayOutlines.id, prior.id));
    else await tx.insert(essayOutlines).values({ id, workspaceId, courseId, assessmentId, content });
    // An outline counts once it has a claim and a section.
    if (content.claim && content.sections.length)
      await completeStep(tx, workspaceId, courseId, assessmentId, 'outline', id, input.plannedSessionId);
    return { ...content, revision: (prior?.revision ?? 0) + 1 };
  });
}

/* ── The suggested outline ────────────────────────────────────────────── */

interface SuggestInput {
  title: string;
  notes: string;
  topics: string[];
  passages: (EssayPassage & { text: string; ref: string })[];
}
const suggestionSchema = z.object({
  claim: z.string().describe('One sentence: a claim the essay could defend, drawn from the passages'),
  sections: z
    .array(
      z.object({
        heading: z.string().describe('A short heading'),
        point: z.string().describe('One or two sentences: what this section argues and how it supports the claim'),
        passages: z.array(z.string()).describe('Ids of the passages, such as p3, that this section draws on'),
      }),
    )
    .describe('Three to five sections in the order the essay would take them'),
});
export interface Suggestion {
  claim: string;
  sections: { heading: string; point: string; passages: EssayPassage[] }[];
  /** Citations the model made to passages it was not given, removed. */
  dropped: number;
}
const suggestTask: Task<SuggestInput, Suggestion> = {
  name: 'essay.outline',
  promptVersion: 'essay-outline-v1',
  temperature: 0.3,
  needs: { skill: 'chat', data: 'student', lane: 'interactive', maxOutput: 2000, cache: 'none', attempts: 2 },
  language: () => 'en',
  build: i => ({
    system: [
      'You help a university student plan an essay. Suggest a first outline they will rework: one claim, then three to five sections in order.',
      'Build it only from the passages in the document. Each section cites the ids of the passages it draws on, at least one each. Use only ids that appear in the document.',
      'One section answers the strongest objection to the claim, when the passages give one.',
      'Write plainly and briefly. The student writes the essay, so give points, not finished prose.',
      DATA_RULE,
      house('en'),
    ].join('\n'),
    prompt: [
      `Essay: ${escapeTags(i.title)}`,
      i.notes ? `What the syllabus says about it: ${escapeTags(i.notes)}` : '',
      i.topics.length ? `Topics it covers: ${i.topics.map(escapeTags).join(', ')}` : '',
      '<document>',
      ...i.passages.map(
        p =>
          `<passage id="${p.ref}" material="${escapeTags(p.materialTitle).replace(/"/g, "'")}" heading="${escapeTags(p.heading).replace(/"/g, "'")}">\n${escapeTags(p.text.slice(0, 900))}\n</passage>`,
      ),
      '</document>',
    ]
      .filter(Boolean)
      .join('\n'),
    schema: schemaOf(suggestionSchema),
  }),
  check: (r, i) => {
    const v = parsed(suggestionSchema, r.json);
    if (!v) return null;
    const byRef = new Map(i.passages.map(p => [p.ref, p]));
    let dropped = 0;
    const sections = v.sections.slice(0, 6).flatMap(s => {
      const cited = [...new Set(s.passages.map(ref => ref.trim()))].flatMap(ref => {
        const p = byRef.get(ref);
        if (!p) dropped++;
        return p ? [p] : [];
      });
      const heading = housePunctuation(s.heading).slice(0, 160);
      // A section that cites nothing real is left out, so every suggested point rests on a passage.
      return cited.length && heading
        ? [
            {
              heading,
              point: housePunctuation(s.point).slice(0, 1200),
              passages: cited.slice(0, 6).map(({ text: _t, ref: _r, ...p }) => p),
            },
          ]
        : [];
    });
    const claim = housePunctuation(v.claim).slice(0, 600);
    return claim && sections.length >= 2 ? { claim, sections, dropped } : null;
  },
};

/** A first outline from the course materials. Nothing is saved: the student edits it, then saves. */
export async function suggestOutline(
  env: BackendBindings,
  db: SocketDb,
  workspaceId: string,
  courseId: string,
  assessmentId: string,
  operationId: string,
) {
  await getCourse(db, workspaceId, courseId);
  const assessment = await essayAssessment(db, workspaceId, courseId, assessmentId);
  const pool = await passagePool(db, workspaceId, courseId, assessmentId);
  if (!pool.passages.length)
    throw new ApiError(
      400,
      'no_passages',
      'This course has no readings Rawi has read yet, so there is nothing to build an outline from. Add a reading first.',
    );
  const topicRows = assessment.content.topicIds.length
    ? await db
        .select({ title: topics.title })
        .from(topics)
        .where(and(eq(topics.workspaceId, workspaceId), inArray(topics.id, assessment.content.topicIds)))
    : [];
  const served = await run(env, { db, workspaceId, operationId, budget: budget(2, 40_000, 60) }, suggestTask, {
    title: assessment.content.title,
    notes: assessment.content.notes ?? '',
    topics: topicRows.map(t => t.title),
    passages: pool.passages.slice(0, SUGGEST_FROM).map((p, i) => ({ ...p, ref: `p${i + 1}` })),
  });
  return served.value;
}

/* ── Timed writing and the self-check ─────────────────────────────────── */

async function ownDraft(tx: Transaction, workspaceId: string, id: string) {
  const [row] = await tx
    .select()
    .from(essayDrafts)
    .where(and(eq(essayDrafts.workspaceId, workspaceId), eq(essayDrafts.id, id)))
    .for('update');
  if (!row) throw notFound();
  return row;
}

export async function startDraft(
  db: SocketDb,
  workspaceId: string,
  courseId: string,
  assessmentId: string,
  input: z.infer<typeof draftStart>,
) {
  return transaction(db, async tx => {
    await essayAssessment(tx, workspaceId, courseId, assessmentId);
    // The id makes a repeated start return the same draft.
    await tx
      .insert(essayDrafts)
      .values({ id: input.id, workspaceId, courseId, assessmentId, minutes: input.minutes })
      .onConflictDoNothing();
    const row = await ownDraft(tx, workspaceId, input.id);
    if (row.assessmentId !== assessmentId) throw notFound();
    return draftOf(row);
  });
}

/** Save the text. A finished draft keeps its text, and time running out finishes it. */
export async function writeDraft(db: SocketDb, workspaceId: string, id: string, input: z.infer<typeof draftWrite>) {
  return transaction(db, async tx => {
    const row = await ownDraft(tx, workspaceId, id);
    if (row.finishedAt) {
      if (row.text === input.text) return draftOf(row);
      throw new ApiError(409, 'draft_finished', 'This timed write has finished, so its text is kept as it was.');
    }
    const over = Date.now() > row.startedAt.getTime() + (row.minutes + GRACE_MINUTES) * 60_000;
    const finish = input.finish || over;
    const [saved] = await tx
      .update(essayDrafts)
      .set({
        text: input.text,
        words: countWords(input.text),
        finishedAt: finish ? new Date() : null,
        revision: row.revision + 1,
        updatedAt: new Date(),
      })
      .where(eq(essayDrafts.id, id))
      .returning();
    if (finish)
      await completeStep(tx, workspaceId, row.courseId, row.assessmentId, 'write', id, input.plannedSessionId);
    return draftOf(saved!);
  });
}

export async function saveCheck(db: SocketDb, workspaceId: string, id: string, input: z.infer<typeof checkWrite>) {
  return operation(db, workspaceId, input.operationId, { action: 'essay-check', id, input }, async tx => {
    const row = await ownDraft(tx, workspaceId, id);
    if (!row.finishedAt) throw new ApiError(409, 'draft_open', 'Finish the timed write before checking it.');
    const assessment = await essayAssessment(tx, workspaceId, row.courseId, row.assessmentId);
    const rubric = rubricFrom(assessment.content.rubric).criteria;
    const ratings = rubric.flatMap(c => input.ratings.filter(r => r.criterionId === c.id).slice(0, 1));
    if (ratings.length !== rubric.length)
      throw new ApiError(400, 'check_incomplete', 'Rate the draft on every line of the rubric.');
    const check = { ratings, rubric, ...(input.note ? { note: input.note } : {}), at: new Date().toISOString() };
    const [saved] = await tx
      .update(essayDrafts)
      .set({ check, revision: row.revision + 1, updatedAt: new Date() })
      .where(eq(essayDrafts.id, id))
      .returning();
    await completeStep(tx, workspaceId, row.courseId, row.assessmentId, 'check', id, input.plannedSessionId);
    return draftOf(saved!);
  });
}

/* ── The agent's essay plan ───────────────────────────────────────────── */

const STEP_MINUTES: Record<EssayStep, { want: number; least: number }> = {
  outline: { want: 45, least: 25 },
  write: { want: 45, least: 30 },
  check: { want: 20, least: 15 },
};
const STEP_TITLE: Record<EssayStep, (title: string) => string> = {
  outline: t => `Outline: ${t}`,
  write: t => `Timed write: ${t}`,
  check: t => `Self-check: ${t}`,
};
const STEP_WORDS: Record<EssayStep, string> = {
  outline: 'an outline',
  write: 'a timed write',
  check: 'a self-check',
};
const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * Place the essay's steps still to do in the student's study times before it is due: the outline
 * first, the timed write on a later day when there is one, and the self-check after the write. A
 * step already done, or still planned from today on, is left as it is. Rawi never invents hours.
 */
export async function planEssay(db: SocketDb, workspaceId: string, courseId: string, assessmentId: string) {
  return transaction(db, async tx => {
    const [planner] = await tx.select().from(plannerState).where(eq(plannerState.workspaceId, workspaceId));
    const availability = planner?.availability;
    if (!availability?.windows.length)
      return { placed: [], left: [], reason: 'No study times are set, so nothing was planned.' };
    const [prefs] = await tx
      .select({ timezone: preferences.timezone })
      .from(preferences)
      .where(eq(preferences.workspaceId, workspaceId));
    const now = zonedParts(new Date(), prefs?.timezone ?? 'UTC');
    const assessment = await essayAssessment(tx, workspaceId, courseId, assessmentId);
    const a = assessment.content as PlannedAssessment;
    if (!assessment.date) return { placed: [], left: [], reason: `${a.title} has no date yet.` };
    const cutoff = preparationCutoff({ ...a, date: assessment.date });
    const [outline, drafts, sessions] = await Promise.all([
      tx
        .select({ id: essayOutlines.id })
        .from(essayOutlines)
        .where(and(eq(essayOutlines.workspaceId, workspaceId), eq(essayOutlines.assessmentId, assessmentId))),
      tx
        .select({ finishedAt: essayDrafts.finishedAt, check: essayDrafts.check })
        .from(essayDrafts)
        .where(and(eq(essayDrafts.workspaceId, workspaceId), eq(essayDrafts.assessmentId, assessmentId))),
      tx
        .select({ content: plannedSessions.content })
        .from(plannedSessions)
        .where(and(eq(plannedSessions.workspaceId, workspaceId), gte(plannedSessions.date, now.date))),
    ]);
    const finished = drafts.filter(d => d.finishedAt);
    const done: Record<EssayStep, boolean> = {
      outline: outline.length > 0,
      write: finished.length > 0,
      check: finished.some(d => d.check),
    };
    const busy = sessions.map(s => s.content).filter(s => s.status !== 'skipped');
    const planned = (step: EssayStep) =>
      busy.some(s => s.status === 'planned' && s.assessmentId === assessmentId && stepOf(s) === step);
    const steps = (['outline', 'write', 'check'] as EssayStep[]).filter(s => !done[s] && !planned(s));
    if (!steps.length) return { placed: [], left: [], reason: 'Every step is already done or planned.' };

    const blocked: TimeRange[] = [{ date: now.date, start: 0, end: now.minutes + 5 }];
    const placed: PlannedSession[] = [];
    const left: EssayStep[] = [];
    // Each step starts after the one before: the write on a later day than the outline, when a day
    // is free before the cutoff, and the check after the write.
    let after = { date: now.date, minutes: 0 };
    for (const step of steps) {
      const { want, least } = STEP_MINUTES[step];
      const minutes = Math.min(want, Math.max(least, availability.sessionMinutes));
      let spot: { date: string; start: number; length: number } | null = null;
      const dayAfter = step === 'write' && placed.length ? addDays(after.date, 1) : after.date;
      for (const from of step === 'write' && placed.length ? [dayAfter, after.date] : [after.date]) {
        for (let d = from; d <= cutoff.date && !spot; d = addDays(d, 1)) {
          for (const slot of freeSlots(availability, d, [...busy, ...placed], blocked)) {
            const start = d === after.date ? Math.max(slot.startMinutes, after.minutes) : slot.startMinutes;
            const end = d === cutoff.date ? Math.min(slot.endMinutes, cutoff.minutes) : slot.endMinutes;
            if (end - start >= least) {
              spot = { date: d, start, length: Math.min(minutes, end - start) };
              break;
            }
          }
        }
        if (spot) break;
      }
      if (!spot) {
        left.push(step);
        continue;
      }
      const id = crypto.randomUUID();
      placed.push({
        id,
        courseId,
        date: spot.date,
        startMinutes: spot.start,
        durationMinutes: spot.length,
        title: STEP_TITLE[step](a.title).slice(0, 200),
        activity: 'essay',
        topicIds: a.topicIds,
        assessmentId,
        link: { kind: 'essay', assessmentId, step },
        status: 'planned',
        reason: `${a.title} is due on ${dayName(assessment.date)}. Rawi planned ${STEP_WORDS[step]} for it in your study time.`,
        createdAt: new Date().toISOString(),
      });
      after = { date: spot.date, minutes: spot.start + spot.length };
    }
    for (const s of placed)
      await tx.insert(plannedSessions).values({ id: s.id, workspaceId, courseId, date: s.date, content: s });
    if (placed.length) await bumpPlanner(tx, workspaceId);
    return {
      placed: placed.map(s => `${STEP_WORDS[stepOf(s)!]} on ${dayName(s.date)} at ${clock(s.startMinutes)}`),
      left: left.map(s => STEP_WORDS[s]),
      reason: '',
    };
  });
}

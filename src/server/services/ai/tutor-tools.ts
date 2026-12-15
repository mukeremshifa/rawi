import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { transaction } from '../../db/client';
import { courses, knowledgeChunks, plannerState } from '../../db/schema';
import { tool, ToolError, type ToolUse } from '../../ai/tools';
import { escapeTags } from '../../ai/style';
import { addDays, daysBetweenDates } from '../../../shared/domain/planner';
import type { NextMove } from '../../../shared/contracts/tutor';
import { retrieve, type Passage } from '../knowledge/retrieve';
import { saveSession } from '../planning';
import { addCheck, dayLabel, passageBlock, type TutorInput } from './tutor';

/**
 * The tutor's tools. Each one reuses a service the app already has, and code stays in charge of
 * what the student sees: passages a tool finds join the ones a citation may point at, a question
 * comes from the bank and is marked by code, and a hint is the one practice gives. What a tool does
 * that the student must see, such as a posed question, is collected on the turn and saved with the
 * reply. None of them is ever named to the student.
 */

type Use = ToolUse<TutorInput>;

/** Passages a tool returns at most, so one call cannot fill the context. */
const FOUND = 4;
const OPENED = 6;

/** Give new passages ids after every id the turn already has, and keep them for the citation check. */
function adopt(input: TutorInput, found: Omit<Passage, 'id'>[]) {
  const known = [...input.anchor, ...input.passages, ...input.effects.passages];
  const same = (a: Omit<Passage, 'id'>, b: Omit<Passage, 'id'>) =>
    a.versionId === b.versionId && a.blockIds.join() === b.blockIds.join();
  const out: Passage[] = [];
  for (const p of found) {
    const already = known.find(k => same(k, p));
    if (already) {
      if (!out.includes(already)) out.push(already);
      continue;
    }
    const passage = { ...p, id: `p${known.length + 1}` };
    known.push(passage);
    input.effects.passages.push(passage);
    out.push(passage);
  }
  return out;
}

/** The section a heading names, among the course's current sections. */
function sectionNamed(input: TutorInput, heading: string) {
  const want = heading.trim().toLowerCase();
  const name = (s: TutorInput['sections'][number]) => s.heading.toLowerCase();
  const found =
    input.sections.find(s => name(s) === want) ??
    input.sections.find(s => name(s).includes(want) || (name(s).length > 3 && want.includes(name(s))));
  if (!found)
    throw new ToolError(
      `No section is headed "${heading}". Use a heading from what the student is working on, or search the materials.`,
    );
  return found;
}

const searchMaterials = tool({
  name: 'search_materials',
  description:
    "Search the student's course materials for something the passages you were given do not cover, such as a term the student brings up. Returns passages with ids you can cite.",
  input: z.object({
    query: z.string().trim().min(2).max(200).describe('A short search query, in the language of the material'),
  }),
  run: async ({ query }, { env, ctx, input }: Use) => {
    const found = await retrieve(env, ctx, {
      courseId: input.ids.courseId,
      query,
      language: input.language,
      scope: input.scope ? { name: input.scope.name, sectionIds: new Set(input.ids.sectionIds) } : null,
    });
    const passages = adopt(
      input,
      found.passages
        .filter(p => !p.focus)
        .slice(0, FOUND)
        .map(({ id: _id, ...p }) => p),
    );
    if (!passages.length) return 'Nothing in the materials matches that search.';
    return `<course_material>\n${passageBlock(passages, !!input.scope)}\n</course_material>`;
  },
});

const openSection = tool({
  name: 'open_section',
  description:
    'Read one section of the course materials in full, by its heading, when a passage you have is too short to teach from. Returns its passages with ids you can cite.',
  input: z.object({ heading: z.string().trim().min(2).max(300) }),
  run: async ({ heading }, { ctx, input }: Use) => {
    const section = sectionNamed(input, heading);
    const rows = await ctx.db
      .select({
        versionId: knowledgeChunks.versionId,
        materialId: knowledgeChunks.materialId,
        blockIds: knowledgeChunks.blockIds,
        heading: knowledgeChunks.heading,
        text: knowledgeChunks.text,
        kind: knowledgeChunks.kind,
      })
      .from(knowledgeChunks)
      .where(
        and(
          eq(knowledgeChunks.workspaceId, ctx.workspaceId),
          eq(knowledgeChunks.sectionId, section.id),
          eq(knowledgeChunks.versionId, section.versionId),
        ),
      )
      .orderBy(asc(knowledgeChunks.ordinal))
      .limit(OPENED);
    if (!rows.length) throw new ToolError(`The section "${section.heading}" has no text Rawi can read yet.`);
    const passages = adopt(
      input,
      rows.map(r => ({
        ...r,
        materialTitle: section.material,
        sectionSummary: section.summary,
        inScope: !input.scope || input.ids.sectionIds.includes(section.id),
      })),
    );
    return `<course_material>\n${passageBlock(passages, !!input.scope)}\n</course_material>`;
  },
});

const poseQuestion = tool({
  name: 'pose_question',
  description:
    "Put one question from the student's question bank under your reply, marked by Rawi when they answer it. Use it when the student seems ready to be checked. Optionally name the section heading it should come from. Returns the question, never its answer.",
  input: z.object({ section: z.string().trim().max(300).optional() }),
  run: async ({ section }, { ctx, input }: Use) => {
    if (input.check && !input.check.result) throw new ToolError('A bank question is already open. Help with that one.');
    if (input.effects.check) throw new ToolError('A question is already set under this reply.');
    const focus = section ? sectionNamed(input, section).ref : undefined;
    const posed = await transaction(ctx.db, tx =>
      addCheck(tx, ctx.workspaceId, input.ids.sessionId, ctx.operationId!, focus),
    );
    if (!posed) throw new ToolError('The bank has no question on this yet. Ask one in your own words instead.');
    input.effects.check = posed;
    return {
      question: posed.prompt,
      note: 'It appears under your reply with its options. Introduce it in one short sentence and do not repeat it. Do not state or hint at its answer.',
    };
  },
});

/** Turns that already have the hint, so a second call is refused rather than run again. */
const hinted = new WeakSet<TutorInput>();

const giveHint = tool({
  name: 'give_hint',
  description:
    'Get the hint Rawi gives for the bank question the student has open, with the passage the question comes from. Put the hint in your own words. It never contains the answer.',
  input: z.object({}),
  run: async (_args, { ctx, input }: Use) => {
    const open = input.check && !input.check.result ? input.check : null;
    if (!open) throw new ToolError('No bank question is open. Give a hint in your own words.');
    if (hinted.has(input))
      throw new ToolError('The hint is already in an earlier give_hint result. Write your reply from it.');
    hinted.add(input);
    const hint =
      open.hint ?? 'This question has no written hint. Point to the idea it depends on without giving the answer.';
    // The passage the question was written from, so the nudge can point to it with a citation.
    const source = open.source;
    const rows = source?.blockIds.length
      ? await ctx.db
          .select({
            versionId: knowledgeChunks.versionId,
            materialId: knowledgeChunks.materialId,
            sectionId: knowledgeChunks.sectionId,
            blockIds: knowledgeChunks.blockIds,
            heading: knowledgeChunks.heading,
            text: knowledgeChunks.text,
            kind: knowledgeChunks.kind,
          })
          .from(knowledgeChunks)
          .where(
            and(
              eq(knowledgeChunks.workspaceId, ctx.workspaceId),
              eq(knowledgeChunks.versionId, source.versionId),
              sql`${knowledgeChunks.blockIds} ?| ${`{${source.blockIds.join(',')}}`}::text[]`,
            ),
          )
          .orderBy(asc(knowledgeChunks.ordinal))
          .limit(2)
      : [];
    const passages = adopt(
      input,
      rows.map(({ sectionId, ...r }) => {
        const section = input.sections.find(s => s.id === sectionId);
        return {
          ...r,
          materialTitle: section?.material ?? '',
          sectionSummary: section?.summary ?? null,
          inScope: !input.scope || (!!sectionId && input.ids.sectionIds.includes(sectionId)),
        };
      }),
    );
    return [
      `<hint>\n${escapeTags(hint)}\n</hint>`,
      passages.length
        ? `The question comes from this part of the student's materials, which holds its answer. You may point them to where it is, citing it, but never quote or state the part that answers the question.\n<course_material>\n${passageBlock(passages, !!input.scope)}\n</course_material>`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  },
});

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
/** Days ahead a review may be planned. */
const REVIEW_DAYS = 30;

/**
 * The date a review is asked for, worked out by code from the student's today: a date as written,
 * tomorrow, or a weekday, meaning the next one after today. The model never counts days itself.
 */
function reviewDate(day: string, today: string) {
  const asked = day.trim().toLowerCase();
  let date: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
    if (Number.isNaN(Date.parse(`${asked}T12:00:00Z`)) || addDays(asked, 0) !== asked)
      throw new ToolError(`${day} is not a date. Write it as YYYY-MM-DD.`);
    date = asked;
  } else if (asked === 'tomorrow') date = addDays(today, 1);
  else {
    const weekday = WEEKDAYS.indexOf(asked);
    if (weekday < 0)
      throw new ToolError('Give the day as a date such as 2026-12-17, as tomorrow, or as a weekday such as Thursday.');
    const ahead = (weekday - new Date(`${today}T12:00:00Z`).getUTCDay() + 7) % 7 || 7;
    date = addDays(today, ahead);
  }
  const days = daysBetweenDates(today, date);
  if (days < 1) throw new ToolError(`${dayLabel(date)} is not after today. Plan the review for a later day.`);
  if (days > REVIEW_DAYS) throw new ToolError(`Plan the review within ${REVIEW_DAYS} days of today.`);
  return date;
}

const scheduleReview = tool({
  name: 'schedule_review',
  description:
    "Plan a short review of what the student is working on, in their study times. Use it when they ask to come back to something, or when an idea is shaky and worth revisiting a few days from now. When the student names a day, pass that day as they said it, such as Thursday, and Rawi works out the date. Rawi places it in the student's own study hours.",
  input: z.object({
    day: z
      .string()
      .trim()
      .min(3)
      .max(20)
      .describe('A weekday such as Thursday, meaning the next one after today, tomorrow, or a date as YYYY-MM-DD'),
  }),
  run: async ({ day }, { ctx, input }: Use) => {
    if (input.effects.done.some(d => d.startsWith('Review planned')))
      throw new ToolError('A review is already planned in this reply.');
    const date = reviewDate(day, input.today);
    const [planner] = await ctx.db.select().from(plannerState).where(eq(plannerState.workspaceId, ctx.workspaceId));
    const availability = planner?.availability;
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const windows =
      availability?.exceptions.find(e => e.date === date)?.windows ??
      availability?.windows.filter(w => w.day === weekday) ??
      [];
    // Rawi never invents study hours, so without them it says so.
    if (!availability?.windows.length)
      throw new ToolError(
        'The student has not set study times, so no review can be placed. Suggest they set them in the planner.',
      );
    const window = [...windows].sort((a, b) => a.startMinutes - b.startMinutes)[0];
    if (!window) throw new ToolError(`The student has no study time on ${dayLabel(date)}. Try another day.`);
    const minutes = Math.max(10, Math.min(availability.sessionMinutes, window.endMinutes - window.startMinutes, 30));
    const title = `Review: ${input.scope?.name ?? input.focusLabel}`.slice(0, 200);
    await saveSession(ctx.db, ctx.workspaceId, {
      operationId: crypto.randomUUID(),
      expectedRevision: planner!.revision,
      id: crypto.randomUUID(),
      session: {
        courseId: input.ids.courseId,
        date,
        startMinutes: window.startMinutes,
        durationMinutes: minutes,
        title,
        activity: 'review',
        topicIds: input.ids.topicId ? [input.ids.topicId] : [],
        status: 'planned',
        locked: false,
      },
    });
    const when = `${dayLabel(date)} at ${clock(window.startMinutes)}`;
    input.effects.done.push(`Review planned for ${when}.`);
    return `Planned a ${minutes} minute review for ${when}. It is in the student's planner.`;
  },
});

const noteForLater = tool({
  name: 'note_for_later',
  description:
    "Add one line to the notes you read at the start of the student's next sessions in this course, such as a misconception to come back to or something they asked to revisit. Plain words about learning only.",
  input: z.object({ line: z.string().trim().min(5).max(300) }),
  run: async ({ line }, { ctx, input }: Use) => {
    if (input.effects.done.some(d => d.startsWith('Noted'))) throw new ToolError('One note per reply is enough.');
    const owned = and(eq(courses.workspaceId, ctx.workspaceId), eq(courses.id, input.ids.courseId));
    const [row] = await ctx.db.select({ notes: courses.tutorNotes }).from(courses).where(owned);
    if (row?.notes?.includes(line)) return 'The notes already say this.';
    await ctx.db
      .update(courses)
      .set({
        tutorNotes: sql`case when ${courses.tutorNotes} is null or ${courses.tutorNotes} = '' then ${line} else left(${courses.tutorNotes} || E'\n' || ${line}, 1500) end`,
        tutorNotesAt: new Date(),
      })
      .where(owned);
    input.effects.done.push('Noted for your next sessions.');
    return 'Noted.';
  },
});

const suggestNextStep = tool({
  name: 'suggest_next_step',
  description:
    'Offer the step the student should take after this reply as a button under it: explain a section, check them on a section, or wrap up the session. Use it when you can see what helps next.',
  input: z.object({
    step: z.enum(['explain', 'check', 'wrap_up']),
    section: z.string().trim().max(300).optional().describe('The section heading, for explain and check'),
  }),
  run: async ({ step, section }, { input }: Use) => {
    let next: NextMove;
    if (step === 'wrap_up') next = { label: 'Wrap up the session', end: true };
    else if (!section)
      next =
        step === 'check'
          ? { label: 'Ask me a question', text: 'Ask me a question.', action: 'check' }
          : { label: 'Explain the next idea', text: 'Explain the next idea.', action: 'explain' };
    else {
      const s = sectionNamed(input, section);
      next =
        step === 'check'
          ? {
              label: `Check me on "${s.heading}"`,
              text: `Ask me a question on "${s.heading}".`,
              action: 'check',
              focus: s.ref,
            }
          : { label: `Explain "${s.heading}"`, text: `Explain "${s.heading}".`, action: 'explain', focus: s.ref };
    }
    input.effects.next = next;
    return 'The button is set.';
  },
});

export const TUTOR_TOOLS = [
  searchMaterials,
  openSection,
  poseQuestion,
  giveHint,
  scheduleReview,
  noteForLater,
  suggestNextStep,
];

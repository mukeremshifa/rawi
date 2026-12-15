import { z } from 'zod';
import type { BackendBindings } from '../../config';
import type { SocketDb } from '../../db/client';
import { budget, run, type Task } from '../../ai/engine';
import { tool, ToolError, type Tool, type ToolUse } from '../../ai/tools';
import { DATA_RULE, escapeTags, house } from '../../ai/style';
import { addDays, daysBetweenDates } from '../../../shared/domain/planner';
import { calendarDate } from '../../../shared/contracts/planner';
import { dayName, inDays, type Decision, type PolicyCourse } from '../../../shared/domain/agent';
import type { AssessmentType } from '../../../shared/domain/types';

/**
 * The model's part of a run. Rules in code have already made a plan, which runs whatever happens
 * here. The model sees the same observation and that plan, and may propose more steps through
 * tools that wrap the agent's actions. A tool acts on nothing: it checks the proposal against the
 * observation, gives it a key, refuses it with a reason the model can act on, or accepts it into
 * the run's list. Code acts on the accepted steps after the loop, with the rules' steps, so a
 * model that fails or proposes nothing leaves the rules' plan as it was.
 *
 * To add an action: add its name to `AGENT_TOOLS`, write its executor in `tools.ts`, add a proposal
 * tool to `PROPOSALS` below that turns checked input into a `Decision` with a key, and place it in
 * `ACT_ORDER`. The essay plan (`plan_essay`) went in this way.
 */

export const PROPOSE_PROMPT_VERSION = 'agent-propose-v4';

/** Where an essay's preparation stands. The question is the student's own text. */
export interface EssayState {
  question: string | null;
  outline: { sections: number } | null;
  /** Finished timed writes, and whether one is still open. */
  drafts: number;
  open: boolean;
  latest: { words: number; on: string } | null;
  /** The newest self-check: when it was saved, its day, whether it rates the latest draft, and the criteria below Yes. */
  check: { at: string; on: string; latestDraft: boolean; notYet: string[]; partly: string[] } | null;
  /** Paragraphs the tutor gave feedback on, across the drafts. */
  feedback: number;
}

/** What the model is shown, from the run's observation. */
export interface Situation {
  today: string;
  weekStart: string;
  hasAvailability: boolean;
  firstLanguage: boolean;
  courses: (PolicyCourse & {
    /** Every dated assessment still to come, with or without a goal. */
    assessments: {
      id: string;
      title: string;
      type: AssessmentType;
      date: string;
      topicIds: string[];
      weightPercent?: number;
      /** For an essay, where its preparation stands. */
      essay?: EssayState;
    }[];
    /** Which assessment each goal works toward. */
    goalAssessment: Map<string, string>;
  })[];
  /** The rules' plan for this run. */
  plan: Decision[];
  /** Keys acted on before. */
  done: Set<string>;
  /** Steps done in the last week, so the model does not propose them again in other words. */
  recent: { tool: string; reason: string; on: string }[];
  /** Questions the agent asked lately and the reply the student tapped. */
  answers: { courseId: string | null; question: string; answer: string }[];
}

/** How far ahead an assessment makes the model worth asking. */
export const CONSULT_WITHIN = 14;
/** Steps the model may add to one run, and of those, how many may write questions. */
const MAX_STEPS = 8;
const MAX_PREPARE = 3;

interface Refs {
  course: Map<string, Situation['courses'][number]>;
  goal: Map<string, { courseId: string; id: string; title: string; date: string | null }>;
  assessment: Map<
    string,
    { courseId: string; id: string; title: string; type: AssessmentType; date: string; goaled: boolean }
  >;
  topic: Map<string, { courseId: string; id: string; title: string; level: string; due: number }>;
}

export interface ProposeInput {
  situation: Situation;
  refs: Refs;
  /** Filled by the tools: the steps code accepted, in the order proposed. */
  accepted: Decision[];
  proposed: number;
}

/** Short names for ids, so the model copies "t3" rather than a UUID. */
export function refsOf(s: Situation): Refs {
  const refs: Refs = { course: new Map(), goal: new Map(), assessment: new Map(), topic: new Map() };
  for (const c of s.courses) {
    refs.course.set(`c${refs.course.size + 1}`, c);
    for (const g of c.goals) refs.goal.set(`g${refs.goal.size + 1}`, { courseId: c.courseId, ...g });
    for (const a of c.assessments)
      refs.assessment.set(`a${refs.assessment.size + 1}`, {
        courseId: c.courseId,
        id: a.id,
        title: a.title,
        type: a.type,
        date: a.date,
        goaled: !c.ungoaled.some(u => u.id === a.id),
      });
    for (const t of c.topics)
      refs.topic.set(`t${refs.topic.size + 1}`, {
        courseId: c.courseId,
        id: t.topicId,
        title: t.title,
        level: t.level,
        due: t.due,
      });
  }
  return refs;
}
const refOf = <V extends { id?: string; courseId?: string }>(map: Map<string, V>, pick: (v: V) => boolean) =>
  [...map].find(([, v]) => pick(v))?.[0];

/** Whether anything is coming up that the model could help prepare for. */
export function worthAsking(s: Situation) {
  return s.courses.some(c =>
    c.assessments.some(a => {
      const days = daysBetweenDates(s.today, a.date);
      return days >= 0 && days <= CONSULT_WITHIN;
    }),
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = (list: string[]) =>
  list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
/** The most of a question the model reads. */
const QUESTION_SHOWN = 240;

/** One line on an essay's preparation, short enough to sit beside its assessment. */
export function essayLine(ref: string, e: EssayState) {
  const question = e.question
    ? `question "${escapeTags(e.question.length > QUESTION_SHOWN ? `${e.question.slice(0, QUESTION_SHOWN)}…` : e.question)}"`
    : 'no question entered yet';
  const outline = e.outline ? `an outline with ${plural(e.outline.sections, 'section')}` : 'no outline';
  const writes = e.latest
    ? `${plural(e.drafts, 'timed write')}, the latest ${plural(e.latest.words, 'word')} on ${dayName(e.latest.on)}`
    : 'no timed write';
  const parts = [`  Essay ${ref} preparation: ${question}, ${outline}, ${writes}${e.open ? ', one still open' : ''}.`];
  if (e.check) {
    const below = [
      e.check.notYet.length ? `Not yet on ${listed(e.check.notYet.map(escapeTags))}` : '',
      e.check.partly.length ? `Partly on ${listed(e.check.partly.map(escapeTags))}` : '',
    ].filter(Boolean);
    parts.push(
      `Latest self-check on ${dayName(e.check.on)}${e.check.latestDraft ? '' : ', of an earlier draft'}: ${below.length ? below.join('. ') : 'every criterion Yes'}.`,
    );
  } else if (e.latest) parts.push('No self-check yet.');
  if (e.feedback) parts.push(`Tutor feedback on ${plural(e.feedback, 'paragraph')}.`);
  return parts.join(' ');
}

const LEVEL: Record<string, string> = {
  'not-checked': 'not checked yet',
  shaky: 'shaky',
  learning: 'learning',
  secure: 'secure',
};

/** The observation as the model reads it. Titles come from the student's documents, so they are escaped. */
export function describe(s: Situation, refs: Refs) {
  const e = escapeTags;
  const lines: string[] = [];
  for (const [ref, c] of refs.course) {
    lines.push(`Course ${ref}: ${e(c.name)}`);
    const topicRef = (id: string) => refOf(refs.topic, t => t.id === id) ?? '';
    for (const a of c.assessments) {
      const goal = [...c.goalAssessment].find(([, aid]) => aid === a.id)?.[0];
      const gref = goal ? refOf(refs.goal, g => g.id === goal) : undefined;
      const days = daysBetweenDates(s.today, a.date);
      const aref = refOf(refs.assessment, x => x.id === a.id)!;
      lines.push(
        `  Assessment ${aref}: ${e(a.title)}, ${a.type}, on ${dayName(a.date)} (${inDays(days)})` +
          `${a.weightPercent ? `, ${a.weightPercent}% of the grade` : ''}` +
          `${a.topicIds.length ? `, covers ${a.topicIds.map(topicRef).filter(Boolean).join(', ')}` : ', topics not recorded'}` +
          `${gref ? `, goal ${gref}` : c.ungoaled.some(u => u.id === a.id) ? ', no goal yet' : ', the student closed or dropped its goal'}`,
      );
      if (a.essay) lines.push(essayLine(aref, a.essay));
    }
    for (const g of c.goals)
      if (!c.assessments.some(a => a.id === c.goalAssessment.get(g.id)))
        lines.push(
          `  Goal ${refOf(refs.goal, x => x.id === g.id)}: ${e(g.title)}${g.date ? ` on ${dayName(g.date)}` : ', no date'}`,
        );
    if (c.topics.length)
      lines.push(
        `  Topics: ${c.topics
          .map(
            t => `${topicRef(t.topicId)} ${e(t.title)} (${LEVEL[t.level]}${t.due ? `, ${t.due} due for review` : ''})`,
          )
          .join('. ')}`,
      );
    lines.push(
      `  Planned sessions in the planning week: ${c.plannedThisWeek}. Planned sessions missed in the last week: ${c.missed.length}.` +
        ` Glossary: ${c.glossaryReady ? 'ready' : 'not made'}.`,
    );
  }
  const courseRef = (id: string | null) => (id ? (refOf(refs.course, c => c.courseId === id) ?? '') : 'all');
  return [
    `Today is ${dayName(s.today)} (${s.today}). Rawi plans the week starting ${dayName(s.weekStart)}.`,
    `Study times: ${s.hasAvailability ? 'set' : 'not set, so no week can be planned'}. First language for a glossary: ${s.firstLanguage ? 'set' : 'not set'}.`,
    '<document>',
    ...lines,
    '',
    'The rules plan, which runs whatever you do:',
    ...(s.plan.length ? s.plan.map(d => `- ${d.tool} (${courseRef(d.courseId)}): ${e(d.reason)}`) : ['- nothing']),
    '',
    'Done in the last week:',
    ...(s.recent.length ? s.recent.map(r => `- ${r.on} ${r.tool}: ${e(r.reason)}`) : ['- nothing']),
    ...(s.answers.length
      ? [
          '',
          'Questions Rawi asked and the reply the student chose:',
          ...s.answers.map(a => `- (${courseRef(a.courseId)}) ${e(a.question)} Reply: ${e(a.answer)}`),
        ]
      : []),
    '</document>',
  ].join('\n');
}

/** Product text the model writes: plain, short, and without dashes or semicolons. */
const words = (max: number) => z.string().trim().min(2).max(max);
const reason = words(300).describe(
  'Why, in one or two plain sentences to the student, about Rawi in the third person, such as "The essay is in 5 days and covers two shaky topics, so Rawi wrote questions on them."',
);
function plain(text: string, what: string) {
  if (/[—–;]/.test(text) || text.includes('--'))
    throw new ToolError(`The ${what} uses a dash or a semicolon. Rewrite it with a comma or a full stop.`);
  if (/\b[cgat]\d{1,3}\b/.test(text))
    throw new ToolError(
      `The ${what} uses a reference such as t1. The student reads it, so name things by their titles.`,
    );
  return text;
}

function find<V>(map: Map<string, V>, ref: string, what: string, list: string): V {
  const v = map.get(ref.trim());
  if (!v) throw new ToolError(`No ${what} "${ref}". Use a ${what} reference from the document, such as ${list}.`);
  return v;
}

/** Accept a step unless its key was acted on, is in the rules' plan, or was already accepted. */
function accept(use: ToolUse<ProposeInput>, d: Omit<Decision, 'decidedBy' | 'reason'>, why: string) {
  const i = use.input;
  const r = plain(why, 'reason');
  if (i.situation.done.has(d.key)) throw new ToolError('Rawi already did this. Propose something else, or nothing.');
  if (i.situation.plan.some(p => p.key === d.key))
    throw new ToolError('The rules plan already does this, so it will run. Propose something else, or nothing.');
  if (i.accepted.some(p => p.key === d.key)) throw new ToolError('You already proposed this in this run.');
  if (i.accepted.length >= MAX_STEPS) throw new ToolError(`A run takes ${MAX_STEPS} proposed steps at most. Stop now.`);
  i.accepted.push({ ...d, reason: r, decidedBy: 'model' });
  return 'Accepted. It runs after you finish.';
}

const course = z.string().describe('A course reference, such as c1');

const PROPOSALS: Tool<ProposeInput>[] = [
  tool({
    name: 'set_goal',
    description: 'Make a goal of a dated assessment that has no goal yet. Rawi then works toward it.',
    input: z.object({ assessment: z.string().describe('An assessment reference, such as a1'), reason }),
    run: async ({ assessment, reason }, use: ToolUse<ProposeInput>) => {
      const a = find(use.input.refs.assessment, assessment, 'assessment', 'a1')!;
      if (a.goaled) throw new ToolError('That assessment already has a goal.');
      return accept(
        use,
        {
          tool: 'set_goal',
          courseId: a.courseId,
          key: `goal:${a.id}`,
          input: { assessmentId: a.id, title: a.title, date: a.date },
        },
        reason,
      );
    },
  }),
  tool({
    name: 'close_goal',
    description: 'Close a goal whose date has passed.',
    input: z.object({ goal: z.string().describe('A goal reference, such as g1'), reason }),
    run: async ({ goal, reason }, use: ToolUse<ProposeInput>) => {
      const g = find(use.input.refs.goal, goal, 'goal', 'g1')!;
      if (!g.date || g.date >= use.input.situation.today)
        throw new ToolError('Only a goal whose date has passed can be closed. The student closes the others.');
      return accept(
        use,
        { tool: 'close_goal', courseId: g.courseId, key: `close:${g.id}`, input: { goalId: g.id } },
        reason,
      );
    },
  }),
  tool({
    name: 'plan_week',
    description:
      'Plan study sessions for the planning week in the study times the student set. The planner puts nearer and heavier assessments and weaker topics first.',
    input: z.object({ reason }),
    run: async ({ reason }, use: ToolUse<ProposeInput>) => {
      const s = use.input.situation;
      if (!s.hasAvailability)
        throw new ToolError(
          'No study times are set, so no week can be planned. Rawi already asks the student for them.',
        );
      return accept(
        use,
        { tool: 'plan_week', courseId: null, key: `plan:${s.weekStart}:${s.today}`, input: { weekStart: s.weekStart } },
        reason,
      );
    },
  }),
  tool({
    name: 'prepare_questions',
    description: `Write new practice questions on one topic, aimed at its weakest sections. Once a topic a week. Slow, so at most ${MAX_PREPARE} topics a run, the ones that matter most for what is coming.`,
    input: z.object({ topic: z.string().describe('A topic reference, such as t3'), reason }),
    run: async ({ topic, reason }, use: ToolUse<ProposeInput>) => {
      const t = find(use.input.refs.topic, topic, 'topic', 't1')!;
      if (t.level === 'secure' && !t.due)
        throw new ToolError('That topic is secure with nothing due. Pick a weaker one.');
      if (use.input.accepted.filter(d => d.tool === 'prepare_questions').length >= MAX_PREPARE)
        throw new ToolError(`Questions are written for ${MAX_PREPARE} topics a run at most.`);
      return accept(
        use,
        {
          tool: 'prepare_questions',
          courseId: t.courseId,
          key: `prepare:topic:${t.id}:${use.input.situation.weekStart}`,
          input: { topicId: t.id },
        },
        reason,
      );
    },
  }),
  tool({
    name: 'prepare_glossary',
    description: "Gloss the terms a course defines in the student's first language. Only when one is set.",
    input: z.object({ course, reason }),
    run: async ({ course, reason }, use: ToolUse<ProposeInput>) => {
      const c = find(use.input.refs.course, course, 'course', 'c1')!;
      if (!use.input.situation.firstLanguage) throw new ToolError('No first language is set.');
      if (c.glossaryReady) throw new ToolError('That glossary is ready already.');
      return accept(
        use,
        {
          tool: 'prepare_glossary',
          courseId: c.courseId,
          key: `glossary:${c.courseId}`,
          input: { title: `The ${c.name} glossary is ready`, to: `/course/${c.courseId}/glossary` },
          notify: true,
          remindOn: use.input.situation.today,
        },
        reason,
      );
    },
  }),
  tool({
    name: 'schedule_check',
    description:
      'Remind the student on a later day to check themselves on one topic, such as two days before an assessment. Once a topic a week.',
    input: z.object({
      topic: z.string().describe('A topic reference, such as t3'),
      date: calendarDate.describe('The day of the reminder, YYYY-MM-DD, within the next 14 days'),
      reason,
    }),
    run: async ({ topic, date, reason }, use: ToolUse<ProposeInput>) => {
      const s = use.input.situation;
      const t = find(use.input.refs.topic, topic, 'topic', 't1')!;
      if (date < s.today || date > addDays(s.today, 14))
        throw new ToolError(`The date must be from ${s.today} to ${addDays(s.today, 14)}.`);
      return accept(
        use,
        {
          tool: 'schedule_check',
          courseId: t.courseId,
          key: `check:${t.id}:${s.weekStart}`,
          input: {
            topicId: t.id,
            date,
            title: `Check yourself on ${t.title}`,
            to: `/course/${t.courseId}/topics/${t.id}`,
          },
          notify: true,
          remindOn: date,
        },
        reason,
      );
    },
  }),
  tool({
    name: 'send_reminder',
    description:
      "Show the student a reminder today that opens one page. One a course a week, and one an essay a week for an essay's page.",
    input: z.object({
      course,
      title: words(80).describe('The reminder as the student reads it, such as "Start on the membranes essay"'),
      open: z
        .enum(['practice', 'tutor', 'planner', 'course', 'essay'])
        .describe('The page the reminder opens. essay opens the preparation page of the essay named in essay'),
      essay: z.string().optional().describe('With open essay: the essay assessment reference, such as a1'),
      part: z
        .enum(['question', 'outline', 'write', 'check'])
        .optional()
        .describe(
          'With open essay: question opens the box for the essay question, outline the outline, write a timed write, and check the self-check with tutor feedback on a paragraph',
        ),
      reason,
    }),
    run: async ({ course, title, open, essay, part, reason }, use: ToolUse<ProposeInput>) => {
      const c = find(use.input.refs.course, course, 'course', 'c1')!;
      const weekStart = use.input.situation.weekStart;
      let to: string, key: string;
      if (open === 'essay') {
        if (!essay) throw new ToolError('Name the essay to open, such as essay a1.');
        const a = find(use.input.refs.assessment, essay, 'assessment', 'a1')!;
        if (a.type !== 'essay') throw new ToolError('That assessment is not an essay.');
        if (a.courseId !== c.courseId) throw new ToolError('That essay is in another course.');
        to = `/course/${c.courseId}/essays/${a.id}${part === 'question' ? '?question=1' : part ? `?step=${part}` : ''}`;
        key = `nudge:essay:${a.id}:${weekStart}`;
      } else {
        to = {
          practice: `/course/${c.courseId}/practice`,
          tutor: `/course/${c.courseId}/tutor`,
          planner: '/planner',
          course: `/course/${c.courseId}`,
        }[open];
        key = `nudge:${c.courseId}:${weekStart}`;
      }
      return accept(
        use,
        {
          tool: 'send_reminder',
          courseId: c.courseId,
          key,
          input: { title: plain(title, 'title'), to },
          notify: true,
          remindOn: use.input.situation.today,
        },
        reason,
      );
    },
  }),
  tool({
    name: 'update_tutor_notes',
    description:
      "Add one line to the course's notes for the tutor, which it reads before every session, such as what an assessment asks for. Keep only what the course, the student's marked answers, their essay self-checks or their replies show. Do not guess at feelings or ability, and never say what the student needs without evidence of it. One line a course a week.",
    input: z.object({ course, line: words(240).describe('The line, addressed to the tutor'), reason }),
    run: async ({ course, line, reason }, use: ToolUse<ProposeInput>) => {
      const c = find(use.input.refs.course, course, 'course', 'c1')!;
      return accept(
        use,
        {
          tool: 'update_tutor_notes',
          courseId: c.courseId,
          key: `notes-model:${c.courseId}:${use.input.situation.weekStart}`,
          input: { line: plain(line, 'line') },
        },
        reason,
      );
    },
  }),
  tool({
    name: 'plan_essay',
    description:
      "Plan an essay's preparation in the student's study times before it is due: an outline from the readings, then a timed write, then a rubric self-check. Steps already done or still planned are left as they are, so this also replans steps that were missed. Once the latest self-check rates a criterion Not yet, it plans another timed write and self-check to work on it. Once for each such self-check, and otherwise once an essay a week.",
    input: z.object({ assessment: z.string().describe('An essay assessment reference, such as a1'), reason }),
    run: async ({ assessment, reason }, use: ToolUse<ProposeInput>) => {
      const s = use.input.situation;
      const a = find(use.input.refs.assessment, assessment, 'assessment', 'a1')!;
      if (a.type !== 'essay') throw new ToolError('That assessment is not an essay.');
      if (!s.hasAvailability)
        throw new ToolError('No study times are set, so nothing can be planned. Rawi already asks for them.');
      if (daysBetweenDates(s.today, a.date) < 1)
        throw new ToolError('That essay is due today, so there is no time left to plan.');
      if (s.plan.some(p => p.tool === 'plan_essay' && p.input.assessmentId === a.id))
        throw new ToolError('The rules plan already plans this essay, so it will run. Propose something else.');
      // A self-check of the latest draft with a Not yet gets its own round, so a second one in the
      // same week is answered that week rather than the next.
      const check = s.courses.flatMap(c => c.assessments).find(x => x.id === a.id)?.essay?.check;
      const round = check?.latestDraft && check.notYet.length ? `check:${check.at}` : s.weekStart;
      return accept(
        use,
        {
          tool: 'plan_essay',
          courseId: a.courseId,
          key: `essay:${a.id}:${round}`,
          input: { assessmentId: a.id, title: a.title, date: a.date },
        },
        reason,
      );
    },
  }),
  tool({
    name: 'ask_student',
    description:
      'Ask the student one short question with two to four replies to tap, shown with their reminders. Ask only what changes what Rawi does next and the document does not already show. The replies are fixed, so never ask for something the student would type, such as an essay question. Rawi reads the reply on its next run. One question a course a week.',
    input: z.object({
      course,
      question: words(140).describe('The question, ending with a question mark'),
      replies: z.array(words(40)).min(2).max(4).describe('Two to four short replies'),
      reason,
    }),
    run: async ({ course, question, replies, reason }, use: ToolUse<ProposeInput>) => {
      const c = find(use.input.refs.course, course, 'course', 'c1')!;
      if (!question.endsWith('?')) throw new ToolError('End the question with a question mark.');
      // The essay question is typed on the essay page, where the outline and feedback read it.
      if (/\bessay\b/i.test(question) && /\b(question|prompt|title|topic)\b/i.test(question))
        throw new ToolError(
          'A tapped reply cannot carry an essay question. The student enters it on the essay page, so send a reminder with open essay and part question instead.',
        );
      if (new Set(replies.map(r => r.toLowerCase())).size !== replies.length)
        throw new ToolError('The replies must differ.');
      return accept(
        use,
        {
          tool: 'ask_student',
          courseId: c.courseId,
          key: `ask:${c.courseId}:${use.input.situation.weekStart}`,
          input: {
            title: plain(question, 'question'),
            question,
            replies: replies.map(r => plain(r, 'reply')),
            answer: null,
            to: '/agent',
          },
          notify: true,
          remindOn: use.input.situation.today,
        },
        reason,
      );
    },
  }),
];

const proposeTask: Task<ProposeInput, string> = {
  name: 'agent.propose',
  promptVersion: PROPOSE_PROMPT_VERSION,
  temperature: 0.2,
  needs: { skill: 'chat', data: 'student', lane: 'background', maxOutput: 1500, cache: 'none', attempts: 1 },
  language: () => 'en',
  build: i => ({
    system: [
      'You are Rawi, a study agent for one university student. Rules in code handle the basics: they set goals, plan the week in the study times the student gave, write questions for an assessment as a whole, and send countdown reminders. Their steps are in the rules plan or in what was done in the last week, and they run whatever you do.',
      `Your job is what the rules cannot do: shape the preparation for each assessment in the next ${CONSULT_WITHIN} days to its kind, nearest first.`,
      'An essay or a presentation asks the student to understand and argue, not only to answer quiz questions. For an essay, its outline, timed write and self-check are the main preparation: plan_essay places them, replans missed ones when sessions passed without being done, and plans another timed write and self-check once the latest self-check rated a criterion Not yet.',
      "The document says where each essay's preparation stands: its question, outline, timed writes, the latest self-check and tutor feedback. Fit the next step to it. Work on what the self-check rated Not yet: plan the next round with plan_essay, add a tutor notes line naming those criteria so the tutor helps with them, or send a reminder that opens the essay at the right part. When an essay has no question entered, send a reminder that opens its question box, since the outline suggestion and feedback work from it. Other good steps for an essay: questions on each topic it covers that is not secure yet, one topic per prepare_questions call, a line in the tutor notes saying what the essay asks and when it is due, so the tutor helps the student build an argument, and a check on the weakest topic a day or two before it is due.",
      'For an exam or a quiz, aim questions at the shaky and unchecked topics it covers, and schedule a check before it.',
      "Do not repeat a step in the rules plan or in the last week. Use the student's replies to Rawi's questions. Use only the references in the document.",
      'Call every tool you need in one turn. If a tool refuses, fix the call or drop it. If each assessment is already prepared for in these ways, call no tool. Then reply with the one word Done.',
      DATA_RULE,
      house('en'),
    ].join('\n'),
    prompt: describe(i.situation, i.refs),
  }),
  // The proposals are the result, and the reply only ends the loop.
  check: () => 'done',
  // Every call that passed its schema counts as proposed, accepted or not.
  tools: {
    allow: PROPOSALS.map(t => ({ ...t, run: (args, use) => (use.input.proposed++, t.run(args, use)) })),
    maxSteps: 3,
    maxTokens: 40_000,
  },
};

export interface Proposal {
  accepted: Decision[];
  proposed: number;
  fallback: boolean;
}

/**
 * Ask the model for further steps. Never throws: a failed call returns what was accepted before it
 * failed, marked as a fallback, and the run goes on with the rules' plan.
 */
export async function propose(
  env: BackendBindings,
  db: SocketDb,
  workspaceId: string,
  runId: string,
  operationId: string,
  situation: Situation,
): Promise<Proposal> {
  const input: ProposeInput = { situation, refs: refsOf(situation), accepted: [], proposed: 0 };
  try {
    await run(
      env,
      { db, workspaceId, jobId: runId, operationId, budget: budget(proposeTask.tools!.maxSteps, 40_000, 90) },
      proposeTask,
      input,
    );
    return { accepted: input.accepted, proposed: input.proposed, fallback: false };
  } catch (error) {
    console.error(
      JSON.stringify({
        operation: 'agent.propose',
        error: error instanceof Error ? error.message.slice(0, 200) : 'unavailable',
      }),
    );
    // Steps accepted before the failure passed their checks, so they stand.
    return { accepted: input.accepted, proposed: input.proposed, fallback: true };
  }
}

/**
 * What the model would be shown, as a fingerprint, so a run where nothing changed since the last
 * look skips the call. The plan and the week's steps are left out: they follow from the rest.
 */
export async function fingerprintOf(situation: Situation) {
  const s = { ...situation, plan: [], recent: [] };
  const text = describe(s, refsOf(s));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${PROPOSE_PROMPT_VERSION}\n${text}`));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

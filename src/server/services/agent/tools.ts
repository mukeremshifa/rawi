import { and, eq, sql } from 'drizzle-orm';
import type { BackendBindings } from '../../config';
import type { SocketDb } from '../../db/client';
import { courses, preferences } from '../../db/schema';
import { dayName, type Decision } from '../../../shared/domain/agent';
import { ensureScope } from '../scopes';
import { MODEL_FORMATS } from '../questions/bank';
import { topUp } from '../questions/practice';
import { applyProposal, propose } from '../planning';
import { makeGoal, setGoalStatus } from './goals';
import { buildGlossary } from '../language/glossary';
import { FIRST_LANGUAGES } from '../../../shared/contracts/language';
import { NO_CONTENT_REASON } from '../../../shared/domain/capabilities';
import { planEssay } from '../essays';

/**
 * The agent's tools: thin wrappers over services that already hold the rules. A tool acts only in
 * the student's own workspace. None marks an answer, writes evidence or contacts anyone, and model
 * work goes through the engine, inside the funding source's caps.
 */

export interface Outcome {
  status: 'done' | 'skipped' | 'failed';
  outcome: string;
}
const done = (outcome: string): Outcome => ({ status: 'done', outcome });
const skipped = (outcome: string): Outcome => ({ status: 'skipped', outcome });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const joinWords = (list: string[]) =>
  list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

type Tool = (
  env: BackendBindings,
  db: SocketDb,
  workspaceId: string,
  ids: { runId: string; actionId: string },
  d: Decision,
) => Promise<Outcome>;

const tools: Record<Decision['tool'], Tool> = {
  async set_goal(_env, db, workspaceId, _ids, d) {
    const input = d.input as { assessmentId: string; title: string; date: string };
    const goal = await makeGoal(db, workspaceId, d.courseId!, input, 'syllabus');
    return done(`Goal set: ${goal.title}${goal.date ? ` on ${dayName(goal.date)}` : ''}.`);
  },
  async close_goal(_env, db, workspaceId, _ids, d) {
    await setGoalStatus(db, workspaceId, (d.input as { goalId: string }).goalId, 'done');
    return done('Goal closed.');
  },
  async plan_week(_env, db, workspaceId, _ids, d) {
    const { weekStart } = d.input as { weekStart: string };
    const proposal = await propose(db, workspaceId, { operationId: crypto.randomUUID(), weekStart });
    // Applied even when it adds nothing, since it may take out sessions a plan made now would not have.
    const { removed } = await applyProposal(db, workspaceId, proposal.id, crypto.randomUUID());
    const p = proposal.proposal;
    if (!p.sessions.length && !removed)
      return skipped(
        !p.minutesAvailable
          ? 'No free study time is left in the week, so nothing new was planned.'
          : p.unscheduled.length && p.unscheduled.every(u => u.reason === NO_CONTENT_REASON)
            ? 'The topics have nothing to read yet, so there was nothing to plan. Add a reading to the course.'
            : 'Every free study time in the week is already planned, so nothing changed.',
      );
    const replaced = removed ? `, in place of ${plural(removed, 'session')} planned before` : '';
    if (!p.sessions.length)
      return done(`Took ${plural(removed, 'session')} out of the week that a plan made now would not include.`);
    return done(
      `Planned ${plural(p.sessions.length, 'session')} for the week of ${dayName(weekStart)}, ${p.minutesPlanned} of ${p.minutesAvailable} free minutes${replaced}.`,
    );
  },
  async prepare_questions(env, db, workspaceId, ids, d) {
    const input = d.input as { scopeId?: string; assessmentId?: string; topicId?: string };
    // An assessment that became a goal earlier in this run is reached through its own scope, and a
    // topic the model picked through the topic's.
    const scopeId =
      input.scopeId ??
      (
        await ensureScope(
          db,
          workspaceId,
          d.courseId!,
          input.topicId
            ? { kind: 'topic', topicId: input.topicId }
            : { kind: 'assessment', assessmentId: input.assessmentId! },
        )
      ).id;
    const written = await topUp(env, db, workspaceId, d.courseId!, scopeId, ['multiple-choice', ...MODEL_FORMATS], {
      operationId: ids.actionId,
    });
    return written
      ? done(`Wrote and checked ${plural(written, 'new question')}.`)
      : skipped('The bank already holds unseen questions for the weakest sections.');
  },
  async prepare_glossary(env, db, workspaceId, ids, d) {
    const [prefs] = await db
      .select({ values: preferences.values })
      .from(preferences)
      .where(eq(preferences.workspaceId, workspaceId));
    const language = prefs?.values.firstLanguage;
    if (!language || language === 'none') return skipped('No first language is set in Settings.');
    const built = await buildGlossary(env, db, workspaceId, d.courseId!, language, { operationId: ids.actionId });
    return built.written
      ? done(
          `Glossed ${plural(built.written, 'term')} in ${FIRST_LANGUAGES[language]}${built.remaining ? `, with ${built.remaining} still to do` : ''}.`,
        )
      : skipped('The course materials define no terms yet.');
  },
  async schedule_check(_env, _db, _workspaceId, _ids, d) {
    return done(`Reminder set for ${dayName((d.input as { date: string }).date)}.`);
  },
  async send_reminder() {
    return done('Shown in your reminders.');
  },
  async plan_essay(_env, db, workspaceId, _ids, d) {
    const { assessmentId } = d.input as { assessmentId: string };
    const plan = await planEssay(db, workspaceId, d.courseId!, assessmentId);
    if (!plan.placed.length)
      return skipped(
        plan.reason ||
          `No free study time was left before it is due for ${joinWords(plan.left)}. Add study times in the planner.`,
      );
    return done(
      `Planned ${joinWords(plan.placed)}.${plan.left.length ? ` No free study time was left for ${joinWords(plan.left)}.` : ''}`,
    );
  },
  async ask_student() {
    return done('Shown in your reminders with replies to tap. Rawi reads your reply on its next run.');
  },
  async update_tutor_notes(_env, db, workspaceId, _ids, d) {
    const { line } = d.input as { line: string };
    const [row] = await db
      .select({ notes: courses.tutorNotes })
      .from(courses)
      .where(and(eq(courses.workspaceId, workspaceId), eq(courses.id, d.courseId!)));
    if (row?.notes?.includes(line)) return skipped('The tutor notes already say this.');
    await db
      .update(courses)
      .set({
        tutorNotes: sql`case when ${courses.tutorNotes} is null or ${courses.tutorNotes} = '' then ${line} else ${courses.tutorNotes} || E'\n' || ${line} end`,
        tutorNotesAt: new Date(),
      })
      .where(and(eq(courses.workspaceId, workspaceId), eq(courses.id, d.courseId!)));
    return done('Added a line to the tutor notes. You can read or clear them on the tutor page.');
  },
};

export function act(
  env: BackendBindings,
  db: SocketDb,
  workspaceId: string,
  runId: string,
  actionId: string,
  d: Decision,
) {
  return tools[d.tool](env, db, workspaceId, { runId, actionId }, d);
}

import { z } from 'zod';
import { uuid } from './workspace';
import { calendarDate } from './planner';

/**
 * The study agent: a goal per course, and a log of every run and every action it took, with the
 * reason in plain words. Rules in code decide a plan, a model may propose more steps through
 * tools, and code checks each one before it acts. The log is what the student reads on
 * "What Rawi did and why".
 */

export type GoalSource = 'student' | 'syllabus';
export type GoalStatus = 'active' | 'done' | 'dropped';

export interface StudyGoal {
  id: string;
  courseId: string;
  title: string;
  /** The day of the assessment the goal works toward, or null for an open goal. */
  date: string | null;
  assessmentId: string | null;
  scopeId: string;
  source: GoalSource;
  status: GoalStatus;
  createdAt: string;
}

export const goalInput = z.strictObject({
  operationId: uuid,
  title: z.string().trim().min(1).max(120),
  date: calendarDate.nullable(),
  assessmentId: uuid.nullable(),
});
export const goalPatch = z.strictObject({
  operationId: uuid,
  status: z.enum(['active', 'done', 'dropped']),
});

/** What started a run. `setup` is the run at the end of a new account's setup, once its first reading is read. */
export type AgentTrigger = 'schedule' | 'session' | 'student' | 'setup';
export type AgentRunState = 'running' | 'done' | 'failed';

/** Every tool the agent may call. None of them marks an answer, writes evidence or spends past the caps. */
export const AGENT_TOOLS = [
  'set_goal',
  'close_goal',
  'plan_week',
  'prepare_questions',
  'prepare_glossary',
  'schedule_check',
  'send_reminder',
  'update_tutor_notes',
  'ask_student',
  'plan_essay',
] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

export const TOOL_LABEL: Record<AgentTool, string> = {
  set_goal: 'Set a goal',
  close_goal: 'Closed a goal',
  plan_week: 'Planned the week',
  prepare_questions: 'Prepared questions',
  prepare_glossary: 'Prepared a glossary',
  schedule_check: 'Scheduled a check',
  send_reminder: 'Sent a reminder',
  update_tutor_notes: 'Updated tutor notes',
  ask_student: 'Asked you a question',
  plan_essay: 'Planned essay preparation',
};

/** A question the agent asked, with the replies the student can tap, and the one they chose. */
export interface AgentAsk {
  question: string;
  replies: string[];
  answer: string | null;
}
export const askAnswer = z.strictObject({
  operationId: uuid,
  reply: z.string().trim().min(1).max(60),
});

/** What the agent saw before it decided, kept with the run so the log can show it. */
export interface AgentObservation {
  courses: {
    courseId: string;
    name: string;
    goal: string | null;
    daysToGoal: number | null;
    shaky: number;
    due: number;
    unchecked: number;
    secure: number;
    plannedThisWeek: number;
    missed: number;
    languageSupported: number;
  }[];
  hasAvailability: boolean;
  /**
   * The model's part of the run: how many steps it proposed, how many code accepted, and what the
   * call cost. `fallback` means the call failed and only the rules ran. Absent when the run did not
   * ask the model, because nothing was coming up or nothing had changed since it last looked.
   */
  model?: { proposed: number; accepted: number; costMicros: number; fallback: boolean; fingerprint: string };
  /**
   * What the run looked at and found no need to act on, in plain sentences, such as a week whose
   * plan still fits the next assessment. Absent on runs from before it was kept.
   */
  notes?: string[];
}

export interface AgentAction {
  id: string;
  runId: string;
  courseId: string | null;
  tool: AgentTool;
  decidedBy: 'code' | 'model';
  reason: string;
  outcome: string;
  status: 'done' | 'skipped' | 'failed';
  notify: boolean;
  costMicros: number;
  at: string;
  ask?: AgentAsk;
}

export interface AgentRun {
  id: string;
  trigger: AgentTrigger;
  state: AgentRunState;
  startedAt: string;
  finishedAt: string | null;
  observation: AgentObservation | null;
  /** A short note on the run, written by a model when one was available, else by code. */
  summary: string | null;
  summaryBy: 'code' | 'model' | null;
  actions: AgentAction[];
}

export interface AgentView {
  goals: StudyGoal[];
  runs: AgentRun[];
  /** Plain counts over the runs shown, so the page never estimates. */
  totals: { runs: number; actions: number; byCode: number; costMicros: number };
  /**
   * Marked answers in the last thirty days, self-marked ones left out: right alone, right with a hint,
   * right with language support, and not right. Counted from results, never estimated.
   */
  checks: { days: number; unaided: number; concept: number; language: number; notRight: number };
}

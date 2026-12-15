import { and, desc, eq } from 'drizzle-orm';
import type { ReadDb, SocketDb, Transaction } from '../db/client';
import { aiOperations, preferences, scopes, tutorMessages, tutorSessions } from '../db/schema';
import type { NextMove } from '../../shared/contracts/tutor';
import { isDue, type MasteryLevel } from '../../shared/domain/mastery';
import { localISO } from '../../shared/domain/planner';
import { learnerStateFrom, learnerStateRead, type SectionState } from './questions/results';
import { reads } from '../db/reads';
import { latestCheck, sessionSections } from './ai/tutor';

/**
 * The guide: which step a tutor session takes next. Code chooses the move from the learner model
 * and the turns so far, and the tutor writes the words. The student can always ask something else.
 *
 * A guided run starts with a review question when part of the scope is due, talks through a wrong
 * answer, then explains the weakest section and checks it, section by section, and suggests
 * wrapping up after a handful of questions.
 */

type Db = ReadDb | SocketDb | Transaction;
type Session = typeof tutorSessions.$inferSelect;

/** Questions in a session before the guide suggests wrapping up. */
const QUESTIONS = 5;
/** Turns read to work out what the session has done so far. */
const LOOKBACK = 30;
/** The order sections are worked on: what was missed, then what is due, then what is new. */
const ORDER: Record<MasteryLevel, number> = { shaky: 0, 'not-checked': 2, learning: 3, secure: 4 };

const explainText = (heading: string) => `Explain "${heading}".`;
const checkText = (heading: string) => `Ask me a question on "${heading}".`;

const same = (a: { materialId: string; key: string }, b: { materialId: string; key: string }) =>
  a.materialId === b.materialId && a.key === b.key;

interface Ranked {
  ref: { materialId: string; key: string };
  heading: string;
  state: SectionState;
  due: boolean;
}

/** The session's sections with what the student has shown on each, weakest first. */
export async function ranked(db: Db, session: Session, known: Known = {}): Promise<Ranking> {
  const weighted = await sessionSections(db, session, known.scope);
  const sections = weighted.map(w => w.section).filter(s => s.tokens > 60);
  const keys = sections.map(s => ({ materialId: s.materialId, key: s.key }));
  const prefs =
    known.timezone !== undefined
      ? undefined
      : db
          .select({ timezone: preferences.timezone })
          .from(preferences)
          .where(eq(preferences.workspaceId, session.workspaceId));
  const r = await reads(db, {
    ...(prefs && { prefs }),
    ...(keys.length && { results: learnerStateRead(db, session.workspaceId, keys) }),
  });
  const timezone = known.timezone ?? r.prefs?.[0]?.timezone ?? 'UTC',
    today = localISO(new Date(), timezone);
  const state = learnerStateFrom(r.results ?? [], keys, timezone);
  // A heading two sections share, such as "A worked example", is named with the heading above it, or its material.
  const name = (s: (typeof sections)[number]) => s.heading || s.title;
  const shared = (s: (typeof sections)[number]) => sections.some(o => o !== s && name(o) === name(s));
  const label = (s: (typeof sections)[number]) =>
    !shared(s) ? name(s) : s.path.length > 1 ? `${s.path.at(-2)}: ${name(s)}` : `${name(s)} (${s.title})`;
  const list = sections.map((s, i) => ({
    ref: { materialId: s.materialId, key: s.key },
    heading: label(s),
    state: state[i]!,
    due: isDue(state[i]!.mastery, today),
  }));
  const rank = (r: Ranked) => (r.due && r.state.mastery.level !== 'shaky' ? 1 : ORDER[r.state.mastery.level]);
  return {
    list: list
      .map((r, i) => ({ r, i }))
      .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
      .map(x => x.r),
    today,
    uncovered: !!session.scopeId && !sections.length,
  };
}

/**
 * The session's sections ranked. Work it out once per request and pass it on. `uncovered` is a
 * scope with no section to work through, such as a topic from a syllabus with no reading yet, or one
 * a reading only mentions in passing.
 */
export type Ranking = { list: Ranked[]; today: string; uncovered: boolean };
/** What a caller already read, so ranking does not read it again. */
export type Known = { scope?: typeof scopes.$inferSelect; timezone?: string };

/** The latest turns, each student turn with the step it took and the section it was about, saved with its reply. */
export function recentTurns(db: Db, workspaceId: string, sessionId: string) {
  return db
    .select({
      ordinal: tutorMessages.ordinal,
      role: tutorMessages.role,
      text: tutorMessages.text,
      state: tutorMessages.state,
      provenance: tutorMessages.provenance,
      step: aiOperations.input,
    })
    .from(tutorMessages)
    .leftJoin(aiOperations, and(eq(aiOperations.id, tutorMessages.operationId), eq(aiOperations.task, 'tutor')))
    .where(and(eq(tutorMessages.workspaceId, workspaceId), eq(tutorMessages.sessionId, sessionId)))
    .orderBy(desc(tutorMessages.ordinal))
    .limit(LOOKBACK);
}

export async function nextMove(
  db: Db,
  session: Session,
  ranking?: Ranking,
  turns?: Awaited<ReturnType<typeof recentTurns>>,
): Promise<NextMove | null> {
  if (session.endedAt || session.archived) return null;
  const { list, uncovered } = ranking ?? (await ranked(db, session));
  const recent = turns ?? (await recentTurns(db, session.workspaceId, session.id));
  if (!list.length) return uncovered ? starterMove(session, recent) : null;
  const posed = recent.findIndex(m => m.provenance?.check);
  const check = posed === -1 ? null : await latestCheck(db, session.id, recent[0]!.ordinal);
  // A question waiting for an answer is the next step itself.
  if (check && !check.result) return null;
  const sinceCheck = posed === -1 ? recent : recent.slice(0, posed);
  if (
    check?.result &&
    check.result.marksAwarded < check.result.marksAvailable &&
    !sinceCheck.some(m => m.role === 'student')
  )
    return { label: 'Talk me through it', text: 'Talk me through that question.', action: 'discuss' };
  const questions = recent.filter(m => m.provenance?.check).length;
  if (questions >= QUESTIONS) return { label: 'Wrap up the session', end: true };
  // The step the tutor offered with its last reply. Without one, such as when its call failed or ran
  // out of budget, the guide chooses as before.
  const offered = recent[0]?.role === 'tutor' ? recent[0].provenance?.next : undefined;
  if (offered && ('end' in offered || !offered.focus || list.some(r => same(r.ref, offered.focus!)))) return offered;
  if (!questions && list.some(r => r.due))
    return { label: 'Start with a review question', text: 'Ask me a review question.', action: 'check' };
  // After an explanation, check that section. Otherwise explain the weakest section not yet explained.
  // The step is read from the saved action and section, never from the wording of the message.
  const students = recent
    .filter(m => m.role === 'student')
    .map(m => m.step as { action?: string; focus?: { materialId: string; key: string } } | null);
  const about = (r: Ranked) => (step: (typeof students)[number]) =>
    step?.action === 'explain' && step.focus?.materialId === r.ref.materialId && step.focus.key === r.ref.key;
  const explained = students.length ? list.find(r => about(r)(students[0]!)) : undefined;
  if (explained)
    return {
      label: `Check me on "${explained.heading}"`,
      text: checkText(explained.heading),
      action: 'check',
      focus: explained.ref,
    };
  const target = list.find(r => !students.some(about(r)));
  if (target)
    return {
      label: `Explain "${target.heading}"`,
      text: explainText(target.heading),
      action: 'explain',
      focus: target.ref,
    };
  return questions
    ? { label: 'Wrap up the session', end: true }
    : { label: 'Ask me a question', text: 'Ask me a question.', action: 'check' };
}

/** Explanations and questions in a session on a topic no reading teaches, before the guide suggests wrapping up. */
const STARTER_CHECKS = 3;

/**
 * The next step on a topic no reading teaches yet. With no section to work through there is no learner model to
 * follow, so the steps go round: explain, give an example, ask a question, then the next idea once
 * the student has answered. The step the tutor offered with its last reply comes first.
 */
function starterMove(session: Session, recent: Awaited<ReturnType<typeof recentTurns>>): NextMove | null {
  const offered = recent[0]?.role === 'tutor' ? recent[0].provenance?.next : undefined;
  if (offered && ('end' in offered || !offered.focus)) return offered;
  const steps = recent
    .filter(m => m.role === 'student')
    .map(m => (m.step as { action?: string } | null)?.action ?? 'message');
  if (steps.filter(a => a === 'check').length >= STARTER_CHECKS) return { label: 'Wrap up the session', end: true };
  const topic = session.topicLabel || session.title;
  if (!steps.length)
    return { label: 'Explain the main ideas', text: `Explain the main ideas of "${topic}".`, action: 'explain' };
  // A question the tutor just asked is answered in the box below, so no step is offered until then.
  if (steps[0] === 'check') return null;
  if (steps[0] === 'explain') return { label: 'Give me an example', text: 'Give me an example.', action: 'example' };
  if (steps[0] === 'example') return { label: 'Ask me a question', text: 'Ask me a question.', action: 'check' };
  return { label: 'Explain the next idea', text: 'Explain the next idea.', action: 'explain' };
}

/**
 * The first message of a guided session: what the session will work on and why, from the learner
 * model. Written by code, so it costs nothing and says only what the marks show. On a topic no
 * reading teaches yet, it says the tutor explains from general knowledge until the reading arrives.
 */
export function opening({ list, uncovered }: Ranking, focus: string) {
  if (uncovered && !list.length)
    return [
      `Today we will work on ${focus}.`,
      'Your materials do not teach it yet, so I explain it from general knowledge where they say nothing, and each reply is labelled with where it comes from.',
      'Add the reading that covers it to your materials and later answers come from it.',
      'Take each step with the button below the conversation, or ask me anything at any point.',
    ].join(' ');
  const due = list.filter(r => r.due).length,
    shaky = list.filter(r => r.state.mastery.level === 'shaky');
  const fresh = list.filter(r => r.state.mastery.level === 'not-checked');
  // A section named like the topic, as a one-section topic often is, is not named twice, and
  // "Then" follows only a review that comes first.
  const same = (heading: string) => heading.trim().toLowerCase() === focus.trim().toLowerCase();
  const we = due ? 'Then we' : 'We';
  return [
    `Today we will work on ${focus}.`,
    due ? `${due === 1 ? 'One part is' : `${due} parts are`} due for review, so we start with a question.` : '',
    shaky.length
      ? same(shaky[0]!.heading)
        ? `You have missed questions on it lately, so we go over it${due ? ' next' : ' first'}.`
        : `${we} look at "${shaky[0]!.heading}", which you have missed lately.`
      : fresh.length
        ? same(fresh[0]!.heading)
          ? 'You have not been checked on it yet, so we start from the beginning.'
          : `${we} start on "${fresh[0]!.heading}", which you have not been checked on yet.`
        : '',
    'Take each step with the button below the conversation, or ask me anything at any point.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The next review date for an ended session: the earliest day a section it worked on comes due, today at the soonest. */
export async function nextReview(db: Db, session: Session, ranking?: Ranking) {
  const { list, today } = ranking ?? (await ranked(db, session));
  const first = list
    .map(r => r.state.mastery.dueOn)
    .filter((d): d is string => !!d)
    .sort()[0];
  return first ? (first < today ? today : first) : null;
}

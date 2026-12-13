import type { OutlineTopic } from '@shared/contracts/outline';
import type { TopicMastery } from '@shared/domain/types';

/**
 * Where a topic stands on the study plan, read from its mastery:
 *   new      nothing marked yet
 *   started  a miss since the last right answer, or answers that never counted (shaky)
 *   learned  answered right without help, no miss since (learning)
 *   secure   right without help on three separate days (secure)
 */
export type TopicState = 'new' | 'started' | 'learned' | 'secure';

export const STATE_LABEL: Record<TopicState, string> = {
  new: 'Not started',
  started: 'Needs work',
  learned: 'Learned',
  secure: 'Secure',
};

export function topicState(m: TopicMastery | undefined): TopicState {
  if (!m || m.level === 'not-checked') return 'new';
  if (m.level === 'shaky') return 'started';
  return m.level === 'secure' ? 'secure' : 'learned';
}

export interface PlanTopic {
  topic: OutlineTopic;
  state: TopicState;
  mastery: TopicMastery | undefined;
  /** A section it introduces or covers is due for review today. */
  due: boolean;
  /** Something to read: a section that introduces or covers it. */
  readable: boolean;
}
export interface PlanModule {
  label: string;
  topics: PlanTopic[];
  learned: number;
}

/**
 * Whether the outline reads as groups: most topics carry a week or unit label. Topics drawn from
 * materials can take a label such as "Lecture 7" while their neighbours have none, and grouping
 * those would repeat an unnamed group between each labelled one. Below the threshold the label is
 * a small tag on a single list instead.
 */
export const groupsByModule = (modules: string[]) => modules.filter(m => m.trim()).length * 2 > modules.length;

/**
 * Runs of topics with the same module, in outline order, or one unnamed run when the outline does
 * not read as groups.
 */
export function moduleRuns<T>(topics: T[], moduleOf: (t: T) => string) {
  if (!groupsByModule(topics.map(moduleOf))) return [{ label: '', topics }];
  const runs: { label: string; topics: T[] }[] = [];
  for (const t of topics) {
    const label = moduleOf(t).trim();
    const last = runs.at(-1);
    if (last && last.label === label) last.topics.push(t);
    else runs.push({ label, topics: [t] });
  }
  return runs;
}

/**
 * The study plan: the outline's topics in order, each with its state, grouped by module when most
 * topics have one. The current topic is the first one not learned yet, so a topic that needs
 * work comes back before new ones further down.
 */
export function studyPlan(topics: OutlineTopic[], mastery: TopicMastery[]) {
  const byTopic = new Map(mastery.map(m => [m.topicId, m]));
  const items: PlanTopic[] = topics.map(topic => {
    const m = byTopic.get(topic.id);
    return {
      topic,
      state: topicState(m),
      mastery: m,
      due: !!m && m.due > 0,
      readable: topic.places.some(p => p.depth !== 'mentions'),
    };
  });
  const learned = items.filter(i => i.state === 'learned' || i.state === 'secure').length;
  const secure = items.filter(i => i.state === 'secure').length;
  const current = items.find(i => i.state === 'new' || i.state === 'started') ?? items.find(i => i.due) ?? null;
  const modules: PlanModule[] = moduleRuns(items, i => i.topic.module).map(run => ({
    label: run.label,
    topics: run.topics,
    learned: run.topics.filter(t => t.state === 'learned' || t.state === 'secure').length,
  }));
  // One unnamed group reads as a plain list. Several groups keep their labels, an unnamed one says so.
  return { items, modules, learned, secure, current, total: items.length };
}
export type StudyPlan = ReturnType<typeof studyPlan>;

/**
 * A course's place on its study plan from the progress data alone: topics learned and secure,
 * and the topic to continue with. Topics come in outline order.
 */
export function courseProgress(topics: { id: string; courseId: string }[], mastery: TopicMastery[], courseId: string) {
  const byTopic = new Map(mastery.map(m => [m.topicId, m]));
  const states = topics
    .filter(t => t.courseId === courseId)
    .map(t => ({ id: t.id, state: topicState(byTopic.get(t.id)) }));
  return {
    total: states.length,
    learned: states.filter(s => s.state === 'learned' || s.state === 'secure').length,
    secure: states.filter(s => s.state === 'secure').length,
    currentId: states.find(s => s.state === 'new' || s.state === 'started')?.id ?? null,
  };
}

export const topicPath = (courseId: string, topicId: string) => `/course/${courseId}/topics/${topicId}`;

/**
 * A return path a practice run may go back to: a topic page in the same course, or a passage in
 * the reader, nothing else.
 */
export function returnPath(from: string | null, courseId: string) {
  if (!from) return null;
  const match = /^\/course\/([0-9a-f-]{36})\/topics\/([0-9a-f-]{36})$/.exec(from);
  if (match) return match[1] === courseId ? from : null;
  return /^\/materials\/[0-9a-f-]{36}(\/versions\/[0-9a-f-]{36})?(#block-[0-9a-f-]{36})?$/.test(from) ? from : null;
}
/** What a return path leads back to, for its button. */
export const returnName = (path: string) => (path.startsWith('/materials/') ? 'the material' : 'the topic');

/**
 * Columns for the knowledge map: a topic sits one column after the furthest topic it builds on,
 * so everything a topic needs is to its left. Links that point forward in the outline or round in
 * a loop are ignored for placement, never for drawing.
 */
export function mapColumns(topics: OutlineTopic[]) {
  const index = new Map(topics.map((t, i) => [t.id, i]));
  const column = new Map<string, number>();
  for (const t of topics) {
    const before = t.buildsOn.filter(id => (index.get(id) ?? Infinity) < index.get(t.id)!);
    column.set(t.id, before.length ? Math.max(...before.map(id => column.get(id) ?? 0)) + 1 : 0);
  }
  const columns: OutlineTopic[][] = [];
  for (const t of topics) (columns[column.get(t.id)!] ??= []).push(t);
  return columns.filter(Boolean);
}

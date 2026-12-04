import { agentRemindersFrom, agentRemindersRead } from './agent/loop';
import { isDated } from '../../shared/domain/types';
import { and, asc, eq, ilike, sql } from 'drizzle-orm';
import {
  courses,
  materials,
  learningSets,
  tutorSessions,
  learningAttempts,
  topics,
  reminderStates,
} from '../db/schema';
import { planningWith } from './planning';
import { addDays } from '../../shared/domain/planner';
import { zonedParts } from '../../shared/contracts/planner';
import { operation } from './learning';
import { notFound } from '../errors';
import type { ReadDb, SocketDb, Transaction } from '../db/client';
export async function search(db: ReadDb, workspaceId: string, query: string) {
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const found = [] as { title: string; category: string; to: string; courseId?: string }[];
  const courseRows = await db
    .select({ id: courses.id, title: courses.name })
    .from(courses)
    .where(and(eq(courses.workspaceId, workspaceId), ilike(courses.name, pattern)))
    .orderBy(asc(courses.id))
    .limit(10);
  found.push(...courseRows.map(r => ({ title: r.title, category: 'Course', to: `/course/${r.id}` })));
  const materialRows = await db
    .select({ id: materials.id, title: materials.title, courseId: materials.courseId })
    .from(materials)
    .where(and(eq(materials.workspaceId, workspaceId), ilike(materials.title, pattern)))
    .orderBy(asc(materials.id))
    .limit(10);
  found.push(
    ...materialRows.map(r => ({
      title: r.title,
      courseId: r.courseId,
      category: 'Material',
      to: `/materials/${r.id}`,
    })),
  );
  const sets = await db
    .select({ id: learningSets.id, title: learningSets.name, courseId: learningSets.courseId })
    .from(learningSets)
    .where(
      and(
        eq(learningSets.workspaceId, workspaceId),
        eq(learningSets.purpose, 'practice'),
        ilike(learningSets.name, pattern),
      ),
    )
    .orderBy(asc(learningSets.id))
    .limit(10);
  found.push(
    ...sets.map(r => ({ title: r.title, courseId: r.courseId, category: 'Practice set', to: `/sets/${r.id}` })),
  );
  const sessions = await db
    .select({ id: tutorSessions.id, title: tutorSessions.title, courseId: tutorSessions.courseId })
    .from(tutorSessions)
    .where(and(eq(tutorSessions.workspaceId, workspaceId), ilike(tutorSessions.title, pattern)))
    .orderBy(asc(tutorSessions.id))
    .limit(10);
  found.push(
    ...sessions.map(r => ({ title: r.title, courseId: r.courseId, category: 'Tutor session', to: `/tutor/${r.id}` })),
  );
  const attempts = await db
    .select({
      id: learningAttempts.id,
      courseId: learningAttempts.courseId,
      title: sql<string>`${learningAttempts.snapshot}->>'title'`,
    })
    .from(learningAttempts)
    .where(
      and(eq(learningAttempts.workspaceId, workspaceId), ilike(sql`${learningAttempts.snapshot}->>'title'`, pattern)),
    )
    .orderBy(asc(learningAttempts.id))
    .limit(10);
  found.push(
    ...attempts.map(r => ({ title: r.title, courseId: r.courseId, category: 'Attempt', to: `/attempts/${r.id}` })),
  );
  const topicRows = await db
    .select({ id: topics.id, courseId: topics.courseId, title: topics.title })
    .from(topics)
    .where(and(eq(topics.workspaceId, workspaceId), ilike(topics.title, pattern)))
    .orderBy(asc(topics.id))
    .limit(10);
  found.push(
    ...topicRows.map(r => ({
      title: r.title,
      courseId: r.courseId,
      category: 'Topic',
      to: `/course/${r.courseId}/topics/${r.id}`,
    })),
  );
  // Each result names its course, so the same title in two courses can be told apart.
  const names = new Map(
    (
      await db.select({ id: courses.id, name: courses.name }).from(courses).where(eq(courses.workspaceId, workspaceId))
    ).map(c => [c.id, c.name]),
  );
  return {
    results: found.map(({ courseId, ...r }) => ({ ...r, course: courseId ? (names.get(courseId) ?? null) : null })),
    limitPerCategory: 10,
  };
}
/** Reminders in one round trip: the plan, what the agent sent, and what was read or dismissed. */
async function reminders(db: ReadDb | SocketDb | Transaction, workspaceId: string) {
  const { data, prefs, extra } = await planningWith(
    db,
    workspaceId,
    {},
    {
      agent: agentRemindersRead(db, workspaceId),
      states: db.select().from(reminderStates).where(eq(reminderStates.workspaceId, workspaceId)),
    },
  );
  const today = zonedParts(new Date(), data.timezone).date;
  const settings = prefs!.values.reminders,
    last = addDays(today, settings.days);
  const active = new Set(data.courses.filter(c => !c.archived).map(c => c.id));
  const rows = [] as {
    key: string;
    title: string;
    date: string;
    category: string;
    to: string;
    status?: 'read' | 'dismissed';
  }[];
  if (settings.assessments)
    for (const a of data.assessments
      .filter(isDated)
      .filter(a => active.has(a.courseId) && a.date >= today && a.date <= last))
      rows.push({
        key: `assessment:${a.id}:${a.date}:${a.time ?? ''}`,
        title: a.title,
        date: a.date,
        category: 'Assessment',
        to: '/planner',
      });
  if (settings.study)
    for (const s of data.sessions.filter(
      s => active.has(s.courseId) && s.status === 'planned' && s.date >= today && s.date <= last,
    ))
      rows.push({
        key: `study:${s.id}:${s.date}:${s.startMinutes}`,
        title: s.title,
        date: s.date,
        category: 'Planned study',
        to: '/planner',
      });
  if (settings.review)
    for (const d of data.due.filter(d => active.has(d.courseId)))
      rows.push({
        key: `review:${d.topicId}:${d.dueOn}`,
        title: data.topics.find(t => t.id === d.topicId)?.title ?? 'Topic review',
        date: today,
        category: 'Due review',
        to: `/course/${d.courseId}/topics/${d.topicId}`,
      });
  // What the agent sent, such as a goal countdown or a check without support.
  rows.push(...agentRemindersFrom(extra.agent, today));
  return rows
    .map(r => ({ ...r, status: extra.states.find(s => s.key === r.key)?.status }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
}
/** Reminders still showing, and the ones dismissed, which stay dismissed. */
const view = (rows: Awaited<ReturnType<typeof reminders>>) => ({
  reminders: rows.filter(r => r.status !== 'dismissed'),
  dismissed: rows.filter(r => r.status === 'dismissed'),
});
export async function notifications(db: SocketDb, workspaceId: string) {
  return view(await reminders(db, workspaceId));
}
export async function markReminder(
  db: SocketDb,
  workspaceId: string,
  operationId: string,
  key: string | null,
  status: 'read' | 'dismissed',
) {
  return operation(db, workspaceId, operationId, { action: 'reminder', key, status }, async tx => {
    // No key marks every unread reminder showing now, for "Mark all read".
    const current = await reminders(tx, workspaceId);
    const keys = key === null ? current.filter(r => !r.status).map(r => r.key) : [key];
    if (key !== null && !current.some(r => r.key === key)) throw notFound();
    if (keys.length)
      await tx
        .insert(reminderStates)
        .values(keys.map(k => ({ workspaceId, key: k, status })))
        .onConflictDoUpdate({
          target: [reminderStates.workspaceId, reminderStates.key],
          set: { status },
          setWhere: sql`${reminderStates.status} <> 'dismissed'`,
        });
    return view(await reminders(tx, workspaceId));
  });
}

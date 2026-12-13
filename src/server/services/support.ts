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
  knowledgeChunks,
} from '../db/schema';
import { reads } from '../db/reads';
import { detectLanguage, searchConfig } from './knowledge/language';
import { planningWith } from './planning';
import { addDays } from '../../shared/domain/planner';
import { zonedParts } from '../../shared/contracts/planner';
import { operation } from './learning';
import { notFound } from '../errors';
import type { ReadDb, SocketDb, Transaction } from '../db/client';
/** Section hits a search returns, one per section, best match first. */
const SECTION_HITS = 10;

/**
 * The text query for a search: every word must appear, and the last one may be cut short, so
 * "sodium pot" finds the sodium-potassium pump while the student is still typing.
 */
function textQuery(query: string) {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length >= 2).slice(0, 8);
  return words.length
    ? words.map((w, i) => (i === words.length - 1 && w.length >= 3 ? `${w}:*` : w)).join(' & ')
    : null;
}

/** A crude stem, so "encomienda" finds "encomiendas" when the snippet is cut. */
const stem = (word: string) => (word.length > 6 ? word.slice(0, Math.max(5, word.length - 3)) : word);
/** The searched words as stems, letters and digits only. */
const stemsOf = (query: string) => [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).map(stem))];

/**
 * The block of a passage that holds most of the searched words, so the reader opens on it. A
 * passage joins its blocks with a blank line, and when the parts do not line up with the blocks
 * the passage's first block is used.
 */
function bestBlock(text: string, blockIds: string[], query: string) {
  const parts = text.split('\n\n');
  if (parts.length !== blockIds.length) return blockIds[0];
  const stems = stemsOf(query);
  const scores = parts.map(p => stems.filter(w => p.toLowerCase().includes(w)).length);
  return blockIds[scores.indexOf(Math.max(...scores))];
}

/** About two lines of a passage, as plain text, where most of the searched words appear together. */
export function snippet(text: string, query: string, size = 200) {
  const plain = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/[*`|>]+|_{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = plain.toLowerCase();
  const stems = stemsOf(query);
  // Stems hold letters and digits only, so each is a plain pattern.
  const places = stems.map(w => [...lower.matchAll(new RegExp(w, 'gu'))].map(m => m.index));
  // The place where the most searched words fall within one snippet, the earliest of equals.
  let found = 0,
    most = 0;
  for (const p of places.flat().sort((x, y) => x - y)) {
    const near = places.filter(list => list.some(q => q >= p - 70 && q <= p + size - 70)).length;
    if (near > most) [found, most] = [p, near];
  }
  // Start at the match's sentence when it begins close by, otherwise at a word a little before it.
  const sentence = Math.max(...['. ', '? ', '! '].map(m => plain.lastIndexOf(m, found) + 2));
  let start = found - sentence <= 120 && sentence > 1 ? sentence : Math.max(0, found - 70);
  if (start > 0 && start !== sentence) start = plain.indexOf(' ', start) + 1 || start;
  let end = Math.min(plain.length, start + size);
  if (end < plain.length) end = plain.lastIndexOf(' ', end) > start ? plain.lastIndexOf(' ', end) : end;
  return `${start > 0 ? '…' : ''}${plain.slice(start, end).trim()}${end < plain.length ? '…' : ''}`;
}

/**
 * Search the workspace: titles of courses, materials, sets, sessions, attempts and topics, and the
 * text of current materials by section, with a snippet and a link to the passage in the reader.
 * Sections use the same text index as the tutor's retrieval. Archived materials and courses are
 * left out of section hits. Everything is read in one round trip.
 */
export async function search(db: ReadDb, workspaceId: string, query: string) {
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const tsquery = textQuery(query);
  const matches = sql`to_tsquery(${searchConfig(detectLanguage(query))}::regconfig, ${tsquery})`;
  const rank = sql<number>`ts_rank_cd(${knowledgeChunks.search}, ${matches}, 32)`;
  const r = await reads(db, {
    courses: db
      .select({ id: courses.id, title: courses.name })
      .from(courses)
      .where(and(eq(courses.workspaceId, workspaceId), ilike(courses.name, pattern)))
      .orderBy(asc(courses.id))
      .limit(10),
    materials: db
      .select({ id: materials.id, title: materials.title, courseId: materials.courseId })
      .from(materials)
      .where(and(eq(materials.workspaceId, workspaceId), ilike(materials.title, pattern)))
      .orderBy(asc(materials.id))
      .limit(10),
    sets: db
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
      .limit(10),
    sessions: db
      .select({ id: tutorSessions.id, title: tutorSessions.title, courseId: tutorSessions.courseId })
      .from(tutorSessions)
      .where(and(eq(tutorSessions.workspaceId, workspaceId), ilike(tutorSessions.title, pattern)))
      .orderBy(asc(tutorSessions.id))
      .limit(10),
    attempts: db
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
      .limit(10),
    topics: db
      .select({ id: topics.id, courseId: topics.courseId, title: topics.title })
      .from(topics)
      .where(and(eq(topics.workspaceId, workspaceId), ilike(topics.title, pattern)))
      .orderBy(asc(topics.id))
      .limit(10),
    // Passages of current materials, several per section, so the best one per section can be kept.
    chunks: db
      .select({
        sectionId: knowledgeChunks.sectionId,
        courseId: knowledgeChunks.courseId,
        materialId: knowledgeChunks.materialId,
        versionId: knowledgeChunks.versionId,
        blockIds: knowledgeChunks.blockIds,
        heading: knowledgeChunks.heading,
        text: knowledgeChunks.text,
        materialTitle: materials.title,
        rank,
      })
      .from(knowledgeChunks)
      .innerJoin(
        materials,
        and(eq(materials.id, knowledgeChunks.materialId), eq(materials.currentVersionId, knowledgeChunks.versionId)),
      )
      .innerJoin(courses, eq(courses.id, knowledgeChunks.courseId))
      .where(
        and(
          eq(knowledgeChunks.workspaceId, workspaceId),
          eq(knowledgeChunks.kind, 'text'),
          eq(materials.archived, false),
          eq(courses.archived, false),
          tsquery ? sql`${knowledgeChunks.search} @@ ${matches}` : sql`false`,
        ),
      )
      .orderBy(sql`${rank} desc`, asc(knowledgeChunks.id))
      .limit(SECTION_HITS * 4),
    // Each result names its course, so the same title in two courses can be told apart.
    names: db.select({ id: courses.id, name: courses.name }).from(courses).where(eq(courses.workspaceId, workspaceId)),
  });
  type Found = { title: string; category: string; to: string; courseId?: string; material?: string; snippet?: string };
  const found: Found[] = [
    ...r.courses.map(c => ({ title: c.title, category: 'Course', to: `/course/${c.id}` })),
    ...r.materials.map(m => ({ title: m.title, courseId: m.courseId, category: 'Material', to: `/materials/${m.id}` })),
    ...r.sets.map(s => ({ title: s.title, courseId: s.courseId, category: 'Practice set', to: `/sets/${s.id}` })),
    ...r.sessions.map(s => ({ title: s.title, courseId: s.courseId, category: 'Tutor session', to: `/tutor/${s.id}` })),
    ...r.attempts.map(a => ({ title: a.title, courseId: a.courseId, category: 'Attempt', to: `/attempts/${a.id}` })),
    ...r.topics.map(t => ({
      title: t.title,
      courseId: t.courseId,
      category: 'Topic',
      to: `/course/${t.courseId}/topics/${t.id}`,
    })),
  ];
  const seen = new Set<string>();
  for (const c of [...r.chunks].sort((a, b) => b.rank - a.rank)) {
    if (seen.has(c.sectionId) || seen.size >= SECTION_HITS) continue;
    seen.add(c.sectionId);
    const block = bestBlock(c.text, c.blockIds, query);
    found.push({
      title: c.heading || c.materialTitle,
      courseId: c.courseId,
      category: 'Section',
      to: `/materials/${c.materialId}/versions/${c.versionId}${block ? `#block-${block}` : ''}`,
      material: c.materialTitle,
      snippet: snippet(c.text, query),
    });
  }
  const names = new Map(r.names.map(c => [c.id, c.name]));
  return {
    results: found.map(({ courseId, ...x }) => ({ ...x, course: courseId ? (names.get(courseId) ?? null) : null })),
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
    /** A question from the agent, answered by tapping a reply. */
    ask?: { actionId: string; replies: string[] };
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

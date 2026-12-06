import { and, eq, sql } from 'drizzle-orm';
import type { BackendBindings } from '../config';
import { transaction, type SocketDb } from '../db/client';
import { courses, preferences, user, workspaces, workspaceStorage } from '../db/schema';
import { storageDeadline } from './storage';
import { CONSENT_VERSION } from '../../shared/contracts/workspace';
import { notFound } from '../errors';

/** Prefixes under which a workspace's files live in the bucket, each followed by the workspace id. */
const FILE_PREFIXES = ['staging', 'originals', 'assets', 'raw'];

/** Record that the student agreed to the current pilot terms. The time is the server's. */
export async function recordConsent(db: SocketDb, workspaceId: string) {
  const [row] = await db
    .update(preferences)
    .set({ consentVersion: CONSENT_VERSION, consentedAt: new Date() })
    .where(eq(preferences.workspaceId, workspaceId))
    .returning({ consentVersion: preferences.consentVersion, consentedAt: preferences.consentedAt });
  if (!row) throw notFound();
  return { consentVersion: row.consentVersion, consentedAt: row.consentedAt?.toISOString() ?? null };
}

/**
 * Delete an account and everything in it: the user, their sign-in records, the workspace and every
 * course, material, answer, tutor turn, agent action and AI call record, then their files in storage.
 *
 * Most rows go by cascade from the user. A few links between rows of the same workspace (a set's
 * questions, a material's current version, a course's syllabus, sessions on the plan) guard single
 * deletes elsewhere, so they are cleared first, in one transaction. Files are removed after the
 * database commits, so a storage failure never leaves rows pointing at missing files. Any file left
 * behind lives under the deleted workspace's id and is reported in the logs.
 */
export async function deleteAccount(env: BackendBindings, db: SocketDb, userId: string) {
  const workspaceId = await transaction(db, async tx => {
    const [own] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerUserId, userId))
      .for('update');
    if (own) {
      const w = own.id;
      await tx.execute(sql`update courses set syllabus_material_id = null where workspace_id = ${w}`);
      await tx.execute(sql`update materials set current_version_id = null where workspace_id = ${w}`);
      await tx.execute(sql`delete from learning_sets where workspace_id = ${w}`);
      await tx.execute(sql`delete from tutor_sessions where workspace_id = ${w}`);
      await tx.execute(sql`delete from uploads where workspace_id = ${w}`);
      await tx.execute(sql`delete from planned_sessions where workspace_id = ${w}`);
      await tx.execute(sql`delete from materials where workspace_id = ${w}`);
    }
    await tx.delete(user).where(eq(user.id, userId));
    return own?.id ?? null;
  });
  let filesLeft = 0;
  if (workspaceId && env.MATERIALS_BUCKET) {
    const bucket = env.MATERIALS_BUCKET;
    for (const prefix of FILE_PREFIXES) {
      try {
        let cursor: string | undefined;
        do {
          const page = await storageDeadline(bucket.list({ prefix: `${prefix}/${workspaceId}/`, cursor }), 20000);
          if (page.objects.length) await storageDeadline(bucket.delete(page.objects.map(o => o.key)), 20000);
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      } catch {
        filesLeft++;
      }
    }
    if (filesLeft)
      console.error(JSON.stringify({ operation: 'account-deletion', workspaceId, failedPrefixes: filesLeft }));
  }
  return { deleted: true, filesComplete: filesLeft === 0 };
}

/**
 * Delete one course and everything in it, archived or not: its materials and files, topics,
 * questions, practice and exam history, tutor sessions, goals and planned sessions. As with an
 * account, links that guard single deletes are cleared first and files go after the commit. The
 * course's uploads stop counting toward the workspace's storage.
 */
export async function deleteCourse(env: BackendBindings, db: SocketDb, workspaceId: string, courseId: string) {
  const keys = await transaction(db, async tx => {
    const w = workspaceId,
      c = courseId;
    const [course] = await tx
      .select({ id: courses.id })
      .from(courses)
      .where(and(eq(courses.workspaceId, w), eq(courses.id, c)))
      .for('update');
    if (!course) throw notFound();
    await tx.insert(workspaceStorage).values({ workspaceId: w }).onConflictDoNothing();
    const files = await tx.execute(
      sql`select key from file_objects where workspace_id = ${w} and course_id = ${c} union all select staging_key from uploads where workspace_id = ${w} and course_id = ${c}`,
    );
    await tx.execute(sql`
      update workspace_storage set
        used_bytes = greatest(0, used_bytes - (select coalesce(sum(size), 0) from file_objects where workspace_id = ${w} and course_id = ${c} and role = 'original')),
        reserved_bytes = greatest(0, reserved_bytes - (select coalesce(sum(expected_size), 0) from uploads where workspace_id = ${w} and course_id = ${c} and state = 'pending')),
        pending_count = greatest(0, pending_count - (select count(*)::int from uploads where workspace_id = ${w} and course_id = ${c} and state = 'pending'))
      where workspace_id = ${w}`);
    await tx.execute(sql`update courses set syllabus_material_id = null where workspace_id = ${w} and id = ${c}`);
    await tx.execute(
      sql`update materials set current_version_id = null where workspace_id = ${w} and course_id = ${c}`,
    );
    await tx.execute(sql`delete from learning_sets where workspace_id = ${w} and course_id = ${c}`);
    await tx.execute(sql`delete from tutor_sessions where workspace_id = ${w} and course_id = ${c}`);
    await tx.execute(sql`delete from uploads where workspace_id = ${w} and course_id = ${c}`);
    await tx.execute(sql`delete from planned_sessions where workspace_id = ${w} and course_id = ${c}`);
    await tx.execute(sql`delete from materials where workspace_id = ${w} and course_id = ${c}`);
    await tx.delete(courses).where(and(eq(courses.workspaceId, w), eq(courses.id, c)));
    return (files.rows as { key: string }[]).map(r => r.key);
  });
  let filesComplete = true;
  if (env.MATERIALS_BUCKET && keys.length)
    for (let i = 0; i < keys.length; i += 1000)
      try {
        await storageDeadline(env.MATERIALS_BUCKET.delete(keys.slice(i, i + 1000)), 20000);
      } catch {
        filesComplete = false;
      }
  if (!filesComplete) console.error(JSON.stringify({ operation: 'course-deletion', workspaceId, courseId }));
  return { deleted: true, filesComplete };
}

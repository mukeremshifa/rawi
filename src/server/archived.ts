import { sql } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { archived } from './errors';
import type { BackendContext } from './http';

/**
 * Where each write names its course: directly, or through the record it changes. The course's own
 * settings are left to the service, which still lets an archived course be restored or deleted.
 * Downloading a file is a read that happens to be a POST.
 */
const OWNERS: [RegExp, string][] = [
  [/^\/api\/v1\/courses\/([^/]+)\/(?!delete$)/, 'courses'],
  [/^\/api\/v1\/materials\/([^/]+)(?!.*\/download$)/, 'materials'],
  [/^\/api\/v1\/uploads\/([^/]+)/, 'uploads'],
  [/^\/api\/v1\/sets\/([^/]+)/, 'learning_sets'],
  [/^\/api\/v1\/runs\/([^/]+)/, 'learning_runs'],
  [/^\/api\/v1\/exams\/([^/]+)/, 'exam_configs'],
  [/^\/api\/v1\/scopes\/([^/]+)/, 'scopes'],
  [/^\/api\/v1\/tutor\/([^/]+)/, 'tutor_sessions'],
  [/^\/api\/v1\/goals\/([^/]+)/, 'study_goals'],
];

/** An archived course is read-only: every change inside it is refused until it is restored. */
export const refuseArchived: MiddlewareHandler<BackendContext> = async (c, next) => {
  if (['GET', 'HEAD'].includes(c.req.method)) return next();
  for (const [pattern, table] of OWNERS) {
    const id = c.req.path.match(pattern)?.[1];
    if (!id) continue;
    if (!/^[0-9a-f-]{36}$/i.test(id)) break;
    const course =
      table === 'courses'
        ? sql`select archived from courses where id = ${id} and workspace_id = ${c.get('workspaceId')}`
        : sql`select c.archived from ${sql.identifier(table)} t join courses c on c.id = t.course_id where t.id = ${id} and t.workspace_id = ${c.get('workspaceId')}`;
    const { rows } = await c.get('db').execute(course);
    if ((rows[0] as { archived: boolean } | undefined)?.archived) throw archived();
    break;
  }
  return next();
};

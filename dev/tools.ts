/**
 * Development only. Runs a two-tool loop on the chat route (Claude Haiku 5.5 on Bedrock) in the
 * workspace of an existing account, on the designated development database, and prints each step
 * from the ai-call log with its cost. No bundle imports it.
 *
 *   npx tsx dev/tools.ts --email EXISTING_EMAIL
 *
 * Three cases: `run` on a question that needs both tools, `runStream` given a course id that fails
 * the tool's check, and a loop capped at two steps, so its second step has to reply. The tools
 * only read the workspace. Each case costs well under a cent.
 */
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { socketDb } from '../src/server/db/client';
import * as s from '../src/server/db/schema';
import type { BackendBindings } from '../src/server/config';
import { budget, run, runStream, type CallContext, type Served, type Task } from '../src/server/ai/engine';
import { tool, ToolError, type Toolkit, type ToolUse } from '../src/server/ai/tools';
import { house } from '../src/server/ai/style';

const args = process.argv.slice(2);
const email = args[args.indexOf('--email') + 1]?.toLowerCase();
if (!args.includes('--email') || !email) throw new Error('Pass --email EXISTING_EMAIL.');
const config = parseEnv(readFileSync('.dev.vars', 'utf8'));
if (!config.DATABASE_URL || config.R2_ENVIRONMENT !== 'development')
  throw new Error('The designated .dev.vars development backend is required.');
const env = { ...config } as unknown as BackendBindings;
const { db, close } = socketDb(config.DATABASE_URL, 2);

interface Ask {
  question: string;
}

const listCourses = tool({
  name: 'list_courses',
  description: "List the student's courses with their ids.",
  input: z.object({}),
  run: async (_args, { ctx }: ToolUse<Ask>) =>
    db
      .select({ id: s.courses.id, name: s.courses.name })
      .from(s.courses)
      .where(and(eq(s.courses.workspaceId, ctx.workspaceId), eq(s.courses.archived, false)))
      .orderBy(asc(s.courses.createdAt)),
});
const courseTopics = tool({
  name: 'course_topics',
  description: 'List the topics of one course, in order. Takes a course id from list_courses.',
  // A refinement never reaches the JSON Schema the model sees, so an id it makes up gets past the
  // schema and fails here, and the check's message goes back to the model as the tool's result.
  input: z.object({ courseId: z.string().refine(v => z.uuid().safeParse(v).success, 'not a course id') }),
  run: async ({ courseId }, { ctx }: ToolUse<Ask>) => {
    const [course] = await db
      .select({ id: s.courses.id })
      .from(s.courses)
      .where(and(eq(s.courses.workspaceId, ctx.workspaceId), eq(s.courses.id, courseId)));
    if (!course) throw new ToolError('No course with that id. Call list_courses for the ids.');
    const rows = await db
      .select({ title: s.topics.title })
      .from(s.topics)
      .where(and(eq(s.topics.workspaceId, ctx.workspaceId), eq(s.topics.courseId, courseId)))
      .orderBy(asc(s.topics.order));
    return rows.map(r => r.title);
  },
});

const askTask = (tools: Toolkit<Ask>): Task<Ask, string> => ({
  name: 'dev.tools',
  promptVersion: 'dev-tools-v1',
  needs: { skill: 'chat', data: 'student', lane: 'interactive', maxOutput: 300, cache: 'none', attempts: 1 },
  language: () => 'en',
  build: i => ({
    system: [
      "You answer a student's questions about their courses in Rawi. Look things up with the tools. Never guess an id.",
      'Call the tools you need before you write anything. Then answer in one or two sentences.',
      house('en'),
    ].join('\n'),
    prompt: i.question,
  }),
  check: r => r.text.trim() || null,
  tools,
});

async function report(label: string, operationId: string, served: Served<string>, ms: number) {
  console.log(`\n=== ${label} (${ms} ms)`);
  console.log(`reply: ${served.value}`);
  for (const t of served.tools ?? [])
    console.log(
      `tool  step ${t.step} ${t.name} ${t.ok ? 'ok' : 'refused'} input ${JSON.stringify(t.input)} -> ${t.output.slice(0, 160)}`,
    );
  const rows = await db.execute(
    sql`select step, model, state, validation, error, usage, charged_micros, latency_ms, ttft_ms from ai_calls where operation_id = ${operationId} order by created_at`,
  );
  let total = 0;
  for (const r of rows.rows as {
    step: number;
    model: string;
    state: string;
    validation: string | null;
    error: string | null;
    usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
    charged_micros: number | null;
    latency_ms: number | null;
    ttft_ms: number | null;
  }[]) {
    total += Number(r.charged_micros ?? 0);
    const u = r.usage;
    console.log(
      `call  step ${r.step} ${r.model} ${r.state} ${r.validation ?? '-'}${r.error ? ` ${r.error}` : ''}` +
        ` in ${u ? u.input + u.cacheRead + u.cacheWrite : '?'} out ${u?.output ?? '?'}` +
        ` cost $${(Number(r.charged_micros ?? 0) / 1e6).toFixed(6)} ${r.latency_ms} ms${r.ttft_ms !== null ? ` first ${r.ttft_ms} ms` : ''}`,
    );
  }
  console.log(`total $${(total / 1e6).toFixed(6)} over ${rows.rows.length} calls`);
}

try {
  const [user] = await db
    .select({ id: s.user.id })
    .from(s.user)
    .where(sql`lower(${s.user.email}) = ${email}`);
  const [workspace] = user
    ? await db.select({ id: s.workspaces.id }).from(s.workspaces).where(eq(s.workspaces.ownerUserId, user.id))
    : [];
  if (!workspace) throw new Error('No workspace for that account. Sign in once first.');
  const [course] = await db
    .select({ name: s.courses.name })
    .from(s.courses)
    .where(and(eq(s.courses.workspaceId, workspace.id), eq(s.courses.archived, false)))
    .orderBy(asc(s.courses.createdAt))
    .limit(1);
  if (!course) throw new Error('The account has no course yet.');
  const both = [listCourses, courseTopics];
  const context = (): CallContext => ({
    db,
    workspaceId: workspace.id,
    operationId: crypto.randomUUID(),
    budget: budget(8, 50_000, 120),
  });

  {
    const ctx = context(),
      started = Date.now();
    const served = await run(env, ctx, askTask({ allow: both, maxSteps: 4, maxTokens: 20_000 }), {
      question: `Which topics does my ${course.name} course cover?`,
    });
    await report('run: both tools', ctx.operationId!, served, Date.now() - started);
  }
  {
    const ctx = context(),
      started = Date.now();
    const stream = runStream(env, ctx, askTask({ allow: both, maxSteps: 5, maxTokens: 30_000 }), {
      question:
        'Call course_topics with the course id CELL-BIO, then tell me its topics and say in a sentence or two what each one is about.',
    });
    let first: number | null = null,
      streamed = '';
    for (;;) {
      const next = await stream.next();
      if (next.done) {
        await report('runStream: an id that fails the check', ctx.operationId!, next.value, Date.now() - started);
        console.log(`first word after ${first} ms, ${streamed.length} characters streamed`);
        break;
      }
      first ??= Date.now() - started;
      streamed += next.value;
    }
  }
  {
    const ctx = context(),
      started = Date.now();
    const served = await run(env, ctx, askTask({ allow: both, maxSteps: 2, maxTokens: 20_000 }), {
      question: `Which topics does my ${course.name} course cover?`,
    });
    await report('run: capped at two steps', ctx.operationId!, served, Date.now() - started);
  }
} finally {
  await close();
}

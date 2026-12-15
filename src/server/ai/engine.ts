import { eq, sql } from 'drizzle-orm';
import type { BackendBindings } from '../config';
import type { ReadDb, SocketDb } from '../db/client';
import { aiCalls } from '../db/schema';
import { ApiError } from '../errors';
import { ProviderError, type ModelRequest, type ModelResult, type ToolSpec, type Turn } from './adapters/types';
import { cost, estimateTokens, PREFERENCE, reservation, route as routeById, type Route } from './catalog';
import { allowed, fundingFor, type Funding } from './funding';
import { checkpoint, reserve, settle } from './meter';
import { checkCall, runCall, specsOf, type Checked, type ToolRecord, type Toolkit } from './tools';
import type { DataClass, Language, ServiceTier, Skill, Usage } from './types';

/**
 * What a task needs from a model. Routes come from data by skill, so a task never names a
 * model and a model swap never touches a task.
 */
export interface Needs {
  skill: Skill;
  /** `student` when the input carries anything a student wrote. It decides which routes may serve. */
  data: DataClass;
  /** Background work takes the flex lane where a route offers it. */
  lane: 'interactive' | 'background';
  maxOutput: number;
  cache: ModelRequest['cache'];
  /** Routes tried in turn when a check fails, the first included. Bounds what one task can spend. */
  attempts?: number;
}

/**
 * Everything the engine needs to serve one kind of AI work. `build` is the context builder,
 * `check` the validator. A failed check moves to the next route for the skill.
 */
export interface Task<I, O> {
  name: string;
  promptVersion: string;
  needs: Needs;
  temperature?: number;
  language: (input: I) => Language;
  build: (input: I, route: Route) => Omit<ModelRequest, Engine>;
  check: (result: ModelResult, input: I) => O | null;
  /**
   * Tools the model may call over several steps before its reply. Each step is its own call in
   * the log, and the check runs on the reply. A task with tools ends in text, so it gives no schema.
   */
  tools?: Toolkit<I>;
}
/** Request fields the engine fills in, from the task's needs and its tool loop. */
type Engine = 'maxOutput' | 'cache' | 'serviceTier' | 'temperature' | 'tools' | 'toolChoice' | 'turns';

export interface CallContext {
  db: SocketDb;
  workspaceId: string;
  operationId?: string;
  jobId?: string;
  signal?: AbortSignal;
  budget?: Budget;
  funding?: Funding;
  ahead?: Promise<Ahead | null>;
}

/**
 * Limits for one operation across all its calls and retries: how many calls, how much reserved
 * spend and until when. Reaching one stops the operation before the next call.
 */
export interface Budget {
  calls: number;
  micros: number;
  maxCalls: number;
  maxMicros: number;
  until: number;
}
export const budget = (maxCalls: number, maxMicros: number, seconds: number): Budget => ({
  calls: 0,
  micros: 0,
  maxCalls,
  maxMicros,
  until: Date.now() + seconds * 1000,
});
function spend(ctx: CallContext, micros: number) {
  const b = ctx.budget;
  if (!b) return;
  if (b.calls + 1 > b.maxCalls || b.micros + micros > b.maxMicros || Date.now() > b.until)
    throw new AiFailed(
      429,
      'ai_operation_limit',
      'This request reached its limit for AI work, so nothing more was sent. What was finished is kept.',
    );
  b.calls++;
  b.micros += micros;
}
export interface Served<O> {
  value: O;
  route: Route;
  /** The call that wrote the reply. In a tool loop, its last step. */
  callId: string;
  result: ModelResult;
  /** Every tool call of a loop, in order. */
  tools?: ToolRecord[];
}

export class AiFailed extends ApiError {}

/** The funding source for this context, resolved once per operation. */
export async function funding(env: BackendBindings, ctx: CallContext) {
  return (ctx.funding ??= await fundingFor(env, ctx.db, ctx.workspaceId));
}

/* ── Health ──────────────────────────────────────────────────────────────── */

/** Routes that refused or failed recently, shared through the trace and kept per isolate briefly. */
let health: { at: number; down: Set<string> } | null = null;
const localDown = new Map<string, number>();
async function downRoutes(db: ReadDb | SocketDb) {
  if (!health || Date.now() - health.at > 30_000) {
    const rows =
      await db.execute(sql`select vendor, model from ${aiCalls} where created_at > now() - interval '5 minutes'
      group by vendor, model having count(*) filter (where error is not null and state <> 'settled') >= 3 and count(*) filter (where state = 'settled') = 0`);
    health = {
      at: Date.now(),
      down: new Set((rows.rows as { vendor: string; model: string }[]).map(r => `${r.vendor}:${r.model}`)),
    };
  }
  const down = new Set(health.down);
  for (const [key, until] of localDown) if (until > Date.now()) down.add(key);
  return down;
}
const markDown = (r: Route) => localDown.set(`${r.vendor}:${r.model}`, Date.now() + 60_000);

/** The routes that may serve a skill now under this funding, in preference order. */
export async function routesFor(db: ReadDb | SocketDb, f: Funding, skill: Skill, data: DataClass = 'institution') {
  const down = await downRoutes(db);
  return PREFERENCE[skill]
    .map(id => routeById(id)!)
    .filter(r => allowed(f, r, data) && !down.has(`${r.vendor}:${r.model}`));
}

/** When nothing may serve, say whether only the student-content rule stood in the way. */
function unavailable(f: Funding, needs: Needs) {
  const blocked =
    needs.data === 'student' && PREFERENCE[needs.skill].some(id => allowed(f, routeById(id)!, 'institution'));
  return blocked
    ? new AiFailed(
        503,
        'ai_no_private_route',
        'No AI service that keeps no copy of what you write is available right now, so nothing was sent. Try again in a few minutes.',
      )
    : new AiFailed(
        503,
        'ai_unavailable',
        'AI is not available right now. Nothing was charged. Try again in a few minutes.',
      );
}

/* ── Running tasks ───────────────────────────────────────────────────────── */

function trace(fields: Record<string, unknown>) {
  console.log(JSON.stringify({ operation: 'ai-call', ...fields }));
}
const requestText = (req: Omit<ModelRequest, Engine>) =>
  [
    req.system,
    req.context ?? '',
    ...(req.history ?? []).map(h => h.text),
    req.prompt,
    req.schema ? JSON.stringify(req.schema) : '',
  ].join('\n');

/** How long a call may take before it is abandoned as uncertain. The flex lane queues, so it gets longer. */
const TIMEOUT_MS: Record<ServiceTier, number> = { standard: 60_000, flex: 150_000 };
const deadline = (ctx: CallContext, tier: ServiceTier) =>
  AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS[tier]), ...(ctx.signal ? [ctx.signal] : [])]);
/**
 * Settles with the signal, whatever the adapter does with it. A vendor client that ignores an
 * abort mid-read would otherwise hold a stopped or timed-out call open.
 */
function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ProviderError('aborted', false));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ProviderError('aborted', false));
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      v => {
        signal.removeEventListener('abort', stop);
        resolve(v);
      },
      e => {
        signal.removeEventListener('abort', stop);
        reject(e);
      },
    );
  });
}

/** The student stopped a streamed reply. What arrived is kept, and the call stays charged as uncertain. */
export class Cancelled extends Error {
  constructor(
    readonly text: string,
    readonly callId: string,
    readonly route: Route,
  ) {
    super('cancelled');
  }
}

/* ── Tool loops ──────────────────────────────────────────────────────────── */

/**
 * A tool loop in progress. It outlives a route: when a step is refused before generating, the next
 * route carries on from the same turns, so no tool runs twice.
 */
interface Loop<I> {
  kit: Toolkit<I>;
  specs: ToolSpec[];
  turns: Turn[];
  /** Tokens the loop's calls have used, input and output. */
  used: number;
  /** Steps that called tools. */
  steps: number;
  records: ToolRecord[];
}
const loopOf = <I>(task: Task<I, unknown>): Loop<I> | undefined =>
  task.tools && { kit: task.tools, specs: specsOf(task.tools.allow), turns: [], used: 0, steps: 0, records: [] };
/** Room for the tool instructions a vendor adds on its side, which the request text does not show. */
const TOOL_TOKENS = 500;
const loopText = <I>(loop: Loop<I>) =>
  [
    JSON.stringify(loop.specs),
    ...loop.turns.map(t =>
      t.role === 'tool' ? t.content : [t.text, ...t.calls.map(c => `${c.name} ${c.arguments}`)].join('\n'),
    ),
  ].join('\n');
const tokensOf = (u: Usage) => u.input + u.cacheRead + u.cacheWrite + u.output + u.reasoning;
/** Told to the model on a loop's last step, after the last tool result. */
const LAST_STEP = 'No more tool calls are allowed. Write your reply now from what you have.';
/**
 * Whether the operation's budget leaves room for this step and one more. Without it the step is
 * the loop's reply, so the loop ends in an answer rather than at the limit.
 */
function room(ctx: CallContext, micros: number) {
  const b = ctx.budget;
  return !b || (b.calls + 2 <= b.maxCalls && b.micros + 2 * micros <= b.maxMicros);
}

/** One prepared call: the request, its lane and its reservation. Null when the route is too small. */
function prepare<I>(task: Task<I, unknown>, input: I, r: Route, language: Language, ctx: CallContext, loop?: Loop<I>) {
  const base = task.build(input, r);
  if (loop && base.schema) throw new Error(`${task.name}: a task with tools ends in text, so it gives no schema.`);
  const text = loop ? `${requestText(base)}\n${loopText(loop)}` : requestText(base);
  const tokens = estimateTokens(text, language) + (loop ? TOOL_TOKENS : 0);
  if (tokens > r.context) return null;
  const tier: ServiceTier = task.needs.lane === 'background' && r.flex ? 'flex' : 'standard';
  const reserved = reservation(r, tokens, task.needs.maxOutput, tier, base.images?.length ?? 0);
  // The loop's last step: the step cap or the token budget is reached, or the operation has room for one call only.
  const last =
    !!loop &&
    (loop.steps + 1 >= loop.kit.maxSteps ||
      loop.used + tokens + task.needs.maxOutput > loop.kit.maxTokens ||
      !room(ctx, reserved));
  const turns =
    loop && last && loop.turns.at(-1)?.role === 'tool'
      ? loop.turns.map((t, i, all) =>
          i === all.length - 1 && t.role === 'tool' ? { ...t, content: `${t.content}\n\n${LAST_STEP}` } : t,
        )
      : loop?.turns;
  const request: ModelRequest = {
    ...base,
    maxOutput: task.needs.maxOutput,
    cache: task.needs.cache,
    serviceTier: tier,
    temperature: task.temperature,
    ...(loop ? { tools: loop.specs, toolChoice: last ? ('none' as const) : ('auto' as const), turns } : {}),
  };
  return { request, tier, reserved, tokens, last };
}

/**
 * The tools a step asked for, checked before its call is settled so the log says whether every
 * input passed. Settling first also frees the call's slot, so a tool may run AI work of its own.
 */
const checkStep = <I>(loop: Loop<I>, result: ModelResult) => result.calls!.map(c => checkCall(loop.kit.allow, c));
/** Run a step's calls in order and add them to the loop. A tool's own fault is thrown. */
async function act<I>(
  env: BackendBindings,
  ctx: CallContext,
  loop: Loop<I>,
  input: I,
  text: string,
  checked: Checked<I>[],
  step: number,
) {
  loop.turns.push({ role: 'assistant', text, calls: checked.map(c => c.call) });
  for (const c of checked) {
    const record = await runCall(c, { env, ctx, input, step });
    loop.records.push(record);
    loop.turns.push({ role: 'tool', id: c.call.id, content: record.output });
  }
}
/**
 * The calls code makes before the model's first step, added to the loop as if the model had made
 * them. They spend no step, so the loop's step cap still counts the model's own calls.
 */
async function begin<I>(env: BackendBindings, ctx: CallContext, loop: Loop<I> | undefined, input: I) {
  const calls = loop?.kit.first?.(input) ?? [];
  if (!loop || !calls.length) return;
  const checked = calls.map((c, i) =>
    checkCall(loop.kit.allow, { id: `rawi_${i}`, name: c.name, arguments: JSON.stringify(c.args ?? {}) }),
  );
  await act(env, ctx, loop, input, '', checked, 0);
}

/** Told to the model after a step whose text the student already sees, so the next step does not write it again. */
const SHOWN =
  'The student already sees the text you wrote before these calls. Do not write it again. Add only what the results change, in a sentence or two, or nothing at all.';
/** Content words of a sentence, for telling whether a later step says again what was shown. */
const wordsOf = (sentence: string) =>
  new Set(
    sentence
      .toLowerCase()
      .replace(/\[\[[^\]]*\]\]/g, ' ')
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
  );
const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+/).filter(s => s.trim());
/**
 * What a later step adds to text a stream already showed. A model that wrote its reply before
 * calling a tool often writes it again after the result, so a sentence most of whose words one shown
 * sentence already has is left out, and a paragraph left with nothing goes too.
 */
export function unrepeated(shown: string, text: string) {
  const before = sentencesOf(shown).map(wordsOf);
  const repeats = (sentence: string) => {
    const own = [...wordsOf(sentence)];
    return own.length >= 4 && before.some(b => own.filter(w => b.has(w)).length / own.length >= 0.7);
  };
  const paragraphs = text
    .split(/\n{2,}/)
    .map(p =>
      sentencesOf(p.trim())
        .filter(s => !repeats(s))
        .join(' '),
    )
    .filter(Boolean);
  return paragraphs.join('\n\n');
}

/**
 * Walk the routes for the task's skill. A route that refused before generating gives way to the
 * next. A failed check moves on too, up to the task's attempts. An uncertain outcome stops the
 * run: it stays charged and is never retried automatically. A task with tools loops on a route
 * until the model replies without calling one, and a route that takes over carries on the loop.
 */
export async function run<I, O>(
  env: BackendBindings,
  ctx: CallContext,
  task: Task<I, O>,
  input: I,
): Promise<Served<O>> {
  const f = await funding(env, ctx);
  const language = task.language(input);
  const attempts = task.needs.attempts ?? 2;
  const loop = loopOf(task);
  await begin(env, ctx, loop, input);
  let step = 0,
    checks = 0,
    lastError = 'unavailable';
  routes: for (const r of await routesFor(ctx.db, f, task.needs.skill, task.needs.data)) {
    if (checks >= attempts) break;
    for (;;) {
      const call = prepare(task, input, r, language, ctx, loop);
      if (!call) continue routes;
      spend(ctx, call.reserved);
      const callId = await reserve(ctx.db, f, {
        workspaceId: ctx.workspaceId,
        operationId: ctx.operationId,
        jobId: ctx.jobId,
        task: task.name,
        step,
        route: r,
        serviceTier: call.tier,
        language,
        reservedMicros: call.reserved,
      });
      const started = Date.now();
      let result: ModelResult;
      const limit = deadline(ctx, call.tier);
      try {
        result = await within(f.adapters[r.vendor]!.generate(r, call.request, limit), limit);
      } catch (error) {
        const e = error instanceof ProviderError ? error : new ProviderError(String(error), false);
        await settle(ctx.db, callId, {
          state: e.certain ? 'released' : 'ambiguous',
          error: e.message.slice(0, 300),
          latencyMs: Date.now() - started,
        });
        trace({
          task: task.name,
          model: r.model,
          vendor: r.vendor,
          source: f.source.id,
          language,
          step,
          outcome: e.certain ? 'refused' : 'uncertain',
          error: e.message.slice(0, 120),
        });
        if (!e.certain)
          throw new AiFailed(
            502,
            'ai_uncertain',
            'The AI service stopped responding partway. This request was not repeated, so nothing was saved twice.',
          );
        markDown(r);
        lastError = e.message;
        step++;
        continue routes;
      }
      if (loop) loop.used += tokensOf(result.usage);
      if (loop && !call.last && result.calls?.length) {
        const checked = checkStep(loop, result);
        const validation = checked.every(c => !('error' in c)) ? 'passed' : 'failed';
        await settle(ctx.db, callId, {
          state: 'settled',
          chargedMicros: result.costMicros ?? cost(r, result.usage, call.tier),
          usage: result.usage,
          latencyMs: result.latencyMs,
          ttftMs: result.ttftMs,
          validation,
          ...(result.stop === 'end' ? {} : { error: `stop_${result.stop}` }),
        });
        trace({
          task: task.name,
          model: r.model,
          vendor: r.vendor,
          source: f.source.id,
          language,
          step,
          usage: result.usage,
          latencyMs: result.latencyMs,
          validation,
          stop: result.stop,
          tools: result.calls.map(c => c.name),
        });
        await act(env, ctx, loop, input, result.text, checked, step);
        loop.steps++;
        step++;
        continue;
      }
      const value = result.stop === 'end' ? task.check(result, input) : null;
      const validation = value === null ? 'failed' : 'passed';
      await settle(ctx.db, callId, {
        state: 'settled',
        chargedMicros: result.costMicros ?? cost(r, result.usage, call.tier),
        usage: result.usage,
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        validation,
        ...(result.stop === 'end' ? {} : { error: `stop_${result.stop}` }),
      });
      trace({
        task: task.name,
        model: r.model,
        vendor: r.vendor,
        source: f.source.id,
        language,
        step,
        usage: result.usage,
        latencyMs: result.latencyMs,
        validation,
        stop: result.stop,
      });
      if (value !== null) return { value, route: r, callId, result, ...(loop ? { tools: loop.records } : {}) };
      // Keep the start of a rejected answer so the check can be diagnosed from the trace.
      await ctx.db
        .update(aiCalls)
        .set({ partial: (result.text || JSON.stringify(result.json ?? null)).slice(0, 2000) })
        .where(eq(aiCalls.id, callId));
      lastError = `invalid_${result.stop}`;
      checks++;
      step++;
      continue routes;
    }
  }
  if (lastError.startsWith('invalid'))
    throw new AiFailed(502, 'ai_invalid', 'The AI answer did not pass its checks, so nothing was saved.');
  throw unavailable(f, task.needs);
}

/**
 * A reservation made before the request is built, from an upper bound on its size, so it runs
 * alongside the work that prepares the request instead of after it. `runStream` uses it for the
 * route it was made for, and it is released unused otherwise.
 */
export interface Ahead {
  callId: string;
  route: Route;
  tier: ServiceTier;
  inputTokens: number;
}
export async function reserveAhead<I>(
  env: BackendBindings,
  ctx: CallContext,
  task: Task<I, unknown>,
  inputTokens: number,
  language: Language,
): Promise<Ahead | null> {
  const f = await funding(env, ctx);
  const [r] = await routesFor(ctx.db, f, task.needs.skill, task.needs.data);
  if (!r) return null;
  const tier: ServiceTier = task.needs.lane === 'background' && r.flex ? 'flex' : 'standard';
  const micros = reservation(r, inputTokens, task.needs.maxOutput, tier);
  spend(ctx, micros);
  const callId = await reserve(ctx.db, f, {
    workspaceId: ctx.workspaceId,
    operationId: ctx.operationId,
    task: task.name,
    step: 0,
    route: r,
    serviceTier: tier,
    language,
    reservedMicros: micros,
  });
  return { callId, route: r, tier, inputTokens };
}
/** Release a reservation made ahead that no call used. */
export async function releaseAhead(ctx: CallContext) {
  const ahead = await ctx.ahead?.catch(() => null);
  if (ahead) await settle(ctx.db, ahead.callId, { state: 'released', error: 'unused', latencyMs: 0 });
  ctx.ahead = undefined;
}

/**
 * In a step that may still call tools, streamed text is held until it passes this length or the
 * step ends without a call. Models announce a call in a sentence or two first, and that is not the
 * reply. Claude Haiku's announcements ran to about 250 characters, and holding 500 delays a reply's
 * first word by about half a second.
 */
const PREAMBLE_CHARS = 500;

/**
 * Stream a text task. Text already shown cannot be taken back, so a stream never moves to another
 * route after a call has shown text. A route that refuses before any text gives way to the next.
 * When the context's signal aborts, the stream stops and `Cancelled` carries the text shown. A task
 * with tools streams every step, and the text the check and the caller get is the text shown.
 */
export async function* runStream<I>(
  env: BackendBindings,
  ctx: CallContext,
  task: Task<I, string>,
  input: I,
  onCall?: (callId: string, route: Route) => void,
): AsyncGenerator<string, Served<string>> {
  const f = await funding(env, ctx);
  const language = task.language(input);
  const loop = loopOf(task);
  await begin(env, ctx, loop, input);
  let step = 0,
    shown = '',
    previous: { callId: string; route: Route } | null = null;
  routes: for (const r of await routesFor(ctx.db, f, task.needs.skill, task.needs.data)) {
    for (;;) {
      // Stopped while tools ran: nothing more is sent.
      if (loop && previous && ctx.signal?.aborted) throw new Cancelled(shown, previous.callId, previous.route);
      const call = prepare(task, input, r, language, ctx, loop);
      if (!call) continue routes;
      // A reservation made ahead for this route covers the call when the request fits its bound.
      const ahead = ctx.ahead ? await ctx.ahead : null;
      ctx.ahead = undefined;
      const fits = ahead && ahead.route.id === r.id && call.tokens <= ahead.inputTokens;
      if (ahead && !fits) await settle(ctx.db, ahead.callId, { state: 'released', error: 'unused', latencyMs: 0 });
      if (!fits) spend(ctx, call.reserved);
      const callId = fits
        ? ahead.callId
        : await reserve(ctx.db, f, {
            workspaceId: ctx.workspaceId,
            operationId: ctx.operationId,
            task: task.name,
            step,
            route: r,
            serviceTier: call.tier,
            language,
            reservedMicros: call.reserved,
          });
      previous = { callId, route: r };
      onCall?.(callId, r);
      const started = Date.now();
      // `fresh` until this call shows text. A reply after text an earlier step showed starts a new paragraph.
      // A step after shown text is held whole, so what it only says again can be left out when it ends.
      const after = !!loop && !!shown;
      let text = '',
        held = !!loop && (!call.last || after),
        fresh = true,
        saved = 0;
      const show = (piece: string) => {
        const out = fresh && shown && !/\s$/.test(shown) && !/^\s/.test(piece) ? `\n\n${piece}` : piece;
        fresh = false;
        shown += out;
        return out;
      };
      let result: ModelResult;
      try {
        const limit = deadline(ctx, call.tier);
        const stream = f.adapters[r.vendor]!.stream(r, call.request, limit);
        for (;;) {
          let next: IteratorResult<string, ModelResult>;
          try {
            next = await within(stream.next(), limit);
          } catch (error) {
            void stream.return(undefined as never).catch(() => undefined);
            throw error;
          }
          if (next.done) {
            result = next.value;
            break;
          }
          text += next.value;
          if (held && (after || (text.length < PREAMBLE_CHARS && !loop!.kit.shows?.(text)))) continue;
          yield show(held ? text : next.value);
          held = false;
          // Checkpoint about every 400 characters, so a lost connection keeps most of the reply.
          if (shown.length - saved > 400) {
            saved = shown.length;
            await checkpoint(ctx.db, callId, shown);
          }
        }
      } catch (error) {
        if (ctx.signal?.aborted) {
          // Stopped by the student. Usage is unknown, so the reservation stands as the charge.
          if (shown) await checkpoint(ctx.db, callId, shown);
          await settle(ctx.db, callId, { state: 'ambiguous', error: 'cancelled', latencyMs: Date.now() - started });
          trace({
            task: task.name,
            model: r.model,
            vendor: r.vendor,
            source: f.source.id,
            language,
            step,
            outcome: 'cancelled',
            chars: shown.length,
          });
          throw new Cancelled(shown, callId, r);
        }
        const e = error instanceof ProviderError ? error : new ProviderError(String(error), false);
        const certain = e.certain && fresh;
        if (shown) await checkpoint(ctx.db, callId, shown);
        await settle(ctx.db, callId, {
          state: certain ? 'released' : 'ambiguous',
          error: e.message.slice(0, 300),
          latencyMs: Date.now() - started,
        });
        trace({
          task: task.name,
          model: r.model,
          vendor: r.vendor,
          source: f.source.id,
          language,
          step,
          outcome: certain ? 'refused' : 'uncertain',
          error: e.message.slice(0, 120),
        });
        if (!certain)
          throw new AiFailed(
            502,
            'ai_uncertain',
            'The reply stopped partway. What arrived is kept, and it was not sent again.',
          );
        markDown(r);
        step++;
        continue routes;
      }
      if (loop) loop.used += tokensOf(result.usage);
      if (loop && !call.last && result.calls?.length) {
        // A step that called tools. Text it held back announced the call and is never shown.
        const checked = checkStep(loop, result);
        const validation = checked.every(c => !('error' in c)) ? 'passed' : 'failed';
        await settle(ctx.db, callId, {
          state: 'settled',
          chargedMicros: result.costMicros ?? cost(r, result.usage, call.tier),
          usage: result.usage,
          latencyMs: result.latencyMs,
          ttftMs: result.ttftMs,
          validation,
          ...(result.stop === 'end' ? {} : { error: `stop_${result.stop}` }),
        });
        trace({
          task: task.name,
          model: r.model,
          vendor: r.vendor,
          source: f.source.id,
          language,
          step,
          usage: result.usage,
          latencyMs: result.latencyMs,
          ttftMs: result.ttftMs,
          validation,
          tools: result.calls.map(c => c.name),
        });
        await act(env, ctx, loop, input, result.text, checked, step);
        // The student already reads this step's text, so the next step is told not to write it again.
        const last = loop.turns.at(-1);
        if (!held && text && last?.role === 'tool') last.content = `${last.content}\n\n${SHOWN}`;
        loop.steps++;
        step++;
        continue;
      }
      // The reply. Text still held is shown now, without what an earlier step already showed.
      const rest = held && text ? (after ? unrepeated(shown, text) : text) : '';
      if (rest) yield show(rest);
      const reply = { ...result, text: shown };
      const value = result.stop === 'end' || result.stop === 'max_tokens' ? task.check(reply, input) : null;
      await settle(ctx.db, callId, {
        state: 'settled',
        chargedMicros: result.costMicros ?? cost(r, result.usage, call.tier),
        usage: result.usage,
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        validation: value === null ? 'failed' : 'passed',
        ...(result.stop === 'end' ? {} : { error: `stop_${result.stop}` }),
      });
      trace({
        task: task.name,
        model: r.model,
        vendor: r.vendor,
        source: f.source.id,
        language,
        step,
        usage: result.usage,
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        validation: value === null ? 'failed' : 'passed',
      });
      if (value === null) throw new AiFailed(502, 'ai_invalid', 'The reply did not pass its checks.');
      return { value, route: r, callId, result: reply, ...(loop ? { tools: loop.records } : {}) };
    }
  }
  await releaseAhead(ctx);
  throw unavailable(f, task.needs);
}

/**
 * Embed texts with the embedding route, metered like any call. Batches stay within vendor
 * limits. A student's question is student content, so it needs a route that keeps no prompts,
 * and without one the caller searches by text alone.
 */
export async function embed(
  env: BackendBindings,
  ctx: CallContext,
  texts: string[],
  purpose: 'document' | 'query',
  language: Language,
  data: DataClass,
) {
  const f = await funding(env, ctx);
  const [r] = await routesFor(ctx.db, f, 'embed', data);
  if (!r) return null;
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const estimate = batch.reduce((n, t) => n + estimateTokens(t, language), 0);
    const callId = await reserve(ctx.db, f, {
      workspaceId: ctx.workspaceId,
      operationId: ctx.operationId,
      jobId: ctx.jobId,
      task: `embed.${purpose}`,
      step: 0,
      route: r,
      serviceTier: 'standard',
      language,
      reservedMicros: reservation(r, estimate, 0, 'standard'),
    });
    const started = Date.now();
    try {
      const result = await f.adapters[r.vendor]!.embed(r, batch, purpose, deadline(ctx, 'standard'));
      const usage = {
        input: result.tokens,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        audioSeconds: 0,
        images: 0,
      };
      await settle(ctx.db, callId, {
        state: 'settled',
        chargedMicros: result.costMicros ?? cost(r, usage, 'standard'),
        usage,
        latencyMs: result.latencyMs,
        ttftMs: null,
        validation: result.vectors.length === batch.length ? 'passed' : 'failed',
      });
      if (result.vectors.length !== batch.length) return null;
      out.push(...result.vectors);
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(String(error), false);
      await settle(ctx.db, callId, {
        state: e.certain ? 'released' : 'ambiguous',
        error: e.message.slice(0, 300),
        latencyMs: Date.now() - started,
      });
      return null;
    }
  }
  return { vectors: out, model: r.model };
}

import type { z } from 'zod';
import type { BackendBindings } from '../config';
import { ApiError } from '../errors';
import type { ToolCall, ToolSpec } from './adapters/types';
import type { CallContext } from './engine';
import { schemaOf } from './style';

/**
 * Tools a task lets the model call over several steps. Code stays in charge: a call to a tool the
 * task does not allow is refused, each input is checked with zod before the tool runs, and the
 * model only ever sees what the tool returns. A refusal or a failed check goes back to the model
 * as the tool's result, so it can correct itself, and never ends the loop.
 */

export interface ToolUse<I> {
  env: BackendBindings;
  ctx: CallContext;
  /** The task's input, so a tool reaches the session, course or run it serves. */
  input: I;
  /** The step of the ai-call log whose reply asked for this call. */
  step: number;
}

export interface Tool<I> {
  name: string;
  /** What the tool does and when to use it, for the model. */
  description: string;
  input: z.ZodType;
  /**
   * What the model is told: text, or a value sent as JSON. Material from a document goes in the
   * tagged data blocks the prompts already use. Throw `ToolError` to refuse with a reason.
   */
  run(args: unknown, use: ToolUse<I>): Promise<unknown>;
}

/** A tool with its input typed from its schema. */
export const tool = <S extends z.ZodType, I = unknown>(t: {
  name: string;
  description: string;
  input: S;
  run: (args: z.output<S>, use: ToolUse<I>) => Promise<unknown>;
}): Tool<I> => t as Tool<I>;

/** The tools a task allows and how far its loop may go. */
export interface Toolkit<I> {
  /** The allowlist. Only these are offered, and a call to any other name is refused. */
  allow: Tool<I>[];
  /** Model calls in the loop at most, the reply included. The last one may not call tools. */
  maxSteps: number;
  /** Tokens across the loop's calls, input and output. A step that would pass it is the reply. */
  maxTokens: number;
  /**
   * Whether text a step holds back, in case it only announces a tool call, can be shown before the
   * usual length is reached, such as once its first sentence is plainly part of the reply.
   */
  shows?: (held: string) => boolean;
  /**
   * Calls code makes for the model before its first step, when the input plainly needs a tool, such
   * as a hint on a question the student has open. They run as the model's own calls would, and the
   * model replies from their results without spending a step to ask for them.
   */
  first?: (input: I) => { name: string; args?: Record<string, unknown> }[];
}

/** A refusal the model can act on, such as an id that does not exist. */
export class ToolError extends Error {}

/** One call as it went, in the order the model made them. */
export interface ToolRecord {
  step: number;
  name: string;
  /** The checked input, or what the model sent when it did not pass. */
  input: unknown;
  ok: boolean;
  /** What the model was told. */
  output: string;
}

export const specsOf = <I>(tools: Tool<I>[]): ToolSpec[] =>
  tools.map(t => ({ name: t.name, description: t.description, parameters: schemaOf(t.input) }));

export type Checked<I> =
  { call: ToolCall; tool: Tool<I>; args: unknown } | { call: ToolCall; error: string; raw: unknown };

/** Whether a call names an allowed tool with an input that passes its schema. Nothing runs yet. */
export function checkCall<I>(allow: Tool<I>[], call: ToolCall): Checked<I> {
  const tool = allow.find(t => t.name === call.name);
  if (!tool)
    return {
      call,
      raw: call.arguments,
      error: `No tool named "${call.name}" is available. Use only the tools listed.`,
    };
  let raw: unknown;
  try {
    raw = call.arguments.trim() ? JSON.parse(call.arguments) : {};
  } catch {
    return {
      call,
      raw: call.arguments,
      error: 'The input was not valid JSON. Call the tool again with a JSON object.',
    };
  }
  const parsed = tool.input.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.length ? i.path.join('.') : 'input'}: ${i.message}`);
    return {
      call,
      raw,
      error: `The input did not pass the tool's checks (${issues.join(', ')}). Fix it and call again.`,
    };
  }
  return { call, tool, args: parsed.data };
}

/**
 * Run a checked call. A `ToolError` or a service's own refusal goes back to the model. Anything
 * else is a fault in code or a service, and stops the loop.
 */
export async function runCall<I>(c: Checked<I>, use: ToolUse<I>): Promise<ToolRecord> {
  const record = (input: unknown, ok: boolean, output: string): ToolRecord => ({
    step: use.step,
    name: c.call.name,
    input,
    ok,
    output,
  });
  if ('error' in c) return record(c.raw, false, JSON.stringify({ error: c.error }));
  try {
    const out = await c.tool.run(c.args, use);
    return record(c.args, true, typeof out === 'string' ? out : JSON.stringify(out ?? null));
  } catch (error) {
    if (error instanceof ToolError || error instanceof ApiError)
      return record(c.args, false, JSON.stringify({ error: error.message }));
    throw error;
  }
}

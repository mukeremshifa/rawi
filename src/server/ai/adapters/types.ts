import type { Route } from '../catalog';
import type { ServiceTier, Usage } from '../types';

/**
 * A request in the order that caches best: stable instructions, then stable course material,
 * then history, then the new message. Adapters map it to each vendor without reordering.
 */
export interface ModelRequest {
  system: string;
  /** Course material or another stable prefix. A cache point goes after it when the route takes one. */
  context?: string;
  history?: { role: 'user' | 'assistant'; text: string }[];
  prompt: string;
  images?: { mime: string; data: Uint8Array }[];
  /** JSON Schema for structured output. Without it the reply is text. */
  schema?: Record<string, unknown>;
  /** Tools the model may call. A request with tools gives no schema: a tool loop ends in text. */
  tools?: ToolSpec[];
  /** `none` keeps the tools in view but asks for the reply, on a loop's last step. */
  toolChoice?: 'auto' | 'none';
  /** The loop so far, after the prompt: each step that called tools, then what each tool returned. */
  turns?: Turn[];
  maxOutput: number;
  temperature?: number;
  /** `long` asks for the one-hour lifetime where a route offers it. */
  cache: 'none' | 'short' | 'long';
  serviceTier: ServiceTier;
}

/** A tool as the model sees it: a name, what it does, and a JSON Schema for its input. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
/** A call the model asked for. `arguments` is the JSON text it wrote. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export type Turn =
  { role: 'assistant'; text: string; calls: ToolCall[] } | { role: 'tool'; id: string; content: string };

export interface ModelResult {
  text: string;
  /** Parsed structured output, when a schema was given and the reply parsed. */
  json?: unknown;
  /** The calls the model asked for, on a request with tools. Their input is not checked yet. */
  calls?: ToolCall[];
  usage: Usage;
  /** What the gateway charged, in micro-dollars, when it says. The engine prefers it to its own estimate. */
  costMicros?: number;
  stop: 'end' | 'max_tokens' | 'refusal' | 'other';
  latencyMs: number;
  ttftMs: number | null;
}

/**
 * `certain` means the vendor refused before generating, so nothing was charged and another route
 * may be tried. Anything else may have generated tokens, so it stays charged and is not retried.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly certain: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface Adapter {
  generate(route: Route, request: ModelRequest, signal?: AbortSignal): Promise<ModelResult>;
  /** Yields text as it arrives and returns the final result. */
  stream(route: Route, request: ModelRequest, signal?: AbortSignal): AsyncGenerator<string, ModelResult>;
  embed(
    route: Route,
    texts: string[],
    purpose: 'document' | 'query',
    signal?: AbortSignal,
  ): Promise<{ vectors: number[][]; tokens: number; costMicros?: number; latencyMs: number }>;
}

/** Statuses that mean the request was refused before any generation. */
export const refused = (status: number) =>
  status === 400 ||
  status === 401 ||
  status === 403 ||
  status === 404 ||
  status === 413 ||
  status === 422 ||
  status === 429;

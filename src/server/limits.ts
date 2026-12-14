import { ApiError } from './errors';

/**
 * Request limits, counted per Cloudflare location. They stop scripted abuse and runaway clients, and
 * are set well above what one person studying does. A limiter whose binding is absent is skipped, so
 * development without the bindings behaves as before.
 */
export async function limit(limiter: RateLimit | undefined, key: string) {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new ApiError(429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
}

/** Requests that start paid work: AI calls, document conversion and embedding. */
const costly = [
  /^\/api\/v1\/agent\/run$/,
  /^\/api\/v1\/courses\/[^/]+\/(outline\/read|materials|uploads|practice|sets|glossary|exams|tutor)$/,
  /^\/api\/v1\/materials\/[^/]+\/versions\/[^/]+\/convert$/,
  /^\/api\/v1\/uploads\/[^/]+\/finalize$/,
  /^\/api\/v1\/(exams|sets)\/[^/]+\/runs$/,
  /^\/api\/v1\/runs\/[^/]+\/submit$/,
  /^\/api\/v1\/tutor\/[^/]+\/(ask|reply)$/,
  /^\/api\/v1\/courses\/[^/]+\/essays\/[^/]+\/suggestion$/,
  /^\/api\/v1\/essay-drafts\/[^/]+\/feedback$/,
];

/**
 * Tutor feedback asked for on one draft, counting asks again on the same paragraph. A draft is one
 * rehearsal, and this is several times what a student reworking it paragraph by paragraph asks for.
 */
export const FEEDBACK_PER_DRAFT = 20;
export const isCostly = (method: string, path: string) => method === 'POST' && costly.some(p => p.test(path));

/** The caller's address as Cloudflare saw it. Local development has none, so it shares one key. */
export const clientAddress = (headers: Headers) => headers.get('cf-connecting-ip') ?? 'local';

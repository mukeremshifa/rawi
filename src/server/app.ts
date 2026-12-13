import { Hono, type Context } from 'hono';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { configurationProblems } from './config';
import { createAuth } from './auth';
import { databaseUrl, socketDb } from './db/client';
import { ApiError, notFound } from './errors';
import { clientAddress, isCostly, limit } from './limits';
import { emailSignIn } from './services/email';
import * as service from './services/workspace';
import { workspaces } from './db/schema';
import type { BackendContext } from './http';
import { accountRoutes } from './routes/account';
import { coursesRoutes } from './routes/courses';
import { materialsRoutes } from './routes/materials';
import { practiceRoutes } from './routes/practice';
import { examsRoutes } from './routes/exams';
import { plannerRoutes } from './routes/planner';
import { tutorRoutes } from './routes/tutor';
import { supportRoutes } from './routes/support';
import { aiRoutes } from './routes/ai';
import { agentRoutes } from './routes/agent';
import { languageRoutes } from './routes/language';
import { essaysRoutes } from './routes/essays';
import { refuseArchived } from './archived';

export const api = new Hono<BackendContext>();
api.use('*', async (c, next) => {
  c.set('requestId', crypto.randomUUID());
  c.header('x-request-id', c.get('requestId'));
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  const start = Date.now();
  await next();
  console.log(
    JSON.stringify({
      requestId: c.get('requestId'),
      method: c.req.method,
      status: c.res.status,
      durationMs: Date.now() - start,
    }),
  );
});
api.use(
  '*',
  bodyLimit({
    maxSize: 21 * 1024 * 1024,
    onError: () => {
      throw new ApiError(400, 'invalid_input', 'The request is too large.');
    },
  }),
);
api.get('/status', c => {
  const missing = configurationProblems(c.env);
  return c.json({ configured: missing.length === 0, missing, emailSignIn: emailSignIn(c.env) });
});

const configured = new Hono<BackendContext>();
let routePatterns: RegExp[] | undefined;
/** Whether a path matches a mounted route, read from the router so a new route needs no list. */
function knownPath(path: string) {
  routePatterns ??= configured.routes
    .filter(route => route.method !== 'ALL')
    .map(route => new RegExp(`^/api${route.path.replace(/:[^/]+/g, '[^/]+').replace(/\*/g, '.*')}$`));
  return routePatterns.some(pattern => pattern.test(path));
}
configured.use('*', async (c, next) => {
  // Unknown paths return 404 even when configuration is absent.
  if (!knownPath(c.req.path)) throw notFound();
  const missing = configurationProblems(c.env);
  if (missing.length)
    throw new ApiError(503, 'not_configured', 'Your workspace is temporarily unavailable. Please try again.');
  const connection = socketDb(databaseUrl(c.env));
  try {
    c.set('socket', connection.db);
    c.set('auth', createAuth(c.env, connection.db));
    c.set('db', connection.db);
    await next();
  } finally {
    await connection.close();
  }
});
configured.on(['GET', 'POST'], '/auth/*', async c => {
  if (c.req.method === 'POST') {
    await limit(c.env.AUTH_LIMIT, clientAddress(c.req.raw.headers));
    if (c.req.path.endsWith('/email-otp/send-verification-otp')) {
      if (!emailSignIn(c.env))
        throw new ApiError(503, 'email_unavailable', 'Email sign-in is not available. Continue with Google instead.');
      // A second limit per address, so nobody can flood one inbox from many places.
      const body = (await c.req.raw
        .clone()
        .json()
        .catch(() => null)) as { email?: unknown } | null;
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (email) await limit(c.env.CODE_LIMIT, email);
    }
  }
  const response = await c.get('auth').handler(c.req.raw);
  // Preserve the auth client contract, cookies and redirects. Sanitize internal failures.
  if (response.status >= 500)
    throw new ApiError(503, 'auth_unavailable', 'Sign-in is temporarily unavailable. Try again.');
  if (response.status === 404) throw notFound();
  return response;
});

/**
 * A person's workspace never changes, so its id is kept in a signed cookie bound to the user and the
 * database is asked only when the cookie is missing or belongs to someone else.
 */
const WORKSPACE_COOKIE = 'rawi.workspace';
async function workspaceOf(c: Context<BackendContext>, userId: string) {
  const secret = c.env.BETTER_AUTH_SECRET!;
  const saved = await getSignedCookie(c, secret, WORKSPACE_COOKIE);
  const [owner, id] = typeof saved === 'string' ? saved.split(':') : [];
  if (owner === userId && id) return id;
  const [workspace] = await c
    .get('db')
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.ownerUserId, userId));
  const own = workspace ?? (await service.bootstrap(c.get('socket'), userId)).workspace;
  await setSignedCookie(c, WORKSPACE_COOKIE, `${userId}:${own.id}`, secret, {
    path: '/api',
    httpOnly: true,
    sameSite: 'Lax',
    secure: c.env.BETTER_AUTH_URL!.startsWith('https:'),
    maxAge: 60 * 60 * 24 * 30,
  });
  return own.id;
}

const app = new Hono<BackendContext>();
app.use('*', async (c, next) => {
  if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== c.env.BETTER_AUTH_URL) {
    throw new ApiError(400, 'invalid_origin', 'Use the configured Rawi application to save changes.');
  }
  // Reading the session over HTTP avoids opening a socket for requests that never use one.
  const { response: session, headers } = await createAuth(c.env, c.get('db'), false).api.getSession({
    headers: c.req.raw.headers,
    returnHeaders: true,
  });
  for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true });
  if (!session) throw new ApiError(401, 'unauthenticated', 'Sign in to open your workspace.');
  c.set('user', session.user);
  await limit(c.env.API_LIMIT, session.user.id);
  if (isCostly(c.req.method, c.req.path)) await limit(c.env.AI_LIMIT, session.user.id);
  // This mismatch guard never substitutes for session authentication.
  const expectedUser = c.req.header('x-rawi-user');
  if (expectedUser && expectedUser !== session.user.id)
    throw new ApiError(401, 'account_changed', 'Your account changed. Reload your workspace.');
  if (c.req.path !== '/api/v1/me') c.set('workspaceId', await workspaceOf(c, session.user.id));
  await next();
});
app.use('*', refuseArchived);
app.route('/', accountRoutes);
app.route('/', coursesRoutes);
app.route('/', materialsRoutes);
app.route('/', practiceRoutes);
app.route('/', examsRoutes);
app.route('/', plannerRoutes);
app.route('/', tutorRoutes);
app.route('/', supportRoutes);
app.route('/', aiRoutes);
app.route('/', agentRoutes);
app.route('/', languageRoutes);
app.route('/', essaysRoutes);
configured.route('/v1', app);
api.route('/', configured);
api.notFound(() => {
  throw notFound();
});
api.onError((error, c) => {
  const safe =
    error instanceof ApiError
      ? error
      : error instanceof z.ZodError
        ? new ApiError(
            400,
            'invalid_input',
            'Some fields are invalid. Check required text, IDs, links, timezone and revision.',
          )
        : new ApiError(
            503,
            'unavailable',
            'The workspace is temporarily unavailable. Keep this page open and retry to save your changes.',
          );
  return c.json({ error: { code: safe.code, message: safe.message, requestId: c.get('requestId') } }, safe.status);
});

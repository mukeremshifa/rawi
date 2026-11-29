import type { BackendBindings } from '../config';
import { ApiError } from '../errors';

/** Whether this deployment can send sign-in codes. Development prints them to the worker log instead. */
export const emailSignIn = (env: BackendBindings) => !!(env.EMAIL && env.EMAIL_FROM) || isLocal(env);

const isLocal = (env: BackendBindings) => !!env.BETTER_AUTH_URL?.startsWith('http://localhost');

/**
 * Sends the six-digit sign-in code. The code is the only secret in the message, so it is never logged
 * outside local development, and a failed send is reported without provider details.
 */
export async function sendSignInCode(env: BackendBindings, to: string, code: string) {
  if (env.EMAIL && env.EMAIL_FROM) {
    const text = [
      `Your Rawi sign-in code is ${code}.`,
      '',
      'Enter it on the sign-in page within 10 minutes. If you did not ask for it, you can ignore this email.',
    ].join('\n');
    const html = `<p>Your Rawi sign-in code is</p><p style="font-size:28px;font-weight:600;letter-spacing:4px">${code}</p><p>Enter it on the sign-in page within 10 minutes. If you did not ask for it, you can ignore this email.</p>`;
    try {
      await env.EMAIL.send({
        to,
        from: { email: env.EMAIL_FROM, name: 'Rawi' },
        subject: `${code} is your Rawi sign-in code`,
        text,
        html,
      });
    } catch {
      throw new ApiError(503, 'email_unavailable', 'The sign-in email could not be sent. Try again in a minute.');
    }
    return;
  }
  if (isLocal(env)) {
    console.log(JSON.stringify({ operation: 'dev-sign-in-code', to, code }));
    return;
  }
  throw new ApiError(503, 'email_unavailable', 'Email sign-in is not available. Continue with Google instead.');
}

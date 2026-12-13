/** Keep route state without allowing external URLs or authentication loops. Home when there is none. */
export function safeReturnTo(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const decoded = decodeURIComponent(value);
    if (/[\\\u0000-\u001f\u007f]/.test(decoded) || decoded.startsWith('//')) return '/';
    const url = new URL(value, window.location.origin);
    const path = decodeURIComponent(url.pathname).toLowerCase();
    if (
      url.origin !== window.location.origin ||
      /^\/(?:sign-in|auth|api|welcome)(?:\/|$)/.test(path) ||
      /^\/online\/(?:sign-in|auth|api|welcome)(?:\/|$)/.test(path)
    )
      return '/';
    return url.pathname + url.search + url.hash;
  } catch {
    return '/';
  }
}

/** A readable title from a filename: no extension, spaces for underscores and hyphens, the learner's casing kept. */
export function titleFromName(name: string) {
  const title = name
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    .trim();
  return title || name.slice(0, 200);
}

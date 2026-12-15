/**
 * A readable title from a filename: no extension, spaces for underscores, and the learner's casing
 * kept. A name written with spaces keeps its hyphens, as in "weeks 1-2". One without spaces uses
 * hyphens between words, as in "week-3-notes", so those become spaces, except between two numbers.
 */
export function titleFromName(name: string) {
  const base = name.replace(/\.[^.]+$/, '');
  const words = /\s/.test(base)
    ? base
    : base.replace(/-+/g, (dash: string, at: number) =>
        /\d/.test(base[at - 1] ?? '') && /\d/.test(base[at + dash.length] ?? '') ? '-' : ' ',
      );
  const title = words.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).trim();
  return title || name.slice(0, 200);
}

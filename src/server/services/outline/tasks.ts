import { z } from 'zod';
import { OUTLINE_MAX, OUTLINE_MIN, type OutlineJobKind } from '../../../shared/contracts/outline';
import type { Task } from '../../ai/engine';
import { attribute, DATA_RULE, escapeTags as escape, house, parsed, schemaOf } from '../../ai/style';
import {
  linksEnough,
  withNamedTopics,
  type AssignInput,
  type Assignment,
  type SyllabusInput,
  type SyllabusReading,
} from './provider';

export const OUTLINE_PROMPT_VERSION = 'outline-v6';
const HOUSE = (input: { language: string }) =>
  `${house(input.language)} Copy titles exactly as the document writes them.`;
const DATA = DATA_RULE;

const readingSchema = z.object({
  topics: z.array(
    z.object({
      existing: z
        .string()
        .nullable()
        .default(null)
        .describe('Key of the current topic about the same subject, or null for a new topic'),
      title: z.string(),
      module: z.string().describe('Week or unit label such as "Week 3", or an empty string'),
      summary: z
        .string()
        .describe('What the cited text says about this topic beyond its title, in one or two sentences, or ""'),
      blocks: z.array(z.string()).describe('Keys of the blocks this topic comes from'),
    }),
  ),
  assessments: z.array(
    z.object({
      title: z.string(),
      type: z.enum(['quiz', 'midterm', 'final', 'essay', 'presentation', 'other']),
      date: z.string().nullable().default(null).describe('YYYY-MM-DD when the syllabus states a date, otherwise null'),
      weight: z.number().nullable().default(null).describe('Percentage of the final grade when stated, otherwise null'),
      topics: z
        .array(z.number().int())
        .describe('Zero-based positions in your topics list that this assessment covers'),
      rubric: z
        .array(z.string())
        .default([])
        .describe('The marking criteria for this assessment, one per line, only when the syllabus states them'),
      blocks: z.array(z.string()),
    }),
  ),
});
const assignSchema = z.object({
  links: z.array(
    z.object({
      section: z.string(),
      topics: z.array(
        z.object({
          topic: z.string().describe('A current topic key, or the exact title of a new topic you propose'),
          depth: z.enum(['covers', 'mentions']),
        }),
      ),
    }),
  ),
  newTopics: z.array(
    z.object({
      title: z.string(),
      module: z.string().describe('Week or unit label when the material has one, otherwise an empty string'),
      summary: z.string(),
    }),
  ),
});

export function syllabusPrompt(input: SyllabusInput) {
  const system = [
    `You read a university syllabus for the course "${input.courseName}" and return its outline and its assessments.`,
    `The outline is the subjects the course teaches, in teaching order, at most ${OUTLINE_MAX} topics. When the syllabus lists weeks, lectures or units, the topics are the subjects they list, each with its week or unit label, and nothing else. Otherwise use ${OUTLINE_MIN} to ${OUTLINE_MAX} topics. Fold finer items into a topic's summary rather than making them topics.`,
    'The assessment, grading, readings, policies and other arrangements of the course are never topics.',
    'Each topic and each assessment cites the keys of the blocks it comes from. Use only keys that appear in the document. Leave out anything you cannot tie to a block.',
    "A summary is one or two sentences written only from what the cited text says about that topic, such as the readings, questions or subtopics listed under it. Lines about the whole course, such as the reading list, the assessment or where materials are posted, go in no topic's summary. When the syllabus gives a topic only its title, leave its summary empty rather than restating the title.",
    'When a current outline is supplied, reuse a current topic\'s key in "existing" whenever your topic is about the same subject, even if you word the title differently.',
    'Assessments: title, type, the date only when stated, the weight only when stated, and the topics each covers when the syllabus says.',
    'List each assessment on its own. "Two essays (30% each)" is Essay 1 at 30% and Essay 2 at 30%.',
    "Give an assessment its marking criteria only when the syllabus states them for it, one criterion per line in the syllabus's words. Otherwise leave them empty.",
    DATA,
    HOUSE(input),
  ].join('\n');
  const current = input.current.length
    ? `Current outline:\n${input.current.map(t => `- ${t.key}: ${t.title}${t.module ? ` (${t.module})` : ''}`).join('\n')}`
    : 'There is no current outline.';
  const prompt = `${current}\n\n<document>\n${input.blocks.map(b => `<block key="${b.key}">\n${escape(b.text)}\n</block>`).join('\n')}\n</document>`;
  return { system, prompt };
}
export function assignPrompt(input: AssignInput) {
  const system = [
    `You organise the sections of the course "${input.courseName}" by topic.`,
    'A topic is a subject a student would study and be assessed on. For each section, list the topics it teaches. Use "covers" when the section teaches the topic and "mentions" when it only touches on it. A section may belong to several topics, or to none, such as a reading list or a title page.',
    input.room
      ? `When substantial sections teach a subject no current topic names, propose up to ${input.room} new topics, each with a short title that sections link to by that exact title, a one-sentence summary written from the sections, and its week or unit label when there is one. Prefer a few broad topics to many narrow ones.`
      : 'Propose no new topics.',
    'Use only the section and topic keys supplied.',
    DATA,
    HOUSE(input),
  ].join('\n');
  const topics = input.topics.length
    ? input.topics.map(t => `- ${t.key}: ${t.title}${t.summary ? `. ${t.summary}` : ''}`).join('\n')
    : '(none yet)';
  const sections = input.sections
    .map(
      s =>
        `<section key="${s.key}" material="${attribute(s.material)}" heading="${attribute(s.path)}" words="${s.words}">\n${escape(s.summary)}${s.terms.length ? `\nTerms: ${escape(s.terms.join(', '))}` : ''}\n</section>`,
    )
    .join('\n');
  const prompt = `Topics:\n${topics}\n\n<document>\n${sections}\n</document>`;
  return { system, prompt };
}

/**
 * Outline tasks. Both read structure in the background. Reading the syllabus is rare and decides
 * the outline, so it may try one more route when a reading fails its check. An assignment that
 * leaves the substantial sections or materials unlinked fails its check too, so the next route
 * reads the batch instead.
 */
export const outlineTasks: {
  [K in OutlineJobKind]: Task<
    K extends 'read_syllabus' ? SyllabusInput : AssignInput,
    K extends 'read_syllabus' ? SyllabusReading : Assignment
  >;
} = {
  read_syllabus: {
    name: 'outline.read_syllabus',
    promptVersion: OUTLINE_PROMPT_VERSION,
    temperature: 0,
    needs: { skill: 'extract', data: 'institution', lane: 'background', maxOutput: 8000, cache: 'none', attempts: 3 },
    language: i => i.language,
    build: i => ({ ...syllabusPrompt(i), schema: schemaOf(readingSchema) }),
    check: r => parsed(readingSchema, r.json),
  },
  assign_topics: {
    name: 'outline.assign_topics',
    promptVersion: OUTLINE_PROMPT_VERSION,
    temperature: 0,
    needs: { skill: 'extract', data: 'institution', lane: 'background', maxOutput: 6000, cache: 'none', attempts: 3 },
    language: i => i.language,
    build: i => ({ ...assignPrompt(i), schema: schemaOf(assignSchema) }),
    check: (r, i) => {
      const v = parsed(assignSchema, r.json);
      const named = v && withNamedTopics(i, v);
      return named && linksEnough(i, named) ? named : null;
    },
  },
};

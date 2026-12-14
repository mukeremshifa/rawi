import { z } from 'zod';
import { uuid } from './workspace';

/**
 * Essay preparation for an essay assessment: the question the student is answering, an outline
 * built from the course materials, timed writing rehearsals with the outline beside them, a rubric
 * self-check on each draft, and tutor feedback on one paragraph of a finished draft. What the
 * student wrote goes to a model only on routes that keep no copy.
 */

/** A passage of the course materials an outline cites, as it read when it was cited. */
export interface EssayPassage {
  /** The knowledge chunk, which is how Rawi checks the passage exists. */
  id: string;
  materialId: string;
  versionId: string;
  blockIds: string[];
  materialTitle: string;
  heading: string;
  excerpt: string;
}
export interface EssayOutlineSection {
  id: string;
  heading: string;
  /** What the section argues, in the student's words. */
  point: string;
  passages: EssayPassage[];
}
export interface EssayOutline {
  claim: string;
  sections: EssayOutlineSection[];
  /** Whether Rawi suggested the first version. The student's edits keep it true. */
  suggested: boolean;
}

/** One rubric line. A syllabus that states marking criteria gives them, otherwise Rawi's default. */
export interface RubricCriterion {
  id: string;
  title: string;
  description: string;
}
/** 1 not yet, 2 partly, 3 yes. */
export type RubricScore = 1 | 2 | 3;
export interface EssayCheck {
  ratings: { criterionId: string; score: RubricScore }[];
  /** The rubric as rated, so a later rubric change does not reword an old check. */
  rubric: RubricCriterion[];
  note?: string;
  at: string;
}
/** A passage the feedback cites, by the exact version it was read in, as a tutor reply cites. */
export interface FeedbackSource {
  materialId: string;
  versionId: string;
  blockIds: string[];
  materialTitle: string;
  heading: string;
  excerpt: string;
}
/** One remark tied to a rubric criterion. Its text marks citations as `[[n]]`, n counting from 1. */
export interface FeedbackPoint {
  criterionId: string;
  criterion: string;
  text: string;
}
/**
 * The tutor's feedback on one paragraph of a finished draft: what works, the one or two changes that
 * would help most, and passages that would support the claim. It never rewrites the paragraph.
 */
export interface EssayFeedback {
  /** The request's operation id, so a repeated request returns the saved feedback. */
  id: string;
  /** The paragraph's place in `paragraphsOf(draft.text)`, counting from 0. A finished draft's text never changes. */
  paragraph: number;
  strengths: FeedbackPoint[];
  changes: FeedbackPoint[];
  /** Passages that would back the paragraph up, each pointing at one of `sources`. */
  support: { source: number; use: string }[];
  sources: FeedbackSource[];
  /** Citations the check removed: to passages the tutor was not given, or that do not say what it claimed. */
  dropped: number;
  model: string;
  at: string;
}
export interface EssayDraft {
  id: string;
  assessmentId: string;
  minutes: number;
  text: string;
  words: number;
  startedAt: string;
  finishedAt: string | null;
  check: EssayCheck | null;
  /** Every feedback asked for, oldest first. The page shows the latest on each paragraph. */
  feedback: EssayFeedback[];
  revision: number;
}

export type EssayStep = 'outline' | 'write' | 'check';
export const ESSAY_STEPS: EssayStep[] = ['outline', 'write', 'check'];

/** The default rubric, for essays whose syllabus states no criteria. */
export const DEFAULT_RUBRIC: RubricCriterion[] = [
  {
    id: 'claim',
    title: 'A clear claim',
    description: 'The essay answers the question with one claim, stated early and held to the end.',
  },
  {
    id: 'structure',
    title: 'A structure that builds',
    description: 'Each section makes one point that supports the claim, in an order that builds.',
  },
  {
    id: 'evidence',
    title: 'Evidence from the readings',
    description: 'Each point rests on passages from the course readings, cited where they are used.',
  },
  {
    id: 'objection',
    title: 'An objection answered',
    description: 'The strongest objection to the claim is stated fairly and answered.',
  },
  {
    id: 'clarity',
    title: 'Clear writing',
    description: 'Paragraphs have one job each, and the introduction and conclusion frame the argument.',
  },
];
export const SCORE_LABEL: Record<RubricScore, string> = { 1: 'Not yet', 2: 'Partly', 3: 'Yes' };

const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
/** A rubric from the syllabus's criteria, one line each. */
export function rubricFrom(criteria: string[] | undefined): { criteria: RubricCriterion[]; fromSyllabus: boolean } {
  const lines = (criteria ?? []).map(c => c.trim()).filter(Boolean);
  if (!lines.length) return { criteria: DEFAULT_RUBRIC, fromSyllabus: false };
  return {
    criteria: lines.slice(0, 10).map((line, i) => {
      const [title, ...rest] = line.split(/:\s+/);
      return {
        id: `s${i + 1}`,
        title: rest.length ? title!.slice(0, 80) : line.slice(0, 80),
        description: rest.length ? capital(rest.join(': ')) : '',
      };
    }),
    fromSyllabus: true,
  };
}

/** Criteria rated below "Yes", weakest first, as the self-check's list of what to work on. */
export function toWorkOn(check: EssayCheck) {
  return check.ratings
    .filter(r => r.score < 3)
    .sort((a, b) => a.score - b.score)
    .flatMap(r => check.rubric.find(c => c.id === r.criterionId) ?? []);
}

export const countWords = (text: string) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;

/** A draft's paragraphs: its non-empty lines, since a line break in the writing box starts a paragraph. */
export const paragraphsOf = (text: string) =>
  text
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);
/** Words a paragraph needs before feedback on it can say anything useful, and the most it may have. */
export const FEEDBACK_WORDS = { least: 25, most: 900 };

const plannedSessionId = uuid.optional();
const line = (max: number) => z.string().trim().max(max);
export const outlineWrite = z.strictObject({
  operationId: uuid,
  /** 0 for the first save. */
  expectedRevision: z.number().int().min(0),
  claim: line(600),
  sections: z
    .array(
      z.strictObject({
        id: uuid,
        heading: line(160),
        point: line(1200),
        passageIds: z.array(uuid).max(12),
      }),
    )
    .max(12),
  suggested: z.boolean().default(false),
  plannedSessionId,
});
/** The essay question the student is answering. An empty one clears it. */
export const QUESTION_CHARS = 1000;
export const questionWrite = z.strictObject({ question: line(QUESTION_CHARS) });
export const suggestInput = z.strictObject({ operationId: uuid });
export const draftStart = z.strictObject({
  id: uuid,
  minutes: z.number().int().min(5).max(240),
  plannedSessionId,
});
export const draftWrite = z.strictObject({
  text: z.string().max(60_000),
  finish: z.boolean().default(false),
  plannedSessionId,
});
export const checkWrite = z.strictObject({
  operationId: uuid,
  ratings: z
    .array(
      z.strictObject({
        criterionId: z.string().min(1).max(20),
        score: z.union([z.literal(1), z.literal(2), z.literal(3)]),
      }),
    )
    .min(1)
    .max(10),
  note: z.string().trim().max(2000).optional(),
  plannedSessionId,
});
export const feedbackInput = z.strictObject({
  operationId: uuid,
  paragraph: z.number().int().min(0).max(500),
});

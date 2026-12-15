import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BackendBindings } from '../../config';
import { databaseUrl, socketDb, transaction, type ReadDb, type SocketDb, type Transaction } from '../../db/client';
import {
  aiCalls,
  aiOperations,
  bankItems,
  courses,
  itemResults,
  learningRuns,
  learningSets,
  materials,
  materialVersions,
  preferences,
  prerequisites,
  runAnswers,
  scopes,
  sections,
  setItems,
  tutorMessages,
  tutorSessions,
} from '../../db/schema';
import { ApiError, notFound } from '../../errors';
import {
  budget,
  Cancelled,
  funding,
  releaseAhead,
  reserveAhead,
  run,
  runStream,
  type CallContext,
  type Task,
} from '../../ai/engine';
import { attribute, DATA_RULE, escapeTags, house, parsed, schemaOf } from '../../ai/style';
import type { Language } from '../../ai/types';
import { detectLanguage } from '../knowledge/language';
import type { TutorMessageProvenance } from '../../../shared/contracts/tutor';
import type { AnswerReview, QuestionFormat, TutorStage } from '../../../shared/domain/types';
import { answerKey, responseText } from '../../../shared/domain/answer-review';
import { toQuestionAttempt } from '../../../shared/domain/marking';
import { finishTutorText, plainDashes, support } from '../../../shared/domain/tutor-output';
import { nextStage, stageFrom } from '../../../shared/domain/tutor';
import { resolveQuery, retrieve, terms, type Passage, type Retrieval, type Verdict } from '../knowledge/retrieve';
import { courseSections, courseSectionsFrom, courseSectionsRead, type CourseSection } from '../knowledge/course';
import { liveLinksFrom, liveLinksRead } from '../outline/links';
import { learnerState, learnerStateFrom, learnerStateRead, type SectionState } from '../questions/results';
import { reads } from '../../db/reads';
import { isDue, type MasteryLevel } from '../../../shared/domain/mastery';
import { localISO } from '../../../shared/domain/planner';
import { draw, type Weighted } from '../questions/bank';
import { scopeSections } from '../scopes';
import { hintFor } from '../questions/hint';
import type { NextMove } from '../../../shared/contracts/tutor';
import { TUTOR_TOOLS } from './tutor-tools';
import type { ToolRecord } from '../../ai/tools';

export const TUTOR_PROMPT_VERSION = 'tutor-v12';
/** Turns sent verbatim. Older turns travel as a short summary. */
const RECENT_TURNS = 6;
/** Characters of scope digest, prerequisite context and learner state. Passages have their own budget. */
const DIGEST_CHARS = 2400;
const PREREQUISITES = 3;

type Action = 'message' | 'explain' | 'example' | 'hint' | 'check' | 'simpler' | 'discuss';
/** A section a move is about, by material and key. */
export type SectionRef = { materialId: string; key: string };
/** A bank question posed in the session, by its item in the session's check run. */
export type Posed = { runId: string; itemId: string; prompt: string; key: string; hint: string | null };
/** What the tutor's tools did in a turn that the reply carries: what they found, and what the student sees under it. */
export interface TurnEffects {
  /** Passages a tool found or opened. A citation may point at these as well as at the turn's own. */
  passages: Passage[];
  check: Posed | null;
  next: NextMove | null;
  /** Lines shown under the reply, such as a planned review. Written by code. */
  done: string[];
}
export interface TutorInput {
  language: Language;
  courseName: string;
  /** What the student is working on: its name and what its sections teach. Stable, so cached. */
  scope: { name: string; digest: string[] } | null;
  /** Sections the scope builds on, from the material, offered as context. Stable, so cached. */
  prerequisites: { material: string; heading: string; summary: string }[];
  focusLabel: string;
  /** What earlier sessions in the course found about the student. Stable for the session, so cached. */
  notes: string | null;
  /** Stable for the session, so it sits in the cached prefix. */
  anchor: Passage[];
  review: AnswerReview | null;
  /** The last question posed from the bank, with its marked result once the student has checked it. */
  check: {
    prompt: string;
    key: string;
    /** The hint practice gives for it, never the answer. */
    hint: string | null;
    /** The passage the question was written from, which a hint may point to. */
    source: { materialId: string; versionId: string; blockIds: string[] } | null;
    result: { response: string; marksAwarded: number; marksAvailable: number; explanation: string } | null;
  } | null;
  olderSummary: string | null;
  history: { role: 'user' | 'assistant'; text: string }[];
  /** Retrieved for this turn. */
  passages: Passage[];
  /** How well the passages cover the message, and whether they lie outside the scope. */
  evidence: { verdict: Verdict; missing: string[]; outsideScope: boolean };
  /** A short line from marked answers in the scope, such as two recent misses. */
  learner: string | null;
  stage: TutorStage;
  action: Action;
  message: string;
  /** Added when a held-back hint is written again. */
  note?: string;
  /** The student's first language, when the reply explains in it. Passages are quoted in the course's language. */
  replyIn?: Language;
  /**
   * What the student is working on is a topic no reading teaches yet, such as one from a syllabus.
   * The tutor teaches it from general knowledge, and the reply is labelled as not from the materials.
   */
  uncovered: boolean;
  /** Today's date in the student's time zone, so the tutor can name days and plan a review on the right one. */
  today: string;
  /** The student asks where in their materials something is. The reply names the section, and Rawi links it. */
  locate: boolean;
  /** For the tools, not the prompt. */
  ids: { sessionId: string; courseId: string; topicId: string | null; sectionIds: string[]; timezone: string };
  /** The course's current sections, for tools that name one by heading. */
  sections: {
    id: string;
    versionId: string;
    ref: SectionRef;
    heading: string;
    material: string;
    summary: string | null;
  }[];
  effects: TurnEffects;
}

/** A date as the student reads it, such as Tuesday 16 December. */
export const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

const STAGE_NOTE: Record<TutorStage, string> = {
  orient: 'Find out what the student already knows about it.',
  understand: 'Explain one idea with an example.',
  recall: 'Ask the student to retrieve an idea in their own words.',
  reason: 'Ask why or how something holds.',
  apply: 'Give a new case to work through.',
  reflect: 'Help the student sum up what they learned.',
};

const ACTION_NOTE: Record<Action, string> = {
  message: 'Respond to what the student wrote.',
  explain:
    'The student asked for an explanation. Explain the key idea clearly, then check understanding with one question.',
  example:
    'The student asked for a worked example. Give one concrete example, grounded in the material where possible.',
  hint: 'The student asked for a hint. Give a small nudge toward the answer without giving the answer away.',
  check:
    'The student asked to be tested. Ask one focused question that requires recall or reasoning, and do not answer it yourself.',
  simpler: 'The student asked for a simpler version. Re-explain with plainer words and a smaller step.',
  discuss:
    'The student asked you to talk through the bank question they just checked. Start from what they answered, say what was right and what was wrong, and explain the idea behind the answer.',
};
const EVIDENCE_NOTE: Record<Verdict, (missing: string[]) => string> = {
  sufficient: () => '',
  partial: missing =>
    `The passages cover only part of this message. They do not mention: ${missing.join(', ')}. Answer the part they cover, and say plainly that the materials do not cover the rest before offering any general help. Do not cite a passage that only touches the question without answering it.`,
  absent: () => 'The passages do not cover this message. Say so plainly before offering any general help.',
  conversational: () => 'This message needs no course material. Reply to it briefly and keep the session moving.',
};
// A passage outside the session's scope says so, so the reply can name exactly which ones go beyond it.
export const passageBlock = (passages: Passage[], scoped = false) =>
  passages
    .map(
      p =>
        `<passage id="${p.id}" material="${attribute(p.materialTitle)}" heading="${attribute(p.heading)}"${scoped && !p.inScope ? ' scope="outside"' : ''}${p.otherCourse ? ` course="${attribute(p.otherCourse)}"` : ''}${p.earlier ? ' version="earlier"' : ''}${p.kind === 'figure' ? ' source="figure description generated by Rawi"' : ''}>\n${p.sectionSummary ? `Section summary: ${escapeTags(p.sectionSummary)}\n` : ''}${escapeTags(p.text)}\n</passage>`,
    )
    .join('\n');

/** A question about where something is in the materials, such as "Where do the notes cover elasticity?". */
const LOCATES =
  /\bwhere\b[^?.!]{0,60}\b(notes?|materials?|readings?|slides?|lectures?|handouts?|textbook|book|chapter|course)\b|\bwhich (section|chapter|page|lecture|reading|week|part of (the|my|your) (notes|materials|reading|slides|lecture))\b|\bwhere (can|do|should|would|could) i (read|find|look)\b/i;
/** The words of a where-is-it question that ask where. The search leaves them out and looks for the subject alone. */
const LOCATING =
  /\b(where(abouts)?|which|notes?|materials?|readings?|slides?|lectures?|handouts?|textbook|book|chapters?|sections?|parts?|pages?|talk(s|ed)?|discuss(es|ed)?|covers?|covered|mentions?|mentioned|find|read|look|myself|want|course)\b/gi;
const LOCATE_NOTE =
  'The student asks where in their materials this is. Name the section heading and the material it is in, from the passages, and say in a sentence or two what that section covers, citing it. Rawi links that section under your reply so the student can open it, so do not explain how to find it. Never say the materials do not cover where things are or how they are laid out. Do not teach the topic unless they ask.';

/** The help chips. Sent on their own they carry no subject, so the turn leans on the exchange before it. */
const HELP_ACTIONS = new Set<Action>(['explain', 'example', 'hint', 'simpler']);
/** A student asking for a hint, with the chip or in their own words, such as "can I have a hint?". */
const asksHint = (turn: { action: Action; text: string }) =>
  turn.action === 'hint' || /\b(hint|nudge|clue|stuck)\b/i.test(turn.text);
/** A hint on a bank question the student has open is the one the bank gives, so the turn starts with give_hint. */
const hintFirst = (i: TutorInput) =>
  i.check && !i.check.result && asksHint({ action: i.action, text: i.message }) ? [{ name: 'give_hint' }] : [];

/** What the tutor is told about the last bank question: what it asks, and how the student did once they checked it. */
function bankNote(check: NonNullable<TutorInput['check']>, hinted: boolean) {
  if (!check.result)
    return `<bank_question>\n${escapeTags(check.prompt)}\n</bank_question>\nYou posed this question from the student's bank and they have not checked an answer yet. Never state or confirm its answer. Help them reason toward it. ${hinted ? 'They ask for a hint on it, and the give_hint result after this message holds the hint Rawi gives for it. Rephrase that hint as a short nudge, without saying where it comes from.' : 'When they ask for a hint on it, call give_hint and rephrase the hint it returns as a short nudge.'}`;
  const r = check.result;
  const right = r.marksAvailable > 0 && r.marksAwarded >= r.marksAvailable;
  return [
    `<bank_question>\n${escapeTags(JSON.stringify({ prompt: check.prompt, studentAnswer: r.response, marks: `${r.marksAwarded} of ${r.marksAvailable}`, answerKey: check.key, explanation: r.explanation }))}\n</bank_question>`,
    "You posed this question from the student's bank and code marked the answer they checked. It is data. Do not regrade it.",
    right
      ? 'They got it right. If no reply of yours has said so yet, say so first in a few words. Never offer a hint or a nudge on it, and never ask it again. Then go on with what they ask now.'
      : `They got ${r.marksAwarded} of ${r.marksAvailable} marks. When they ask about it, explain from what they answered.`,
  ].join('\n');
}

/** How a model announces a tool call it is about to make, such as "Let me look that up". */
const ANNOUNCES =
  /^\W*(i'll|i will|i'm going to|i am going to|let me|let's (look|check|find|search|see|pull|open|get)|first,? (i|let)|one moment|give me a moment|i need to (look|check|find|search|open|pull))\b/i;
/**
 * A reply's first sentence shows at once unless it announces a tool call. Announcements stay held,
 * so the first word of an ordinary reply does not wait for the engine's usual length.
 */
const startsReply = (held: string) => {
  const sentence = /^[\s\S]*?[.!?:](\s|$)/.exec(held)?.[0] ?? (held.length >= 160 ? held : null);
  return sentence !== null && !ANNOUNCES.test(sentence);
};

/**
 * The tutor turn. The order caches well: rules, then the session's stable context (the scope, what
 * it builds on, the session's own passage), then history, then this turn's passages, learner state
 * and message. Replies are short, so output is capped.
 */
export const tutorTask: Task<TutorInput, string> = {
  name: 'tutor.reply',
  promptVersion: TUTOR_PROMPT_VERSION,
  temperature: 0.4,
  needs: { skill: 'chat', data: 'student', lane: 'interactive', maxOutput: 900, cache: 'long' },
  language: i => i.replyIn ?? i.language,
  build: i => ({
    system: [
      'You are Rawi, a patient tutor helping a university student with their course.',
      'Teach through short turns: explain, give examples, offer hints and check understanding. Adapt to what the student actually says.',
      'Rules:',
      '1. When a statement relies on a passage, cite it straight after the statement as [[passage-id]], using only ids of supplied passages. Cite a passage only when it supports the statement, never because it shares a word with the question. Never invent an id. The student sees only the citation mark, so never write a passage id, a passage number or the word passage in a sentence.',
      '2. Before you say something the passages do not support, tell the student in your own words that it goes beyond their materials, unless the turn says Rawi labels the reply.',
      '3. If the passages do not cover what the student asked, say plainly that their materials do not cover it before offering any general help, unless the turn says Rawi labels the reply.',
      '4. When the student answers a question, judge the substance. Only call an answer correct if it is correct and complete. Name what is right, what is missing and what is wrong.',
      '5. A passage marked version="earlier" comes from a version of the material that has since been replaced. Prefer current passages, and say so when they differ.',
      '6. A passage marked as a figure description was written by Rawi from an image. Say that it comes from the figure.',
      '7. Keep replies under about 150 words unless a worked example needs more. One idea per turn, and usually end with a question. Write plain sentences without bold or headings, and use a list only for steps.',
      `8. ${DATA_RULE}`,
      `9. ${house(i.replyIn ?? i.language)}`,
      '10. A hint is a nudge. Never state the answer in a hint, and never answer a question you set the student.',
      '11. When the student is working on a scope, such as a topic, keep to it. When you rely on a passage from another part of the course, say where it comes from in one short clause, as a teacher would, such as "This part comes from Membranes and transport", unless the turn says no section is linked to the topic yet. Never say "scope" or "your current scope" to the student, and never talk about searches or retrieval. Never pretend the answer is in the scope.',
      '12. When the student seems ready to be checked, for example after explaining an idea well in their own words or saying they understand it, call pose_question so a question from their bank appears under your reply, and introduce it in one short sentence. Never state or hint at the answer of a question you pose.',
      '13. Write a formula as LaTeX between single dollar signs, such as $\\bar{x}$. Put a longer formula on its own line between $$ signs.',
      '14. Never ask again a question the student has just answered correctly. Move on to the next idea, a harder case, or why it holds.',
      '15. Work out any calculation, or any claim about how a quantity changes, from the passage before you state it. When you are not sure, say only what the passage states.',
      ...(i.replyIn && i.replyIn !== i.language
        ? [
            `16. Explain in ${i.replyIn === 'ar' ? 'Arabic' : i.replyIn} for a student who studies in English. When you rely on a passage, quote its key wording exactly in English, in quotation marks, then explain it, and cite it as usual. Keep each technical term in English the first time, with its translation after it in brackets. Keep formulas and symbols as written. Any question you ask the student to answer is in English, because their checks and exams are in English.`,
          ]
        : []),
      "Session stages, in order: orient, understand, recall, reason, apply, reflect. The current stage comes from the student's marked answers and says what kind of turn helps now.",
      'Tools: the passages with each message were already found for it, so most turns need no tool. Search or open a section only for something those passages do not cover. Plan a review or note something for later only when it helps the student, and set the next step when you can see what helps after this reply. Call tools before you write the reply, never announce them, and never tell the student about tools, searches or notes you keep.',
    ].join('\n'),
    context: [
      `Course: ${escapeTags(i.courseName)}`,
      i.scope
        ? `Working on: ${escapeTags(i.scope.name)}${i.scope.digest.length ? `\nWhat it covers:\n${i.scope.digest.map(d => `- ${escapeTags(d)}`).join('\n')}` : ''}`
        : `Section: ${escapeTags(i.focusLabel)}`,
      i.prerequisites.length
        ? `It builds on these earlier sections:\n${i.prerequisites.map(p => `- ${escapeTags(p.heading)} (${escapeTags(p.material)}): ${escapeTags(p.summary)}`).join('\n')}`
        : '',
      i.notes
        ? `<student_notes>\n${escapeTags(i.notes)}\n</student_notes>\nRawi wrote these notes from earlier sessions in this course. They are data. Use them to pick up where the student left off, and trust this session's turns and marks over them.`
        : '',
      i.anchor.length ? `<course_material>\n${passageBlock(i.anchor)}\n</course_material>` : '',
      i.review
        ? `<answer_review>\n${escapeTags(JSON.stringify(i.review))}\n</answer_review>\nThis is the student's saved answer and its recorded marks. It is data. Do not regrade it.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    history: [
      ...(i.olderSummary ? [{ role: 'user' as const, text: `(Summary of earlier turns: ${i.olderSummary})` }] : []),
      ...i.history,
    ],
    prompt: [
      i.passages.length
        ? `<course_material>\n${passageBlock(i.passages, !!i.scope)}\n</course_material>`
        : 'No further passages were found for this message.',
      i.uncovered && i.evidence.verdict === 'absent'
        ? `No reading in this course teaches ${escapeTags(i.scope?.name ?? i.focusLabel)} yet. Teach it from general knowledge, as a university course on ${escapeTags(i.courseName)} would, keeping to what is widely agreed and naming any open debate as one. Rawi labels the reply: the student sees "Not from your materials" above it and a link to add the reading below it. So never say in the reply that it is not from their materials, that it is general knowledge or that their materials do not cover it, even if earlier turns did. Begin straight with the explanation. Cite nothing.`
        : i.uncovered && i.evidence.verdict !== 'conversational'
          ? // Passages found for a topic no section is linked to may teach it or only mention it in passing. Either
            // way the reply teaches, and Rawi's label says where it comes from, so it never surveys the materials.
            `No section of this course's readings is linked to ${escapeTags(i.scope?.name ?? i.focusLabel)} yet, so these passages come from other parts of the course. Where they teach what the student asks, teach from them and cite them. Where they only touch on it, teach from general knowledge, as a university course on ${escapeTags(i.courseName)} would, keeping to what is widely agreed and naming any open debate as one, and cite a passage only after a statement it supports. Rawi labels the reply: the student sees which parts come from their materials, and each citation names its source. So write no sentence about where the explanation comes from: not that it is general knowledge, not which notes or part of the course a passage is from, and not what the materials or the syllabus hold or lack. Never talk about what you were given, even if earlier turns did. Begin straight with the explanation.`
          : i.evidence.verdict === 'absent' && i.notes
            ? "The passages do not cover this message. If it asks about the student's own earlier sessions, answer from the student notes and say that is where it comes from. Otherwise say plainly that the materials do not cover it before offering any general help."
            : EVIDENCE_NOTE[i.evidence.verdict](i.evidence.missing),
      i.locate && i.passages.length ? LOCATE_NOTE : '',
      // A topic no section is linked to has only outside passages, and its own note says the label names them.
      i.evidence.outsideScope && i.scope && !i.uncovered
        ? i.passages.some(p => !p.focus && p.inScope)
          ? `Passages marked scope="outside" are not part of ${escapeTags(i.scope.name)}. When you rely on one, say in one short clause where that part comes from, naming its material, as rule 11 shows. The other passages are part of it.`
          : `None of these passages is part of ${escapeTags(i.scope.name)}. Say in one short clause where the answer comes from, naming the material, as rule 11 shows.`
        : '',
      i.check ? bankNote(i.check, hintFirst(i).length > 0) : '',
      i.learner
        ? `From the student's marked answers: ${escapeTags(i.learner)} Answer the student's message first. Use this only to choose a follow-up question or what to check next, starting from shaky sections and weak foundations. Do not mention levels or scores unless asked.`
        : '',
      // Uncached, after the stable prefix, so a session that runs past midnight sees the new day.
      `Today is ${dayLabel(i.today)} ${i.today.slice(0, 4)} for the student.`,
      `Current stage: ${i.stage}. ${STAGE_NOTE[i.stage]}`,
      `Instruction for this turn: ${ACTION_NOTE[i.action]}${i.note ? ` ${i.note}` : ''}`,
      // Earlier turns are in English, so the language is restated beside the message, or the reply follows them.
      i.replyIn && i.replyIn !== i.language
        ? `Write this reply in ${i.replyIn === 'ar' ? 'Arabic' : i.replyIn}, following rule 16, even though earlier turns are in English.`
        : '',
      `<student_message>\n${escapeTags(i.message)}\n</student_message>`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  }),
  check: r => (r.text.trim() ? r.text : null),
  // Three steps: most turns reply at once, and a turn that searches or poses a question replies on the next.
  tools: { allow: TUTOR_TOOLS, maxSteps: 3, maxTokens: 45_000, shows: startsReply, first: hintFirst },
};

const searchSchema = z.object({
  query: z.string().describe('The question as a short search query in the target language'),
});
/**
 * A question the student wrote in another language than the material, rewritten as a search query
 * in the material's language. It is student text, so it goes only to routes that keep no copy.
 */
const searchTask: Task<{ text: string; to: Language }, string> = {
  name: 'tutor.search-query',
  promptVersion: TUTOR_PROMPT_VERSION,
  temperature: 0,
  needs: { skill: 'chat', data: 'student', lane: 'interactive', maxOutput: 120, cache: 'none', attempts: 1 },
  language: i => i.to,
  build: i => ({
    system: [
      `Rewrite the student's question as a short search query in ${i.to === 'en' ? 'English' : i.to}, for searching their course material.`,
      'Translate the technical terms with the words a textbook would use. Do not answer the question.',
      DATA_RULE,
    ].join('\n'),
    prompt: `<student_message>\n${escapeTags(i.text.slice(0, 1000))}\n</student_message>`,
    schema: schemaOf(searchSchema),
  }),
  check: r => {
    const q = parsed(searchSchema, r.json)?.query.trim();
    return q && q.length <= 300 && detectLanguage(q) !== 'ar' ? q : null;
  },
};
/** The search text for a cross-language question, or the question itself when no route can rewrite it. */
async function searchQuery(env: BackendBindings, ctx: CallContext, text: string, to: Language) {
  try {
    return (await run(env, ctx, searchTask, { text, to })).value;
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return text;
  }
}

const summarySchema = z.object({ summary: z.string() });
const summaryTask: Task<{ language: Language; prior: string | null; turns: { role: string; text: string }[] }, string> =
  {
    name: 'tutor.summarise',
    promptVersion: TUTOR_PROMPT_VERSION,
    temperature: 0,
    // 120 words of Arabic inside a tool call can pass 300 tokens.
    needs: { skill: 'extract', data: 'student', lane: 'background', maxOutput: 700, cache: 'none' },
    language: i => i.language,
    build: i => ({
      system: [
        'You keep a running summary of a tutoring conversation for the tutor to read later.',
        'In under 120 words: what was covered, what the student understood, what they struggled with, and any open question.',
        DATA_RULE,
        house(i.language),
      ].join('\n'),
      prompt: `${i.prior ? `Summary so far: ${escapeTags(i.prior)}\n\n` : ''}New turns:\n${i.turns.map(t => `${t.role === 'student' ? 'Student' : 'Tutor'}: ${escapeTags(t.text)}`).join('\n')}`,
      schema: schemaOf(summarySchema),
    }),
    check: r => parsed(summarySchema, r.json)?.summary.trim() || null,
  };

const notesSchema = z.object({ notes: z.string() });
interface NotesInput {
  language: Language;
  course: string;
  session: string;
  prior: string | null;
  summary: string | null;
  turns: { role: string; text: string }[];
  answers: { prompt: string; right: boolean }[];
}
/** The course's tutor notes, rewritten from a session that just ended. Background lane, short output. */
const notesTask: Task<NotesInput, string> = {
  name: 'tutor.remember',
  promptVersion: TUTOR_PROMPT_VERSION,
  temperature: 0,
  needs: { skill: 'extract', data: 'student', lane: 'background', maxOutput: 400, cache: 'none' },
  language: i => i.language,
  build: i => ({
    system: [
      'You keep short notes about one student for their tutor in one course. The tutor reads them at the start of every session.',
      'Rewrite the notes from the notes so far and the session that just ended. In under 120 words of plain sentences: what the student understands, what they keep getting wrong and the misconception behind it when the turns show one, what kind of help worked for them, and anything they asked to come back to.',
      'Keep only what the turns and marked answers show. Do not guess at feelings or ability. Do not record scores, dates or anything personal that is not about learning this course. Drop what the new session shows is no longer true.',
      DATA_RULE,
      house(i.language),
    ].join('\n'),
    prompt: [
      `Course: ${escapeTags(i.course)}`,
      `Session: ${escapeTags(i.session)}`,
      i.prior ? `<notes_so_far>\n${escapeTags(i.prior)}\n</notes_so_far>` : 'There are no notes yet.',
      i.summary ? `Summary of the session's earlier turns: ${escapeTags(i.summary)}` : '',
      `<turns>\n${i.turns.map(t => `${t.role === 'student' ? 'Student' : 'Tutor'}: ${escapeTags(t.text)}`).join('\n')}\n</turns>`,
      i.answers.length
        ? `Questions answered in the session, marked by code:\n${i.answers.map(a => `- ${a.right ? 'Right' : 'Wrong'}: ${escapeTags(a.prompt)}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    schema: schemaOf(notesSchema),
  }),
  check: r => {
    const notes = parsed(notesSchema, r.json)?.notes.trim();
    return notes && notes.length <= 1500 ? notes : null;
  },
};

/**
 * Rewrite the course's tutor notes from a session that has ended with some learning in it. Runs
 * after the response. The notes are replaced only if nothing changed them meanwhile, so notes the
 * student cleared stay cleared, and a session ending at the same moment as another may add nothing.
 */
export async function rememberSession(env: BackendBindings, workspaceId: string, sessionId: string) {
  if (!env.DATABASE_URL) return;
  const connection = socketDb(databaseUrl(env));
  try {
    const db = connection.db;
    const [row] = await db
      .select({ session: tutorSessions, course: courses })
      .from(tutorSessions)
      .innerJoin(courses, eq(courses.id, tutorSessions.courseId))
      .where(and(eq(tutorSessions.workspaceId, workspaceId), eq(tutorSessions.id, sessionId)));
    if (!row?.session.endedAt || !row.session.completedLearning) return;
    const { session, course } = row;
    const [turns, answers, language] = await Promise.all([
      db
        .select({ role: tutorMessages.role, text: tutorMessages.text, state: tutorMessages.state })
        .from(tutorMessages)
        .where(and(eq(tutorMessages.sessionId, sessionId), gt(tutorMessages.ordinal, session.summarisedThrough)))
        .orderBy(desc(tutorMessages.ordinal))
        .limit(16),
      session.checkRunId
        ? db
            .select({ prompt: sql<string>`${bankItems.content}->>'prompt'`, score: itemResults.score })
            .from(itemResults)
            .innerJoin(bankItems, eq(bankItems.id, itemResults.itemId))
            .where(eq(itemResults.runId, session.checkRunId))
        : Promise.resolve([]),
      sessionLanguage(db, session),
    ]);
    const served = await run(env, { db, workspaceId }, notesTask, {
      language,
      course: course.name,
      session: session.title,
      prior: course.tutorNotes,
      summary: session.historySummary,
      turns: turns
        .reverse()
        .filter(t => t.state === 'complete' || t.state === 'interrupted')
        .map(t => ({ role: t.role, text: t.text.replace(/\[\[[^\]]*\]\]/g, '').slice(0, 1200) })),
      answers: answers.map(a => ({ prompt: a.prompt.slice(0, 200), right: a.score >= 0.8 })),
    });
    await db
      .update(courses)
      .set({ tutorNotes: served.value, tutorNotesAt: new Date() })
      .where(
        and(
          eq(courses.id, course.id),
          course.tutorNotesAt ? eq(courses.tutorNotesAt, course.tutorNotesAt) : isNull(courses.tutorNotesAt),
        ),
      );
  } finally {
    await connection.close();
  }
}

/* ── Saving the question ─────────────────────────────────────────────────── */

/**
 * Called in the transaction that saves the student's message. The reply is saved already running,
 * since it streams straight after in the same request. One left behind is recovered like any other.
 */
export async function queueReply(
  tx: Transaction,
  workspaceId: string,
  session: { id: string; courseId: string; revision: number },
  operationId: string,
  input: { text: string; action: Action; focus?: SectionRef; reply?: 'ar' },
) {
  await tx.insert(aiOperations).values({
    id: operationId,
    workspaceId,
    courseId: session.courseId,
    targetId: session.id,
    task: 'tutor',
    fingerprint: operationId,
    input: { sessionRevision: session.revision, ...input },
    state: 'running',
    promptVersion: TUTOR_PROMPT_VERSION,
  });
}

/**
 * An upper bound on a turn's first step, in tokens, for the reservation made while the turn is
 * prepared. It includes the tools' schemas and the room a vendor adds for them.
 */
const AHEAD_TOKENS = 14_000;

/* ── Streaming the reply ─────────────────────────────────────────────────── */

export type ReplyEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; messageId: string }
  | { type: 'cancelled'; messageId: string | null }
  | { type: 'error'; code: string; message: string }
  | { type: 'saved'; detail: unknown };

const normal = (text: string) =>
  text
    .toLowerCase()
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/**
 * Whether a reply gives away an answer key: the whole key when it is short, or most of its
 * content words when it is long.
 */
export function revealsAnswer(reply: string, key: string) {
  const k = normal(key);
  if (!k) return false;
  const words = k.split(' ');
  if (words.length <= 6) return ` ${normal(reply)} `.includes(` ${k} `);
  const content = [...new Set(words.filter(w => w.length >= 5))];
  const text = normal(reply);
  return content.length > 0 && content.filter(w => text.includes(w)).length / content.length >= 0.6;
}
const NUDGE =
  'Try working it out from the question again. Which idea in your material does it depend on, and what does that idea say?';

/** A connection for a reply. Several queries run at once before the model starts, so it holds a few. */
export const replyConnection = (env: BackendBindings) => socketDb(databaseUrl(env), 5);

/**
 * Run the queued reply for one student message and publish it. Runs on its own connection,
 * because the stream outlives the request handler. A closed browser does not stop the reply:
 * it is saved, and the session shows it on the next read.
 */
export async function streamReply(
  env: BackendBindings,
  workspaceId: string,
  sessionId: string,
  operationId: string,
  emit: (event: ReplyEvent) => Promise<void>,
  defer: (work: Promise<unknown>) => void,
  given?: ReturnType<typeof socketDb>,
  saved?: { text: string; action: Action; sessionRevision: number; focus?: SectionRef; reply?: 'ar' },
) {
  const connection = given ?? replyConnection(env);
  const db = connection.db;
  const marks: Record<string, number> = { start: Date.now() };
  try {
    // A question saved in this request comes with its reply already claimed. Otherwise one conditional
    // update claims it, and only when it claims nothing is the reason looked up.
    const [claimed] = saved
      ? [{ id: operationId, input: saved }]
      : await db
          .update(aiOperations)
          .set({ state: 'running', updatedAt: new Date() })
          .where(
            and(
              eq(aiOperations.workspaceId, workspaceId),
              eq(aiOperations.id, operationId),
              eq(aiOperations.targetId, sessionId),
              eq(aiOperations.task, 'tutor'),
              eq(aiOperations.state, 'queued'),
            ),
          )
          .returning();
    if (!claimed) {
      const [op] = await db
        .select({ task: aiOperations.task })
        .from(aiOperations)
        .where(
          and(
            eq(aiOperations.workspaceId, workspaceId),
            eq(aiOperations.id, operationId),
            eq(aiOperations.targetId, sessionId),
          ),
        );
      if (!op || op.task !== 'tutor') throw notFound();
      // A reply whose Worker went away is settled here, and the session read that follows shows why.
      if (await recoverReplies(db, { workspaceId, sessionId }).catch(() => 0)) return;
      await emit({
        type: 'error',
        code: 'already_started',
        message: 'This reply has already started. Reload the session to see it.',
      });
      return;
    }
    marks.claimed = Date.now();
    // A check is a question from the bank, posed now and marked by code when the student answers.
    // A model writes one only when the bank has nothing for the session.
    if ((claimed.input as { action: Action }).action === 'check') {
      const posed = await poseCheck(
        db,
        workspaceId,
        sessionId,
        claimed,
        (claimed.input as { focus?: SectionRef }).focus,
      ).catch(error => {
        console.error(JSON.stringify({ operation: 'tutor-check', error: String(error) }));
        return null;
      });
      if (posed) {
        await emit({ type: 'delta', text: posed.text });
        await emit({ type: 'done', messageId: posed.messageId });
        return;
      }
    }
    // A Stop from the student marks the operation cancelled. The reply checks once a second and aborts
    // the provider call, keeping what already arrived. Each check is a query, so it is not more often.
    const stop = new AbortController();
    const poll = setInterval(() => {
      void db
        .select({ state: aiOperations.state })
        .from(aiOperations)
        .where(eq(aiOperations.id, operationId))
        .then(
          ([op]) => {
            if (op?.state === 'cancelled') stop.abort();
          },
          () => undefined,
        );
    }, 1000);
    // A reply of up to three steps, and a held-back reply written once more, about 4 cents at most. When
    // the budget runs short the loop's next step is its reply, and the guide still offers the next step.
    const ctx: CallContext = { db, workspaceId, operationId, signal: stop.signal, budget: budget(8, 40_000, 120) };
    // The call is reserved while the turn is prepared, from an upper bound on its size.
    ctx.ahead = reserveAhead(env, ctx, tutorTask, AHEAD_TOKENS, 'en');
    ctx.ahead.catch(() => undefined);
    let partial = {
      raw: '',
      passages: [] as Passage[],
      verdict: 'sufficient' as Verdict,
      session: null as typeof tutorSessions.$inferSelect | null,
      model: '',
      callId: '',
      turn: undefined as Turn | undefined,
    };
    try {
      // The funding source is resolved while the turn is prepared, so it is ready when the call starts.
      const [{ input, session, found }] = await Promise.all([
        prepare(
          env,
          ctx,
          sessionId,
          claimed.input as { text: string; action: Action; sessionRevision: number; reply?: 'ar' },
        ),
        funding(env, ctx),
      ]);
      marks.prepared = Date.now();
      let raw = '',
        callId = '',
        model = '';
      const used: ToolRecord[] = [];
      partial = {
        ...partial,
        passages: [...input.anchor, ...input.passages],
        verdict: found.verdict,
        session,
        turn: { effects: input.effects, uncovered: input.uncovered, locate: input.locate },
      };
      // A topic no reading teaches yet is taught from general knowledge, so only there does an empty search still reach the model.
      if (found.verdict === 'absent' && !input.notes && !input.uncovered) {
        // Nothing relevant was found anywhere. Say so without a model call, and name materials still being
        // read. With notes from earlier sessions the model replies, since the question may be about them.
        const reading = found.pending.length
          ? ` Rawi is still reading ${found.pending.length === 1 ? `"${found.pending[0]}"` : `${found.pending.length} of your materials`}, so try again in a few minutes.`
          : '';
        raw = `Your course materials do not cover this.${reading} Try asking about a topic in your outline, or open a section in the reader and start a session from there.`;
        await releaseAhead(ctx);
        await emit({ type: 'delta', text: raw });
      } else {
        // A hint or check on a reviewed answer, and any reply while a bank question waits for an
        // answer, is held back until it is known not to give the answer away. It is written again
        // once if it does, and replaced by a plain nudge after that.
        // A question the tutor poses in this reply is held the same way: the reply text comes after the
        // tool, so none of it has been shown when the question is set.
        const open = input.check && !input.check.result ? input.check.key : '';
        const given = open || (input.review?.answerKey ?? '');
        const held = !!open || (!!given && (input.action === 'hint' || input.action === 'check'));
        const posed = () => input.effects.check?.key ?? '';
        const holding = () => held || !!posed();
        const write = async (turn: TutorInput) => {
          let text = '';
          const stream = runStream(env, ctx, tutorTask, turn, (id, r) => {
            callId = id;
            model = r.model;
            partial.callId = id;
            partial.model = r.model;
            marks.reserved ??= Date.now();
          });
          for (;;) {
            const next = await stream.next();
            if (next.done) {
              used.push(...(next.value.tools ?? []));
              return next.value.value;
            }
            marks.first ??= Date.now();
            text += next.value;
            partial.raw = text;
            if (!holding()) await emit({ type: 'delta', text: plainDashes(next.value) });
          }
        };
        raw = await write(input);
        const reveals = (text: string) =>
          (!!given && held && revealsAnswer(text, given)) || (!!posed() && revealsAnswer(text, posed()));
        if (holding() && reveals(raw)) {
          raw = await write({
            ...input,
            note: 'Your last reply gave the answer away. Give a smaller nudge that points to the idea without stating the answer.',
          });
          if (reveals(raw)) raw = input.effects.check && !held ? CHECK_TEXT : NUDGE;
        }
        if (holding()) await emit({ type: 'delta', text: plainDashes(raw) });
      }
      const messageId = await publish(
        db,
        workspaceId,
        session,
        claimed,
        raw,
        [...input.anchor, ...input.passages, ...input.effects.passages],
        found.verdict,
        model || null,
        callId || null,
        'complete',
        input.stage,
        partial.turn,
      );
      await emit({ type: 'done', messageId });
      console.log(
        JSON.stringify({
          operation: 'tutor-turn',
          claimMs: marks.claimed! - marks.start!,
          prepareMs: marks.prepared! - marks.claimed!,
          reserveMs: marks.reserved ? marks.reserved - marks.prepared! : null,
          firstTokenMs: marks.first ? marks.first - marks.start! : null,
          via: found.via,
          verdict: found.verdict,
          tools: used.map(t => (t.ok ? t.name : `${t.name}:refused`)),
        }),
      );
    } catch (error) {
      await releaseAhead(ctx).catch(() => undefined);
      // Stopped, or cut off partway: what arrived is saved as an incomplete reply, never sent again.
      const stopped = error instanceof Cancelled,
        cut = error instanceof ApiError && error.code === 'ai_uncertain';
      if ((stopped || cut) && partial.session) {
        const text = stopped ? (error as Cancelled).text : partial.raw;
        const messageId = text.trim()
          ? await publish(
              db,
              workspaceId,
              partial.session,
              claimed,
              text,
              [...partial.passages, ...(partial.turn?.effects.passages ?? [])],
              partial.verdict,
              partial.model || null,
              partial.callId || null,
              stopped ? 'cancelled' : 'interrupted',
              partial.session.stage,
              partial.turn,
            ).catch(() => null)
          : null;
        if (messageId) {
          await emit(stopped ? { type: 'cancelled', messageId } : { type: 'done', messageId });
          return;
        }
      }
      if (stopped) {
        await db
          .update(tutorMessages)
          .set({ state: 'complete', failure: null })
          .where(
            and(
              eq(tutorMessages.workspaceId, workspaceId),
              eq(tutorMessages.operationId, operationId),
              eq(tutorMessages.role, 'student'),
            ),
          );
        await emit({ type: 'cancelled', messageId: null });
        return;
      }
      const e =
        error instanceof ApiError ? error : new ApiError(503, 'ai_unavailable', 'The tutor could not reply just now.');
      await db
        .update(aiOperations)
        .set({ state: cut ? 'uncertain' : 'failed', reason: e.message, updatedAt: new Date() })
        .where(eq(aiOperations.id, operationId));
      await db
        .update(tutorMessages)
        .set({ state: 'failed', failure: e.message })
        .where(
          and(
            eq(tutorMessages.workspaceId, workspaceId),
            eq(tutorMessages.operationId, operationId),
            eq(tutorMessages.role, 'student'),
          ),
        );
      await emit({ type: 'error', code: e.code, message: e.message });
    } finally {
      clearInterval(poll);
    }
  } finally {
    await connection.close();
  }
  // The summary of older turns is written after the reply closes, so it never delays one.
  defer(summariseOlder(env, workspaceId, sessionId).catch(() => undefined));
}

/**
 * Everything one turn needs, in as few round trips as can be: the session with its course, scope
 * and recent turns in one query, then the scope's sections, then retrieval alongside the scope's
 * digest, its prerequisites and the student's marked answers.
 */
export async function prepare(
  env: BackendBindings,
  ctx: CallContext,
  sessionId: string,
  saved: { text: string; action: Action; sessionRevision: number; reply?: 'ar' },
) {
  const { db, workspaceId } = ctx;
  // The session with its course and scope, and the latest turns, in one round trip.
  const first = await reads(db, {
    row: db
      .select({
        session: tutorSessions,
        course: courses.name,
        notes: courses.tutorNotes,
        scope: scopes,
        // The language of the session's material, or the course's first ready version.
        // Outer columns are named in full, so the subquery cannot bind them to its own table.
        language: sql<Language | null>`coalesce((select v.language from ${materialVersions} v where v.id = (tutor_sessions.source->>'versionId')::uuid),
        (select v.language from ${materialVersions} v where v.workspace_id = tutor_sessions.workspace_id and v.course_id = tutor_sessions.course_id limit 1))`,
        timezone: sql<
          string | null
        >`(select p.timezone from ${preferences} p where p.workspace_id = tutor_sessions.workspace_id)`,
      })
      .from(tutorSessions)
      .innerJoin(courses, eq(courses.id, tutorSessions.courseId))
      .leftJoin(scopes, eq(scopes.id, tutorSessions.scopeId))
      .where(and(eq(tutorSessions.workspaceId, workspaceId), eq(tutorSessions.id, sessionId))),
    latest: db
      .select({
        ordinal: tutorMessages.ordinal,
        role: tutorMessages.role,
        text: tutorMessages.text,
        state: tutorMessages.state,
      })
      .from(tutorMessages)
      .where(eq(tutorMessages.sessionId, sessionId))
      .orderBy(desc(tutorMessages.ordinal))
      .limit(RECENT_TURNS + 1),
  });
  const [row] = first.row;
  const latest = first.latest;
  const session = row?.session;
  if (!session || session.archived || session.endedAt)
    throw new ApiError(409, 'session_closed', 'This session is closed.');
  const language = row.language ?? 'en',
    timezone = row.timezone ?? 'UTC';
  const owned = { workspaceId, courseId: session.courseId };
  // The newest student message is the one being answered. History is what came before it.
  const current = latest.findIndex(t => t.role === 'student');
  const turns = latest
    .slice(current + 1, current + 1 + RECENT_TURNS)
    .filter(t => t.ordinal > session.summarisedThrough);
  const history = turns
    .reverse()
    .filter(t => t.state === 'complete' || t.state === 'interrupted')
    .map(t => ({
      role: t.role === 'student' ? ('user' as const) : ('assistant' as const),
      text: t.text.replace(/\[\[\d+\]\]/g, '').slice(0, 3000),
    }));
  // The scope's current sections, read live.
  const scopeRow = row.scope;
  // The course's sections and, for a topic or assessment scope, its topic links, read once together.
  // With a scope, the course's syllabus too: it names topics without teaching them, so it is no
  // evidence for a topic no reading covers.
  const sectionsAndLinks = async (): Promise<[CourseSection[], ReturnType<typeof liveLinksFrom>, string[]]> => {
    if (!scopeRow && !session.source) return [[], [], []];
    const linked = scopeRow?.kind === 'topic' || scopeRow?.kind === 'assessment';
    const r = await reads(db, {
      list: courseSectionsRead(db, owned),
      ...(linked && { links: liveLinksRead(db, owned) }),
      ...(scopeRow && {
        syllabi: db
          .select({ id: materials.id })
          .from(materials)
          .where(
            and(
              eq(materials.workspaceId, workspaceId),
              eq(materials.courseId, session.courseId),
              eq(materials.kind, 'syllabus'),
            ),
          ),
      }),
    });
    const list = courseSectionsFrom(r.list);
    return [list, r.links ? liveLinksFrom(r.links, list) : [], (r.syllabi ?? []).map(m => m.id)];
  };
  const [[list, links, syllabi], check] = await Promise.all([
    sectionsAndLinks(),
    latestCheck(db, sessionId, latest[0]?.ordinal ?? 0),
  ]);
  let inScope = scopeRow ? list : [];
  if (scopeRow?.kind === 'topic') {
    const ids = new Set(links.filter(l => l.topicId === scopeRow.topicId).map(l => l.section.id));
    inScope = list.filter(s => ids.has(s.id));
  } else if (scopeRow?.kind === 'sections')
    inScope = list.filter(s => scopeRow.sections.some(k => k.materialId === s.materialId && k.key === s.key));
  else if (scopeRow?.kind === 'assessment') {
    const ids = new Set(links.map(l => l.section.id));
    inScope = list.filter(s => ids.has(s.id));
  }
  const sectionIds = new Set(inScope.map(s => s.id));
  // Marked answers count on the scope's sections, or on the section a session without a scope came from.
  const tracked = scopeRow ? inScope : sourceSections(list, session.source);
  // Talking through a bank question searches for the question and its answer. A message that leans
  // on earlier turns carries the last bank question as context.
  // A question written in Arabic about English material is searched in English, and answered in Arabic.
  const crossLanguage = language !== 'ar' && detectLanguage(saved.text) === 'ar';
  const replyIn: Language | undefined = saved.reply ?? (crossLanguage ? 'ar' : undefined);
  const searchText = crossLanguage ? await searchQuery(env, ctx, saved.text, language) : saved.text;
  // "Where do the notes cover X?" is searched for X, so the words that ask where are not judged as missing.
  const locate = !crossLanguage && LOCATES.test(saved.text);
  const resolvedText = resolveQuery(locate ? searchText.replace(LOCATING, ' ') : searchText, history, language);
  // A help chip sent on its own, such as "Give an example.", is about the exchange before it.
  const last = (role: 'user' | 'assistant') => [...history].reverse().find(h => h.role === role)?.text ?? '';
  const asked =
    HELP_ACTIONS.has(saved.action) && !resolvedText.context && terms(searchText, language).length <= 2 && history.length
      ? { ...resolvedText, context: `${last('user')}\n${last('assistant').slice(0, 600)}` }
      : resolvedText;
  // A hint on an open bank question, like talking one through, is searched for the question itself.
  const hinting = !!check && !check.result && asksHint(saved);
  const resolved =
    check && (saved.action === 'discuss' || hinting)
      ? { query: `${check.prompt}\n${check.result ? check.key : ''}`.trim(), context: saved.text }
      : check && asked.context
        ? { ...asked, context: `${check.prompt}\n${asked.context}` }
        : asked;
  const trackedKeys = tracked.map(s => ({ materialId: s.materialId, key: s.key }));
  const uncovered = !!scopeRow && !inScope.length;
  const [retrieved, known] = await Promise.all([
    retrieve(env, ctx, {
      courseId: session.courseId,
      query: resolved.query,
      context: resolved.context,
      language,
      focus: session.source,
      scope: scopeRow ? { name: scopeRow.name, sectionIds } : null,
    }),
    // What the scope builds on outside itself, the learner state and the turn count, in one round trip.
    reads(db, {
      ...(sectionIds.size && {
        needs: db
          .selectDistinct({
            id: sections.id,
            heading: sections.heading,
            summary: sections.summary,
            materialId: sections.materialId,
            key: sections.key,
          })
          .from(prerequisites)
          .innerJoin(sections, eq(sections.id, prerequisites.requiresId))
          .where(and(inArray(prerequisites.sectionId, [...sectionIds]), sql`${sections.summary} is not null`)),
      }),
      ...(trackedKeys.length && { results: learnerStateRead(db, workspaceId, trackedKeys) }),
      turns: db
        .select({ n: sql<number>`count(*)::int` })
        .from(tutorMessages)
        .where(and(eq(tutorMessages.sessionId, sessionId), eq(tutorMessages.role, 'student'))),
    }),
  ]);
  // A topic no reading teaches is not taught by the syllabus that names it either.
  const found = uncovered ? withoutSyllabus(retrieved, syllabi) : retrieved;
  const needs = known.needs ?? [];
  const state = trackedKeys.length ? learnerStateFrom(known.results ?? [], trackedKeys, timezone) : [];
  const sessionTurns = known.turns;
  const required = needs.filter(n => !sectionIds.has(n.id)).slice(0, PREREQUISITES);
  const foundations = required.length
    ? await learnerState(
        db,
        workspaceId,
        required.map(r => ({ materialId: r.materialId, key: r.key })),
        timezone,
      )
    : [];
  const digest: string[] = [];
  let used = 0;
  for (const s of inScope) {
    const line = `${s.heading || s.title}: ${s.summary ?? ''}`.trim();
    if (used + line.length > DIGEST_CHARS) break;
    digest.push(line);
    used += line.length;
  }
  const attempts = state.reduce((n, s) => n + s.attempts, 0),
    misses = state.reduce((n, s) => n + s.misses, 0);
  const same = (s: SectionState) => (t: { materialId: string; key: string }) =>
    t.materialId === s.materialId && t.key === s.key;
  const heading = (s: SectionState) => {
    const t = tracked.find(same(s));
    return t ? t.heading || t.title : (required.find(same(s))?.heading ?? '');
  };
  const today = localISO(new Date(), timezone);
  const learner = learnerLine(state, foundations, heading, today);
  const stage = nextStage(
    session.stage,
    stageFrom({ studentTurns: Math.max(0, (sessionTurns[0]?.n ?? 1) - 1), attempts, misses, ended: false }),
  );
  const input: TutorInput = {
    language,
    courseName: row.course ?? '',
    scope: scopeRow ? { name: scopeRow.name, digest } : null,
    prerequisites: required.map(r => ({
      heading: r.heading,
      summary: r.summary!.slice(0, 300),
      material: list.find(s => s.id === r.id)?.title ?? '',
    })),
    focusLabel: session.title,
    notes: row.notes,
    anchor: found.passages.filter(p => p.focus),
    review: session.review,
    check,
    olderSummary: session.historySummary,
    history,
    passages: found.passages.filter(p => !p.focus),
    evidence: { verdict: found.verdict, missing: found.missing, outsideScope: found.outsideScope },
    learner,
    stage,
    action: saved.action,
    message: saved.text,
    ...(replyIn ? { replyIn } : {}),
    // A scope no current section belongs to, such as a topic from a syllabus with no reading yet.
    uncovered,
    today,
    locate,
    ids: {
      sessionId,
      courseId: session.courseId,
      topicId: scopeRow?.kind === 'topic' ? scopeRow.topicId : null,
      sectionIds: [...sectionIds],
      timezone,
    },
    sections: list.map(s => ({
      id: s.id,
      versionId: s.versionId,
      ref: { materialId: s.materialId, key: s.key },
      heading: s.heading || s.title,
      material: s.title,
      summary: s.summary,
    })),
    effects: { passages: [], check: null, next: null, done: [] },
  };
  return { input, session, found };
}

/** A retrieval without passages from the course's syllabus. With nothing left, the materials do not cover the message. */
function withoutSyllabus(found: Retrieval, syllabi: string[]): Retrieval {
  if (!syllabi.length) return found;
  const passages = found.passages.filter(p => !syllabi.includes(p.materialId));
  if (passages.length === found.passages.length) return found;
  return passages.some(p => !p.focus) || found.verdict === 'conversational'
    ? { ...found, passages }
    : { ...found, passages, verdict: 'absent', missing: [] };
}

/* ── Checks from the bank ────────────────────────────────────────────────── */

/** Formats code marks. Flashcards and self-checks are marked by the student, so the tutor does not pose them. */
const CHECK_FORMATS: QuestionFormat[] = ['multiple-choice', 'cloze', 'numeric', 'matching', 'ordering'];
/** How much more often a section is asked about, by mastery. Shaky sections first, secure ones rarely. */
const PICK: Record<MasteryLevel, number> = { shaky: 3, 'not-checked': 1.5, learning: 1, secure: 0.4 };
const CHECK_TEXT =
  'Try this question from your bank. Check your answer when you are ready, and I can go through anything you missed.';
/** Tutor replies read for a question just worked through, so the next check asks something new. */
const WORKED_TURNS = 3;
/** The numbers in a text, such as the 1 in "1 elasticity (dimensionless)". */
const numbersIn = (text: string) => text.match(/\d+(?:\.\d+)?/g) ?? [];
/**
 * Whether the tutor's recent replies took a question's case and gave its answer, as a worked example
 * does. An answer with numbers is given when the replies state each of them.
 */
function workedThrough(q: Parameters<typeof answerKey>[0], said: string) {
  if (!said || support(q.prompt, said) < 0.5) return false;
  const key = answerKey(q),
    numbers = numbersIn(key);
  const states = (n: string) => new RegExp(String.raw`(^|[^\d.])${n.replace('.', '\\.')}(?!\d|\.\d)`).test(said);
  return revealsAnswer(said, key) || (numbers.length > 0 && numbers.every(states));
}

const sourceSections = <S extends { versionId: string; blockIds: string[] }>(
  list: S[],
  source: { versionId: string; blockIds: string[] } | null,
) =>
  source
    ? list.filter(s => s.versionId === source.versionId && s.blockIds.some(id => source.blockIds.includes(id)))
    : [];

/**
 * Pose one question from the student's bank on what the session is about, weighted toward sections
 * they have missed lately. It joins the session's check run, made on the first one, so the answer is
 * saved and marked like any practice answer and counts in learner state. Code only. Returns null
 * when the bank has nothing for the session.
 */
export async function poseCheck(
  db: SocketDb,
  workspaceId: string,
  sessionId: string,
  op: { id: string },
  focus?: SectionRef,
) {
  return transaction(db, async tx => {
    const posed = await addCheck(tx, workspaceId, sessionId, op.id, focus);
    if (!posed) return null;
    const [session] = await tx.select().from(tutorSessions).where(eq(tutorSessions.id, sessionId));
    const owned = { workspaceId, courseId: session!.courseId };
    const [last] = await tx
      .select({ ordinal: tutorMessages.ordinal })
      .from(tutorMessages)
      .where(eq(tutorMessages.sessionId, sessionId))
      .orderBy(desc(tutorMessages.ordinal))
      .limit(1);
    const messageId = crypto.randomUUID();
    await tx.insert(tutorMessages).values({
      id: messageId,
      ...owned,
      sessionId,
      ordinal: (last?.ordinal ?? -1) + 1,
      role: 'tutor',
      state: 'complete',
      text: CHECK_TEXT,
      operationId: crypto.randomUUID(),
      provenance: {
        model: 'none',
        stage: session!.stage,
        citations: [],
        droppedCitations: 0,
        check: { runId: posed.runId, itemId: posed.itemId },
      },
    });
    await tx
      .update(tutorMessages)
      .set({ state: 'complete', failure: null })
      .where(
        and(
          eq(tutorMessages.workspaceId, workspaceId),
          eq(tutorMessages.operationId, op.id),
          eq(tutorMessages.role, 'student'),
        ),
      );
    await tx
      .update(aiOperations)
      .set({ state: 'complete', model: null, result: { sessionId, messageId }, reason: null, updatedAt: new Date() })
      .where(eq(aiOperations.id, op.id));
    return { messageId, text: CHECK_TEXT };
  });
}

/**
 * Add one question from the bank to the session's check run, made on the first one, and return
 * it. The message that shows it is the caller's: a code-written one, or the tutor's reply when the
 * tutor posed it. Null when the bank has nothing for the session.
 */
export async function addCheck(
  tx: Transaction,
  workspaceId: string,
  sessionId: string,
  fingerprint: string,
  focus?: SectionRef,
): Promise<Posed | null> {
  const [locked] = await tx
    .select({
      session: tutorSessions,
      timezone: sql<
        string | null
      >`(select p.timezone from ${preferences} p where p.workspace_id = tutor_sessions.workspace_id)`,
    })
    .from(tutorSessions)
    .where(and(eq(tutorSessions.workspaceId, workspaceId), eq(tutorSessions.id, sessionId)))
    .for('update', { of: tutorSessions });
  if (!locked) throw notFound();
  const { session } = locked,
    timezone = locked.timezone ?? 'UTC';
  const owned = { workspaceId, courseId: session.courseId };
  let weighted = await sessionSections(tx, session);
  if (!weighted.length) return null;
  const state = await learnerState(
    tx,
    workspaceId,
    weighted.map(w => ({ materialId: w.section.materialId, key: w.section.key })),
    timezone,
  );
  const today = localISO(new Date(), timezone);
  // A question asked on one section, such as straight after explaining it, comes from that section when the bank has one.
  weighted = weighted.map((w, i) => {
    const m = state[i]!.mastery;
    return {
      ...w,
      weight:
        w.weight *
        PICK[m.level] *
        (isDue(m, today) ? 2 : 1) *
        (focus && w.section.materialId === focus.materialId && w.section.key === focus.key ? 50 : 1),
    };
  });
  const [run] = session.checkRunId
    ? await tx.select().from(learningRuns).where(eq(learningRuns.id, session.checkRunId))
    : [];
  const [posed, recent] = await Promise.all([
    run
      ? tx.select({ questionId: setItems.questionId }).from(setItems).where(eq(setItems.setId, run.setId))
      : Promise.resolve([]),
    tx
      .select({ text: tutorMessages.text })
      .from(tutorMessages)
      .where(and(eq(tutorMessages.sessionId, sessionId), eq(tutorMessages.role, 'tutor')))
      .orderBy(desc(tutorMessages.ordinal))
      .limit(WORKED_TURNS),
  ]);
  // A few slots spread across formats, so one format the bank lacks does not leave nothing to ask.
  const { items } = await draw(
    tx,
    owned,
    weighted,
    CHECK_FORMATS,
    3,
    'mixed',
    posed.map(p => p.questionId),
  );
  // A question the tutor has just worked through, such as the example it explained, checks nothing.
  const said = recent.map(r => r.text).join('\n');
  const item = items.find(q => !workedThrough(q, said));
  if (!item) return null;
  const runId = run?.id ?? crypto.randomUUID(),
    setId = run?.setId ?? crypto.randomUUID();
  if (!run) {
    const title = `Tutor questions: ${session.title}`.slice(0, 200);
    await tx.insert(learningSets).values({
      id: setId,
      ...owned,
      name: title,
      fingerprint,
      purpose: 'tutor',
      feedback: 'immediate',
      hintsAllowed: true,
    });
    await tx.insert(learningRuns).values({ id: runId, ...owned, setId, title, scopeId: session.scopeId });
  }
  const itemId = crypto.randomUUID();
  await tx.insert(setItems).values({ id: itemId, ...owned, setId, questionId: item.id, position: posed.length });
  await tx
    .update(tutorSessions)
    .set({ revision: session.revision + 1, checkRunId: runId, updatedAt: new Date() })
    .where(eq(tutorSessions.id, sessionId));
  return { runId, itemId, prompt: item.prompt, key: answerKey(item), hint: hintFor(item) };
}

/**
 * What the student has shown on the session's sections and the foundations they build on, for the
 * tutor to read. Levels and names only. Null when nothing has been marked yet.
 */
export function learnerLine(
  state: SectionState[],
  foundations: SectionState[],
  heading: (s: SectionState) => string,
  today: string,
) {
  const named = (list: SectionState[]) =>
    list
      .slice(0, 2)
      .map(s => `"${heading(s).slice(0, 80)}"`)
      .join(' and ');
  const at = (level: MasteryLevel) => state.filter(s => s.mastery.level === level);
  const weak = foundations.filter(f => f.mastery.level === 'shaky' || f.mastery.level === 'not-checked');
  if (state.every(s => s.mastery.level === 'not-checked') && !foundations.some(f => f.mastery.level === 'shaky'))
    return null;
  const due = state.filter(s => isDue(s.mastery, today));
  const missed = state
    .flatMap(s => s.recentMisses)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 2);
  return [
    `Of ${state.length} sections here, ${at('secure').length} secure, ${at('learning').length} learning, ${at('shaky').length} shaky and ${at('not-checked').length} not checked yet.`,
    at('shaky').length ? `Shaky: ${named(at('shaky'))}.` : '',
    due.length ? `Due for review: ${named(due)}.` : '',
    missed.length ? `Recently missed: ${missed.map(m => `"${m.prompt.slice(0, 160)}"`).join(' and ')}.` : '',
    weak.length
      ? `It builds on ${named(weak)}, which the student has ${weak.every(f => f.mastery.level === 'not-checked') ? 'not been checked on' : 'not yet answered reliably'}.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The last bank question posed in the recent turns, and its marked result once checked. */
/** What a session is about: its scope's sections, or the section it started from, with their weights. */
export async function sessionSections(
  db: ReadDb | SocketDb | Transaction,
  session: {
    workspaceId: string;
    courseId: string;
    scopeId: string | null;
    source: { versionId: string; blockIds: string[] } | null;
  },
  scopeRow?: typeof scopes.$inferSelect,
): Promise<Weighted[]> {
  if (session.scopeId) return (await scopeSections(db, session.workspaceId, session.scopeId, scopeRow)).sections;
  return sourceSections(
    await courseSections(db, { workspaceId: session.workspaceId, courseId: session.courseId }),
    session.source,
  ).map(section => ({ section, weight: 1 }));
}

export async function latestCheck(
  db: ReadDb | SocketDb | Transaction,
  sessionId: string,
  newest: number,
): Promise<TutorInput['check']> {
  const [message] = await db
    .select({ ordinal: tutorMessages.ordinal, provenance: tutorMessages.provenance })
    .from(tutorMessages)
    .where(and(eq(tutorMessages.sessionId, sessionId), sql`${tutorMessages.provenance} ? 'check'`))
    .orderBy(desc(tutorMessages.ordinal))
    .limit(1);
  const check = message?.provenance?.check;
  if (!check || newest - message.ordinal > RECENT_TURNS) return null;
  const [row] = await db
    .select({
      question: bankItems.content,
      response: runAnswers.response,
      checked: runAnswers.checked,
      hinted: runAnswers.hinted,
    })
    .from(setItems)
    .innerJoin(bankItems, eq(bankItems.id, setItems.questionId))
    .leftJoin(runAnswers, and(eq(runAnswers.runId, check.runId), eq(runAnswers.itemId, setItems.id)))
    .where(eq(setItems.id, check.itemId));
  if (!row) return null;
  const q = row.question;
  const source = q.source ?? null;
  if (!row.checked) return { prompt: q.prompt, key: answerKey(q), hint: hintFor(q), source, result: null };
  const marked = toQuestionAttempt(q, row.response ?? { kind: 'none' }, !!row.hinted);
  return {
    prompt: q.prompt,
    key: answerKey(q),
    hint: null,
    source,
    result: {
      response: responseText(marked.response, q),
      marksAwarded: marked.marksAwarded,
      marksAvailable: marked.marksAvailable,
      explanation: q.explanation,
    },
  };
}

/** What a reply's tools did, whether it taught a topic no reading covers, and whether it answers where something is. */
type Turn = { effects: TurnEffects; uncovered: boolean; locate: boolean };

/** Sources shown with a reply that cited none, when retrieval found the question covered, so the student still sees where material came from. */
const ATTACHED_SOURCES = 3;

/** `cancelled` was stopped by the student and `interrupted` was cut off. Both keep what arrived. */
async function publish(
  db: SocketDb,
  workspaceId: string,
  session: typeof tutorSessions.$inferSelect,
  op: { id: string },
  raw: string,
  passages: Passage[],
  verdict: Verdict,
  model: string | null,
  callId: string | null,
  state: 'complete' | 'cancelled' | 'interrupted',
  stage: TutorStage,
  turn?: Turn,
) {
  return transaction(db, async tx => {
    const [current] = await tx.select().from(tutorSessions).where(eq(tutorSessions.id, session.id)).for('update');
    if (!current) throw notFound();
    // Grounding comes from the retrieval verdict and the checked citations, never from the model.
    // A reply in another language than its passages, such as Arabic about English slides, is checked as a translation.
    const crossLanguage =
      passages.length > 0 &&
      detectLanguage(raw) !==
        detectLanguage(
          passages
            .map(p => p.text)
            .join(' ')
            .slice(0, 3000),
        );
    // A where-is-it reply names the section and the material it is in, so a sentence that does is
    // checked against both as well as the passage's own text.
    const checked = finishTutorText(
      raw,
      turn?.locate ? passages.map(p => ({ id: p.id, text: `${p.materialTitle}\n${p.heading}\n${p.text}` })) : passages,
      verdict,
      crossLanguage,
    );
    // A topic no reading teaches is explained from general knowledge on purpose, and labelled so.
    if (turn?.uncovered && checked.grounding === 'insufficient') checked.grounding = 'general';
    if (!checked.text) throw new ApiError(502, 'ai_invalid', 'No readable tutor reply was returned.');
    const cite = (p: Passage) => ({ materialId: p.materialId, versionId: p.versionId, blockIds: p.blockIds });
    // Only when retrieval found the question covered, and only passages from what the student is
    // working on. A partial verdict means the passages may not answer the question, so none are shown.
    const attached =
      !checked.citations.length && verdict === 'sufficient'
        ? passages.filter(p => !p.earlier && p.inScope && !p.otherCourse).slice(0, ATTACHED_SOURCES)
        : [];
    // The reply goes beyond the scope only when a passage it cites lies outside it. Retrieval may have
    // found such passages, but a reply that cites only the scope's own sections stays inside it.
    const cited = checked.citations.map(id => passages.find(p => p.id === id)!);
    const outsideScope = cited.some(p => !p.focus && !p.inScope);
    // A where-is-it question gets a link to the section that answers it: the first one the reply cites,
    // or the first passage found when the reply cites none and retrieval found the subject covered.
    const located = turn?.locate
      ? (cited.find(p => !p.earlier) ??
        (verdict === 'sufficient' ? passages.find(p => !p.earlier && !p.focus && !p.otherCourse) : undefined))
      : undefined;
    const provenance: TutorMessageProvenance = {
      model: model ?? 'none',
      stage,
      ...(checked.grounding ? { grounding: checked.grounding } : {}),
      droppedCitations: checked.dropped + checked.unsupported,
      ...(outsideScope ? { outsideScope } : {}),
      citations: [...cited, ...attached].map(cite),
      ...(attached.length ? { attachedSources: attached.length } : {}),
      ...(turn?.effects.check ? { check: { runId: turn.effects.check.runId, itemId: turn.effects.check.itemId } } : {}),
      ...(turn?.effects.next ? { next: turn.effects.next } : {}),
      ...(turn?.effects.done.length ? { done: turn.effects.done } : {}),
      ...(turn?.uncovered ? { uncovered: true as const } : {}),
      ...(located ? { read: { heading: located.heading || located.materialTitle, ...cite(located) } } : {}),
    };
    const [last] = await tx
      .select({ ordinal: tutorMessages.ordinal })
      .from(tutorMessages)
      .where(eq(tutorMessages.sessionId, session.id))
      .orderBy(desc(tutorMessages.ordinal))
      .limit(1);
    const id = crypto.randomUUID();
    const text = checked.text.replace(
      /\[\[([^\]\s]{1,200})\]\]/g,
      (_m, cited: string) => `[[${checked.citations.indexOf(cited) + 1}]]`,
    );
    await tx.insert(tutorMessages).values({
      id,
      workspaceId,
      courseId: session.courseId,
      sessionId: session.id,
      ordinal: (last?.ordinal ?? -1) + 1,
      role: 'tutor',
      state,
      text,
      operationId: callId ?? crypto.randomUUID(),
      provenance,
    });
    await tx
      .update(tutorMessages)
      .set({ state: 'complete', failure: null })
      .where(
        and(
          eq(tutorMessages.workspaceId, workspaceId),
          eq(tutorMessages.operationId, op.id),
          eq(tutorMessages.role, 'student'),
        ),
      );
    // The stage comes from marked answers, so the session records where this turn found the student.
    await tx
      .update(tutorSessions)
      .set({ revision: current.revision + 1, stage, updatedAt: new Date() })
      .where(eq(tutorSessions.id, session.id));
    await tx
      .update(aiOperations)
      .set({
        state: state === 'complete' ? 'complete' : state === 'cancelled' ? 'cancelled' : 'uncertain',
        model,
        result: { sessionId: session.id, messageId: id },
        reason: null,
        updatedAt: new Date(),
      })
      .where(eq(aiOperations.id, op.id));
    return id;
  });
}

/** The language of the material a session started from. Topic sessions follow the course's first ready version. */
async function sessionLanguage(db: SocketDb, session: typeof tutorSessions.$inferSelect): Promise<Language> {
  const [row] = await db
    .select({ language: materialVersions.language })
    .from(materialVersions)
    .where(
      session.source
        ? eq(materialVersions.id, session.source.versionId)
        : and(eq(materialVersions.workspaceId, session.workspaceId), eq(materialVersions.courseId, session.courseId)),
    )
    .limit(1);
  return row?.language ?? 'en';
}

/** Fold turns older than the recent window into the session's summary. */
async function summariseOlder(env: BackendBindings, workspaceId: string, sessionId: string) {
  const connection = socketDb(databaseUrl(env));
  try {
    const db = connection.db;
    const [session] = await db
      .select()
      .from(tutorSessions)
      .where(and(eq(tutorSessions.workspaceId, workspaceId), eq(tutorSessions.id, sessionId)));
    if (!session) return;
    const rows = await db
      .select({ ordinal: tutorMessages.ordinal, role: tutorMessages.role, text: tutorMessages.text })
      .from(tutorMessages)
      .where(and(eq(tutorMessages.sessionId, sessionId), gt(tutorMessages.ordinal, session.summarisedThrough)))
      .orderBy(asc(tutorMessages.ordinal));
    const older = rows.slice(0, Math.max(0, rows.length - RECENT_TURNS));
    if (older.length < RECENT_TURNS) return;
    const language = await sessionLanguage(db, session);
    const served = await run(env, { db, workspaceId }, summaryTask, {
      language,
      prior: session.historySummary,
      turns: older.map(t => ({ role: t.role, text: t.text.slice(0, 1500) })),
    });
    await db
      .update(tutorSessions)
      .set({ historySummary: served.value.slice(0, 1200), summarisedThrough: older.at(-1)!.ordinal })
      .where(and(eq(tutorSessions.id, sessionId), eq(tutorSessions.summarisedThrough, session.summarisedThrough)));
  } finally {
    await connection.close();
  }
}

/**
 * Replies whose Worker went away. A reply never started is failed so the question can be sent
 * again. One that was running keeps whatever was checkpointed as an interrupted reply, and is
 * left uncertain because its call may have been charged. Nothing is sent to a model again.
 */
export async function recoverReplies(
  db: SocketDb | Transaction,
  scope: { workspaceId: string; sessionId: string } | null,
) {
  const stale = await db
    .select()
    .from(aiOperations)
    .where(
      and(
        eq(aiOperations.task, 'tutor'),
        scope
          ? and(eq(aiOperations.workspaceId, scope.workspaceId), eq(aiOperations.targetId, scope.sessionId))
          : undefined,
        sql`((${aiOperations.state} = 'queued' and ${aiOperations.updatedAt} < now() - interval '10 minutes') or (${aiOperations.state} = 'running' and ${aiOperations.updatedAt} < now() - interval '3 minutes'))`,
      ),
    )
    .limit(20);
  for (const op of stale) {
    const student = and(
      eq(tutorMessages.workspaceId, op.workspaceId),
      eq(tutorMessages.operationId, op.id),
      eq(tutorMessages.role, 'student'),
    );
    if (op.state === 'queued') {
      const reason = 'The reply never started. Send the question again.';
      await db
        .update(aiOperations)
        .set({ state: 'failed', reason, updatedAt: new Date() })
        .where(and(eq(aiOperations.id, op.id), eq(aiOperations.state, 'queued')));
      await db.update(tutorMessages).set({ state: 'failed', failure: reason }).where(student);
      continue;
    }
    const [call] = await db
      .select({ id: aiCalls.id, model: aiCalls.model, partial: aiCalls.partial })
      .from(aiCalls)
      .where(eq(aiCalls.operationId, op.id))
      .orderBy(desc(aiCalls.createdAt))
      .limit(1);
    const [claimed] = await db
      .update(aiOperations)
      .set({
        state: call ? 'uncertain' : 'failed',
        reason: 'The reply stopped partway and was not sent again.',
        updatedAt: new Date(),
      })
      .where(and(eq(aiOperations.id, op.id), eq(aiOperations.state, 'running')))
      .returning({ id: aiOperations.id });
    if (!claimed) continue;
    if (call?.partial.trim()) {
      const [last] = await db
        .select({ ordinal: tutorMessages.ordinal })
        .from(tutorMessages)
        .where(eq(tutorMessages.sessionId, op.targetId))
        .orderBy(desc(tutorMessages.ordinal))
        .limit(1);
      await db
        .insert(tutorMessages)
        .values({
          id: crypto.randomUUID(),
          workspaceId: op.workspaceId,
          courseId: op.courseId,
          sessionId: op.targetId,
          ordinal: (last?.ordinal ?? -1) + 1,
          role: 'tutor',
          state: 'interrupted',
          text: finishTutorText(call.partial, [], 'conversational').text.replace(/\[\[[^\]]*\]\]/g, ''),
          operationId: call.id,
          provenance: { model: call.model, stage: 'orient', citations: [], droppedCitations: 0 },
        })
        .onConflictDoNothing();
      await db.update(tutorMessages).set({ state: 'complete', failure: null }).where(student);
    } else
      await db
        .update(tutorMessages)
        .set({ state: 'failed', failure: 'The reply stopped before any text arrived. It was not sent again.' })
        .where(student);
  }
  return stale.length;
}

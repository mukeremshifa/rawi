import type { ActivityType, AssessmentType, StudyMaterial, SessionActivity, StudyTopic } from './types';

/** Material whose current version converted to readable blocks. */
export function isUsableMaterial(material: StudyMaterial): boolean {
  return !material.archived && material.readable;
}

/** Usable materials in this course with a section linked to the topic. */
export function materialsForTopic(topic: StudyTopic, materials: StudyMaterial[]): StudyMaterial[] {
  return materials.filter(m => m.courseId === topic.courseId && isUsableMaterial(m) && m.topicIds.includes(topic.id));
}

/**
 * What can actually be done with a topic, given the content that exists.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * Whether a topic has *any* question behind it is not the same as "can the
 * student do the thing about to be suggested". A flashcard round for a topic
 * with no definitions would be an entry with no action behind it.
 *
 * The tutor teaches from the course when there is readable material that
 * relates to the topic, and a placeholder for a file Rawi could not read does
 * not count. A topic no reading covers yet, such as one read from a syllabus
 * alone, it teaches from general knowledge and marks the reply as not from the
 * student's materials, so the tutor is always possible. Reading and practice
 * still need the material.
 *
 * So capability is computed per topic, per activity, from the content that is
 * actually there, and the planners choose from what comes back rather than
 * from a single boolean. When nothing is possible the caller is expected to
 * say so and offer setup, which is the honest version of a dead end.
 *
 * ── Why this is a shared module ───────────────────────────────────────────
 *
 * Home, the course overview, the weekly planner and the check-in all make
 * recommendations, and the brief asks that they agree. One module read by all
 * of them is the only way that holds as any of them changes.
 */

export interface TopicCapabilities {
  /** The tutor can teach it: from the readable material when `read`, from general knowledge otherwise. */
  tutor: boolean;
  /** A readable material in this course is linked to the topic. */
  read: boolean;
  /** Practice activities possible now. Questions are made from readable material on demand. */
  activities: ActivityType[];
  /** Any question can be practised. */
  anyQuestion: boolean;
}

const ALL_ACTIVITIES: ActivityType[] = ['quiz', 'flashcards', 'self-check'];

/**
 * What is possible for one topic. Questions are drawn or made from the topic's readable material
 * when practice starts, so readable material is what makes practice possible. `materials` should
 * already be this topic's course.
 */
export function topicCapabilities(topic: StudyTopic, materials: StudyMaterial[]): TopicCapabilities {
  const readable = materialsForTopic(topic, materials).length > 0;
  return { tutor: true, read: readable, activities: readable ? ALL_ACTIVITIES : [], anyQuestion: readable };
}

/** Said of a tutor session on a topic no reading covers, so the student knows where its teaching comes from. */
export const GENERAL_TUTOR_NOTE =
  ' No reading covers this topic yet, so the tutor teaches it from general knowledge, marked as not from your materials. Add the reading to learn it from your course.';

/**
 * Whether a timed paper can rehearse an assessment. An essay or a presentation is not a paper of
 * questions: it is prepared in its own steps. A paper is drawn from the course's readable sections,
 * from the assessment's topics when it names them, so without those there is nothing to sit.
 */
export function canRehearse(
  assessment: { courseId: string; type: AssessmentType; topicIds: string[] },
  materials: StudyMaterial[],
): boolean {
  if (assessment.type === 'essay' || assessment.type === 'presentation') return false;
  return materials.some(
    m =>
      m.courseId === assessment.courseId &&
      isUsableMaterial(m) &&
      (!assessment.topicIds.length || m.topicIds.some(t => assessment.topicIds.includes(t))),
  );
}

/**
 * The best activity for a topic, given what exists and what is wanted.
 *
 * `preferred` is what the ranking rules would choose in an ideal world. This
 * returns that when it is possible, and otherwise the nearest thing that is,
 * in a deliberate order: teaching before testing when the topic is new,
 * testing before reading when it is not. `null` means nothing is possible and
 * the caller must say so rather than inventing a task.
 */
export function bestActivity(preferred: SessionActivity, capabilities: TopicCapabilities): SessionActivity | null {
  const possible = (activity: SessionActivity): boolean => {
    switch (activity) {
      case 'tutor':
        return capabilities.tutor;
      case 'read':
        return capabilities.read;
      case 'flashcards':
        return capabilities.activities.includes('flashcards');
      case 'practice':
        return capabilities.activities.length > 0;
      case 'review':
        return capabilities.activities.length > 0;
      default:
        return false;
    }
  };

  if (possible(preferred)) return preferred;

  /* The fallback order depends on what was wanted. A topic the student has
     never met is better read than tested, and one they have worked on is
     better tested than re-read. */
  const order: SessionActivity[] =
    preferred === 'tutor'
      ? ['read', 'practice', 'flashcards']
      : preferred === 'flashcards'
        ? ['practice', 'read', 'tutor']
        : ['practice', 'flashcards', 'read', 'tutor'];

  return order.find(possible) ?? null;
}

/**
 * A short phrase naming why the preferred activity was not available.
 *
 * Used in the reason a suggestion carries, so a student who wonders why they
 * are being sent to a reading rather than the tutor gets the actual answer.
 */
export function substitutionNote(preferred: SessionActivity, chosen: SessionActivity): string {
  if (preferred === chosen) return '';
  if (preferred === 'tutor') {
    return ' There is no readable material for the tutor to teach this topic from, so this is the next best thing available.';
  }
  if (preferred === 'flashcards') {
    return ' There are no flashcards for this topic, so this uses the question formats that do exist.';
  }
  return ' This is what the content behind this topic supports.';
}

/** Why nothing could be suggested for a topic, as a sentence. */
export const NO_CONTENT_REASON =
  'There is no readable material or question behind this topic yet, so there is nothing to study it with. Add a reading or link this topic to material first.';

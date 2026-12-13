import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { LearningRun } from '@shared/contracts/learning';
import type { ScopeView } from '@shared/contracts/outline';
import { ACTIVITY_FORMATS } from '@shared/domain/question-selection';

import { useAccount } from '@/lib/account';
import { errorMessage, request } from '@/lib/api';
import { topicPath } from '@/features/study/plan';

/** Questions in a topic's practice run. Short, so a topic is a sitting, not a session. */
export const TOPIC_QUESTIONS = 6;
/** Questions in one section's practice run. A section is smaller than a topic. */
export const SECTION_QUESTIONS = 5;

type ScopeBody = { kind: 'topic'; topicId: string } | { kind: 'section'; materialId: string; key: string };

/**
 * Practise a scope now: a short quiz from the bank, unseen questions first, that returns to the
 * page it started from when it ends. The ids survive a failed attempt at the same scope, so a
 * retry never starts a second run. A failed start resolves to its message.
 */
export function useScopePractice(courseId: string) {
  const { user } = useAccount();
  const navigate = useNavigate();
  const pending = useRef<{ scope: string; operationId: string; runId: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const start = async (body: ScopeBody, count: number, from: string) => {
    setStarting(true);
    setError('');
    const key = JSON.stringify(body);
    if (pending.current?.scope !== key)
      pending.current = { scope: key, operationId: crypto.randomUUID(), runId: crypto.randomUUID() };
    const { operationId, runId } = pending.current;
    try {
      const scope = await request<ScopeView>(`/v1/courses/${courseId}/scopes`, user.id, body, 'POST');
      const run = await request<LearningRun>(
        `/v1/courses/${courseId}/practice`,
        user.id,
        { operationId, runId, scopeId: scope.id, formats: ACTIVITY_FORMATS.quiz, count },
        'POST',
      );
      pending.current = null;
      navigate(`/runs/${run.id}?from=${encodeURIComponent(from)}`);
      return null;
    } catch (e) {
      const message = errorMessage(e);
      setError(message);
      setStarting(false);
      return message;
    }
  };
  return { start, starting, error };
}

/** Practise one topic, returning to the topic page. */
export function useTopicPractice(courseId: string, topicId: string) {
  const practice = useScopePractice(courseId);
  return {
    ...practice,
    start: () => practice.start({ kind: 'topic', topicId }, TOPIC_QUESTIONS, topicPath(courseId, topicId)),
  };
}

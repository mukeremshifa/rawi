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

/**
 * Practise one topic: a short quiz from the bank, unseen questions first, that returns to the
 * topic page when it ends. The ids survive a failed attempt, so a retry never starts a second run.
 */
export function useTopicPractice(courseId: string, topicId: string) {
  const { user } = useAccount();
  const navigate = useNavigate();
  const pending = useRef<{ operationId: string; runId: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const start = async () => {
    setStarting(true);
    setError('');
    try {
      const scope = await request<ScopeView>(
        `/v1/courses/${courseId}/scopes`,
        user.id,
        { kind: 'topic', topicId },
        'POST',
      );
      pending.current ??= { operationId: crypto.randomUUID(), runId: crypto.randomUUID() };
      const run = await request<LearningRun>(
        `/v1/courses/${courseId}/practice`,
        user.id,
        { ...pending.current, scopeId: scope.id, formats: ACTIVITY_FORMATS.quiz, count: TOPIC_QUESTIONS },
        'POST',
      );
      pending.current = null;
      navigate(`/runs/${run.id}?from=${encodeURIComponent(topicPath(courseId, topicId))}`);
    } catch (e) {
      setError(errorMessage(e));
      setStarting(false);
    }
  };
  return { start, starting, error };
}

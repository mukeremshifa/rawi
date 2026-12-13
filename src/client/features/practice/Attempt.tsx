import { useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { BookOpenIcon, MessageSquareIcon, RotateCcwIcon } from 'lucide-react';
import type { LearningAttempt, LearningSet } from '@shared/contracts/learning';

import { RATING_LABEL, formatDate } from '@/components/domain';
import { Page, PageHeader } from '@/components/layout';
import { ErrorState, PageLoading } from '@/components/states';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { QuestionFeedback } from '@/features/practice/QuestionFeedback';
import { returnName, returnPath } from '@/features/study/plan';
import { useApi, useSave } from '@/lib/data';
import { keys } from '@/lib/query';
import { usePageMeta } from '@/lib/shell';

type AttemptDetail = LearningAttempt;
type Filter = 'all' | 'missed';

const missedOf = (q: AttemptDetail['questions'][number]) =>
  ['incorrect', 'partial', 'skipped'].includes(q.result.outcome) ||
  (q.result.response.kind === 'self-rating' && ['again', 'hard'].includes(q.result.response.rating));

/** Attempt review: the score first, then each question with its outcome and feedback. */
export function AttemptReview() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const data = useApi<AttemptDetail>(`/v1/attempts/${id}`);
  const save = useSave();
  const setId = useRef(crypto.randomUUID());
  const [filter, setFilter] = useState<Filter>('all');
  usePageMeta({
    courseId: data.data?.courseId,
    crumbs: data.data
      ? [
          data.data.exam
            ? { label: 'Exams', to: `/course/${data.data.courseId}/exams` }
            : { label: 'Practice', to: `/course/${data.data.courseId}/practice` },
          { label: data.data.title },
        ]
      : undefined,
  });
  if (data.isPending)
    return (
      <Page width="narrow">
        <PageLoading label="Loading results" />
      </Page>
    );
  if (data.error)
    return (
      <Page width="narrow">
        <ErrorState error={data.error} onRetry={() => void data.refetch()} />
      </Page>
    );
  const a = data.data;
  const topicBack = returnPath(params.get('from'), a.courseId);
  const missed = a.questions.filter(missedOf).slice(0, 50);
  const shown = a.questions.map((q, n) => ({ ...q, n })).filter(q => filter === 'all' || missedOf(q));
  const practiseMissed = () =>
    save.run<LearningSet>(
      {
        path: `/v1/courses/${a.courseId}/sets`,
        body: {
          id: setId.current,
          name: `Review: ${a.title}`.slice(0, 200),
          questionIds: missed.map(q => q.question.id),
          feedback: 'immediate',
          hintsAllowed: true,
          remediatesAttemptId: a.id,
        },
      },
      {
        id: 'remediate',
        invalidate: [keys.course(a.courseId).sets],
        onSuccess: saved => navigate(`/sets/${saved.id}`),
      },
    );
  return (
    <Page width="narrow">
      <PageHeader
        title={
          <span className="flex flex-col gap-1">
            <span className="text-muted-foreground text-sm font-normal tracking-normal">
              {a.exam ? 'Exam rehearsal' : 'Practice'} · {formatDate(a.completedAt)}
              {a.finish === 'expired' ? ' · Ended when time ran out' : ''}
            </span>
            {a.title}
          </span>
        }
      />
      <div className="-mt-gutter flex flex-wrap items-center justify-between gap-x-gutter gap-y-snug border-y py-base">
        <div className="flex flex-wrap items-baseline gap-x-gutter gap-y-1">
          <span className="flex items-baseline gap-tight">
            <span className="tabular text-2xl font-semibold tracking-tight">
              {a.marksAvailable ? `${a.marksAwarded} of ${a.marksAvailable}` : '—'}
            </span>
            <span className="text-muted-foreground text-base">marks</span>
          </span>
          <span className="text-muted-foreground tabular text-sm">
            {a.questions.filter(q => q.result.outcome === 'correct').length} of {a.questions.length} correct
          </span>
          <span className="text-muted-foreground tabular text-sm">
            {
              a.questions.filter(
                q =>
                  q.result.response.kind === 'self-rating' ||
                  (q.result.response.kind === 'self-check' && !!q.result.response.mark),
              ).length
            }{' '}
            marked by you
          </span>
        </div>
        {(missed.length > 0 || topicBack) && (
          <div className="flex flex-wrap items-center gap-tight">
            {topicBack && (
              <Button asChild variant={missed.length ? 'secondary' : 'primary'}>
                <Link to={topicBack}>Back to {returnName(topicBack)}</Link>
              </Button>
            )}
            {missed.length > 0 && (
              <Button loading={save.busy} onClick={practiseMissed}>
                <RotateCcwIcon />
                Practise the {missed.length} missed
              </Button>
            )}
          </div>
        )}
      </div>
      {save.error && <FieldError>{save.error}</FieldError>}
      <div className="flex flex-wrap items-center justify-between gap-snug">
        <span className="text-base font-medium">Show questions</span>
        <SegmentedControl
          aria-label="Show questions"
          value={filter}
          onValueChange={setFilter}
          options={[
            { value: 'all', label: `All ${a.questions.length}` },
            { value: 'missed', label: `Missed ${missed.length}` },
          ]}
        />
      </div>
      <ol className="flex flex-col gap-section">
        {shown.map(({ question, result, n }) => (
          <li key={question.id} className="flex flex-col gap-base border-t pt-gutter">
            <div className="flex flex-col gap-1.5">
              <span className="text-muted-foreground tabular text-sm">Question {n + 1}</span>
              <h2 className="font-serif text-lg leading-snug">{question.prompt}</h2>
              {question.format === 'cloze' && question.template && (
                <p className="font-serif text-md leading-relaxed">{question.template}</p>
              )}
            </div>
            {a.flashcardReview?.firstRatings[question.id] && (
              <p className="text-muted-foreground text-sm">
                First pass: {RATING_LABEL[a.flashcardReview.firstRatings[question.id]!.rating]}.
              </p>
            )}
            <QuestionFeedback question={{ ...question, source: undefined }} attempt={result} />
            <div className="flex flex-wrap gap-tight">
              <Button asChild variant="ghost" size="sm">
                <Link
                  to={`/course/${a.courseId}/tutor?attemptId=${a.id}&questionId=${question.id}&topicId=${question.topicId}`}
                >
                  <MessageSquareIcon />
                  Discuss with the tutor
                </Link>
              </Button>
              {question.source && (
                <Button asChild variant="ghost" size="sm">
                  <Link
                    to={`/materials/${question.source.materialId}/versions/${question.source.versionId}#block-${question.source.blockIds[0]}`}
                  >
                    <BookOpenIcon />
                    Read the source
                  </Link>
                </Button>
              )}
            </div>
          </li>
        ))}
        {shown.length === 0 && <p className="text-muted-foreground">No questions in this view.</p>}
      </ol>
    </Page>
  );
}

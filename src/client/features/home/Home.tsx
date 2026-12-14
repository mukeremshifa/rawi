import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRightIcon, CheckCircle2Icon, CheckIcon, CircleIcon, GraduationCapIcon } from 'lucide-react';
import type { TutorDetail } from '@shared/contracts/tutor';
import type { PlannerView } from '../../../server/api-types';

import { ACTIVITY_LABEL, DueLabel, SESSION_STATUS_LABEL, formatRelativeInline } from '@/components/domain';
import { Page, PageHeader, Section } from '@/components/layout';
import { Meter } from '@/components/Meter';
import { ErrorState, PageLoading } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CheckInPrompt, ShortList, courseName, timeOfDay, type ProgressData } from '@/features/progress/parts';
import { useAccount } from '@/lib/account';
import { errorMessage, request } from '@/lib/api';
import { HabitWeek, LearningNow } from '@/features/study/parts';
import { useApi, useSeed } from '@/lib/data';
import { cn } from '@/lib/utils';

/**
 * Study the suggested topic with the tutor: a guided session that opens with a plan from what the
 * student has shown and offers each next step. The id is kept so a retry never makes two sessions.
 */
function GuidedStart({ courseId, topicId }: { courseId: string; topicId: string }) {
  const { user } = useAccount();
  const navigate = useNavigate();
  const seed = useSeed();
  const [id] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const d = await request<TutorDetail>(
        `/v1/courses/${courseId}/tutor`,
        user.id,
        { id, guided: true, topicId },
        'POST',
      );
      seed(`/v1/tutor/${d.session.id}`, d);
      navigate(`/tutor/${d.session.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <>
      {error && (
        <span className="text-danger-text text-sm" title={error}>
          Not started.
        </span>
      )}
      <Button size="lg" variant="secondary" loading={busy} onClick={() => void start()}>
        <GraduationCapIcon />
        {error ? 'Retry' : 'Study with the tutor'}
      </Button>
    </>
  );
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

/** A new workspace's first steps, shown until the learner has started. */
function SetupChecklist({ row }: { row: ProgressData }) {
  const firstCourse = row.courses.find(c => !c.archived);
  const planner = useApi<PlannerView>('/v1/planner');
  const materials = useApi<{ materials: unknown[] }>(
    firstCourse ? `/v1/courses/${firstCourse.id}/materials?limit=1&archived=all` : null,
  );
  const steps = [
    { done: !!firstCourse, title: 'Add a course', detail: 'A name is all it needs.', to: '/courses?new=1' },
    {
      done: row.topics.length > 0 || !!materials.data?.materials.length || !!firstCourse?.syllabusMaterialId,
      title: 'Add your syllabus or a first material',
      detail: 'Rawi works out the course outline from your documents.',
      to: firstCourse ? `/course/${firstCourse.id}` : '/courses?new=1',
    },
    {
      done: !!planner.data?.availability.windows.length,
      title: 'Set your study hours',
      detail: 'So the planner knows when you are free.',
      to: '/planner?availability=1',
    },
  ];
  if (steps.every(s => s.done)) return null;
  const next = steps.find(s => !s.done)!;
  return (
    <Section title="Get set up" description={`${steps.filter(s => s.done).length} of ${steps.length} done`}>
      <ol className="divide-y border-y">
        {steps.map(step => (
          <li key={step.title}>
            <Link
              to={step.to}
              className={cn(
                'hover:bg-surface flex items-center gap-snug py-2.5 outline-none focus-visible:bg-surface',
                step.done && 'text-muted-foreground',
              )}
            >
              {step.done ? (
                <CheckCircle2Icon className="text-success size-4 shrink-0" aria-label="Done" />
              ) : (
                <CircleIcon className="text-border-strong size-4 shrink-0" aria-label="Not done" />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn('text-base', step.done ? 'line-through decoration-1' : 'font-medium')}>
                  {step.title}
                </span>
                {!step.done && <span className="text-muted-foreground text-sm">{step.detail}</span>}
              </span>
              {step === next && <ArrowRightIcon className="text-muted-foreground size-4" aria-hidden />}
            </Link>
          </li>
        ))}
      </ol>
    </Section>
  );
}

/** A date as a small calendar block: the month above the day. */
function DateBlock({ date }: { date: string }) {
  const d = new Date(`${date}T12:00:00`);
  return (
    <span className="flex w-9 shrink-0 flex-col items-center leading-tight" aria-hidden>
      <span className="text-muted-foreground text-xs">{d.toLocaleDateString(undefined, { month: 'short' })}</span>
      <span className="tabular text-md font-semibold">{d.getDate()}</span>
    </span>
  );
}

/** Today's sessions as a short timeline: the time, a mark on the line, then what and how long. */
function TodayTimeline({ row }: { row: ProgressData }) {
  const sessions = [...row.sessions].sort((a, b) => a.startMinutes - b.startMinutes);
  if (!sessions.length) return <p className="text-muted-foreground py-2 text-base">Nothing planned for today.</p>;
  return (
    <ol className="flex flex-col">
      {sessions.map((s, i) => {
        const done = s.status !== 'planned';
        return (
          <li key={s.id}>
            <Link
              to={`/planner?session=${s.id}`}
              className="hover:bg-surface focus-visible:bg-surface group grid grid-cols-[3.25rem_1.25rem_minmax(0,1fr)_auto] items-start gap-x-snug rounded-md px-tight outline-none"
            >
              <span className="text-muted-foreground tabular py-2.5 text-sm">{timeOfDay(s.startMinutes)}</span>
              <span className="relative flex h-full justify-center" aria-hidden>
                <span
                  className={cn(
                    'absolute w-px bg-border',
                    i === 0 ? 'top-4' : 'top-0',
                    i === sessions.length - 1 ? 'h-4' : 'bottom-0',
                  )}
                />
                <span
                  className={cn(
                    'relative mt-3 flex size-4 items-center justify-center rounded-full',
                    done ? 'bg-background border' : 'bg-background',
                  )}
                >
                  {done ? (
                    <CheckIcon className="text-muted-foreground size-2.5" strokeWidth={3} />
                  ) : (
                    <span className="bg-foreground size-2 rounded-full" />
                  )}
                </span>
              </span>
              <span className="flex min-w-0 flex-col py-2">
                <span className={cn('truncate text-base', done ? 'text-muted-foreground' : 'font-medium')}>
                  {s.title}
                </span>
                <span className="text-muted-foreground truncate text-sm">
                  {s.durationMinutes} min · {ACTIVITY_LABEL[s.activity]} · {courseName(row, s.courseId)}
                </span>
              </span>
              <span className="py-2.5">{done && <Badge>{SESSION_STATUS_LABEL[s.status]}</Badge>}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Home: the next thing to do with the study habit and check-in beside it, then today's plan,
 * unfinished practice and other suggestions, with deadlines and the courses in progress beside them.
 */
export function Home() {
  const me = useAccount();
  const data = useApi<ProgressData>('/v1/progress');
  const first = me.user.name.split(/\s+/)[0];
  const hello = `${greeting()}${first ? `, ${first}` : ''}`;
  if (data.isPending)
    return (
      <Page>
        <PageHeader display title={hello} />
        <PageLoading label="Loading your day" />
      </Page>
    );
  if (data.error)
    return (
      <Page>
        <PageHeader display title={hello} />
        <ErrorState error={data.error} onRetry={() => void data.refetch()} />
      </Page>
    );
  const row = data.data;
  const planned = row.sessions.filter(s => s.status === 'planned');
  const next = row.suggestions[0];
  // Today's sessions are listed under Today already, so they are not offered again below it.
  const more = row.suggestions.slice(1).filter(s => !s.sessionId || !row.sessions.some(x => x.id === s.sessionId));
  const started = row.attempts.length > 0;
  const date = new Date(`${row.today}T12:00:00`).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  return (
    <Page>
      <section
        aria-labelledby="home-title"
        className="bg-card grid gap-gutter rounded-xl border p-gutter shadow-raised md:grid-cols-[minmax(0,1fr)_19rem] md:gap-0 md:p-8"
      >
        <div className="flex min-w-0 flex-col gap-gutter md:pr-8">
          <h1 id="home-title" className="text-base">
            <span className="font-serif text-md font-semibold">{hello}</span>
            <span className="text-muted-foreground"> · {date}</span>
          </h1>
          {next ? (
            <div className="flex flex-col gap-snug">
              <span className="text-muted-foreground text-sm">Next up · {courseName(row, next.courseId)}</span>
              <p className="font-serif text-2xl leading-tight font-semibold tracking-tight text-balance">
                {next.title}
              </p>
              <p className="text-muted-foreground max-w-prose text-md">{next.reason}</p>
              <div className="mt-tight flex flex-wrap items-center gap-snug">
                <Button asChild size="lg">
                  <Link to={next.to}>
                    Start
                    <ArrowRightIcon />
                  </Link>
                </Button>
                {next.topicId && next.kind !== 'setup' && (
                  <GuidedStart courseId={next.courseId} topicId={next.topicId} />
                )}
                <span className="text-muted-foreground tabular text-sm whitespace-nowrap">
                  About {next.minutes} min
                </span>
              </div>
            </div>
          ) : (
            <p className="text-muted-foreground max-w-prose text-md">
              Nothing to suggest yet. Add a course and its materials, and the next step shows here.
            </p>
          )}
        </div>
        <div className="flex flex-col gap-gutter border-t pt-gutter md:border-t-0 md:border-l md:pt-0 md:pl-8">
          <HabitWeek streak={row.streak} studiedToday={row.studiedToday} week={row.week} />
          <div className="border-t pt-gutter">
            <CheckInPrompt row={row} stacked />
          </div>
        </div>
      </section>
      {!started && <SetupChecklist row={row} />}
      <div className="grid items-start gap-section lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="flex min-w-0 flex-col gap-section">
          <Section
            title="Today"
            actions={
              <Button asChild variant="ghost" size="sm">
                <Link to="/planner">Planner</Link>
              </Button>
            }
          >
            <TodayTimeline row={row} />
            {planned.length > 0 && <p className="text-muted-foreground text-sm">{planned.length} still to do.</p>}
          </Section>
          {row.runs.length > 0 && (
            <Section title="Pick up where you left off">
              <ShortList
                empty=""
                items={row.runs.slice(0, 5).map(r => ({
                  key: r.id,
                  to: `/runs/${r.id}`,
                  title: r.title,
                  meta: `${courseName(row, r.courseId)} · ${r.answered} of ${r.total} answered · started ${formatRelativeInline(r.startedAt, me.preferences.timezone)}`,
                  trailing: (
                    <span className="flex items-center gap-base">
                      <Meter
                        className="hidden w-24 sm:block"
                        value={r.total ? r.answered / r.total : 0}
                        label={`${r.answered} of ${r.total} answered`}
                      />
                      <ArrowRightIcon className="text-muted-foreground size-4" aria-hidden />
                    </span>
                  ),
                }))}
              />
            </Section>
          )}
          {more.length > 0 && (
            <Section title="Also worth doing">
              <ShortList
                empty=""
                items={more.slice(0, 4).map(s => ({
                  key: s.id,
                  to: s.to,
                  title: s.title,
                  meta: courseName(row, s.courseId),
                  trailing: <span className="text-muted-foreground tabular text-sm">{s.minutes} min</span>,
                }))}
              />
            </Section>
          )}
        </div>
        <aside className="flex flex-col gap-section" aria-label="Deadlines and courses">
          <Section title="Upcoming deadlines">
            {row.assessments.length ? (
              <ul className="divide-y border-y">
                {[...row.assessments]
                  .sort((a, b) => a.date.localeCompare(b.date))
                  .slice(0, 6)
                  .map(a => (
                    <li key={a.id}>
                      <Link
                        to={`/course/${a.courseId}`}
                        className="hover:bg-surface focus-visible:bg-surface flex items-start gap-snug py-3 outline-none"
                      >
                        <DateBlock date={a.date} />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-base font-medium">{a.title}</span>
                          <span className="text-muted-foreground truncate text-sm">{courseName(row, a.courseId)}</span>
                          <DueLabel date={a.date} />
                        </span>
                      </Link>
                    </li>
                  ))}
              </ul>
            ) : (
              <p className="text-muted-foreground py-2 text-base">No assessments coming up.</p>
            )}
          </Section>
          {row.topics.length > 0 && (
            <Section
              title="Your courses"
              actions={
                <Button asChild variant="ghost" size="sm">
                  <Link to="/progress">My learning</Link>
                </Button>
              }
            >
              <LearningNow courses={row.courses} topics={row.topics} mastery={row.mastery} compact />
            </Section>
          )}
        </aside>
      </div>
    </Page>
  );
}

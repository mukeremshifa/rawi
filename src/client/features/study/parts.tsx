import { Link } from 'react-router-dom';
import { ArrowRightIcon, CheckIcon, FlameIcon } from 'lucide-react';
import type { TopicMastery } from '@shared/domain/types';

import { daysUntil, formatDate } from '@/components/domain';
import { Meter } from '@/components/Meter';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { courseProgress, topicPath, type TopicState } from '@/features/study/plan';

/**
 * A topic's mark on the study plan: an empty ring before any work, a half ring while it needs
 * work, a filled grey disc once learned and a filled accent disc once secure. The current topic
 * gets an accent ring.
 */
export function TopicMark({ state, current, className }: { state: TopicState; current?: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'bg-card relative flex size-5 shrink-0 items-center justify-center rounded-full border-2',
        state === 'new' && (current ? 'border-primary' : 'border-border-strong'),
        state === 'started' && (current ? 'border-primary' : 'border-meter-fill'),
        state === 'learned' && 'border-meter-fill bg-meter-fill text-background',
        state === 'secure' && 'border-primary bg-primary text-primary-foreground',
        className,
      )}
    >
      {state === 'started' && (
        <span
          className={cn('absolute inset-0.5 rounded-full', current ? 'bg-primary/60' : 'bg-meter-fill')}
          style={{ clipPath: 'inset(0 50% 0 0)' }}
        />
      )}
      {(state === 'learned' || state === 'secure') && <CheckIcon className="size-3" strokeWidth={3} />}
      {state === 'new' && current && <span className="bg-primary size-2 rounded-full" />}
    </span>
  );
}

const STEPS = ['Read', 'Practise', 'Secure'] as const;
const REACHED: Record<TopicState, number> = { new: 0, started: 1, learned: 2, secure: 3 };

/**
 * Read, practise, secure: where a topic stands, as three steps. Done steps are grey, the step to
 * take now is the accent colour.
 */
export function StepTrack({ state, className }: { state: TopicState; className?: string }) {
  const reached = REACHED[state];
  return (
    <ol className={cn('grid grid-cols-3 gap-1.5', className)} aria-label="Steps for this topic">
      {STEPS.map((label, i) => {
        const done = i < reached,
          now = i === reached;
        return (
          <li key={label} className="flex flex-col gap-1.5" aria-current={now ? 'step' : undefined}>
            <span
              className={cn('h-1.5 rounded-full', done ? 'bg-meter-fill' : now ? 'bg-primary' : 'bg-meter-track')}
            />
            <span
              className={cn(
                'text-sm',
                now ? 'text-foreground font-medium' : 'text-muted-foreground',
                done && 'line-through decoration-1',
              )}
            >
              {label}
              <span className="sr-only">{done ? ', done' : now ? ', next' : ''}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** One line under the step track, saying what to do next and when the next review is. */
export function stateLine(state: TopicState, dueOn: string | null | undefined) {
  const days = dueOn ? daysUntil(dueOn) : null;
  const review =
    days === null
      ? ''
      : days <= 0
        ? ' Due for review now.'
        : days === 1
          ? ' Next review tomorrow.'
          : days <= 13
            ? ` Next review in ${days} days.`
            : ` Next review on ${formatDate(`${dueOn}T12:00:00`)}.`;
  if (state === 'new') return 'Read the sections below, then practise.';
  if (state === 'started')
    return `You missed a question here since your last right answer. Practise it again.${review}`;
  if (state === 'learned') return `Learned. Right answers without help on three separate days make it secure.${review}`;
  return `Secure.${review}`;
}

/** A labelled count with a grey bar: "Learned topics, 4 of 20". */
export function CountMeter({ label, value, total }: { label: string; value: number; total: number }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-snug text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular font-medium">
          {value} of {total}
        </span>
      </div>
      <Meter value={total ? value / total : 0} label={`${label}: ${value} of ${total}`} />
    </div>
  );
}

const WEEKDAY = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'narrow' });

/**
 * The study habit: the streak and the last seven days. A day counts once a question is answered
 * or a tutor session has some learning in it.
 */
export function HabitWeek({
  streak,
  studiedToday,
  week,
  className,
}: {
  streak: number;
  studiedToday: boolean;
  week: { date: string; active: boolean }[];
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-snug', className)}>
      <div className="flex items-center gap-tight">
        <FlameIcon
          className={cn('size-5', streak ? 'text-warning' : 'text-muted-foreground')}
          aria-hidden
          fill={streak ? 'currentColor' : 'none'}
        />
        <span className="tabular text-2xl leading-none font-semibold tracking-tight">{streak}</span>
        <span className="text-muted-foreground text-sm">{streak === 1 ? 'day in a row' : 'days in a row'}</span>
      </div>
      <ol className="grid grid-cols-7 gap-1" aria-label="The last seven days">
        {week.map((d, i) => {
          const today = i === week.length - 1;
          return (
            <li key={d.date} className="flex flex-col items-center gap-1">
              <span
                className={cn(
                  'flex size-7 items-center justify-center rounded-full border text-xs',
                  d.active ? 'border-warning bg-warning-subtle text-warning-text' : 'border-dashed',
                  today && !d.active && 'border-border-strong',
                )}
                aria-label={`${new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long' })}: ${d.active ? 'studied' : 'no study'}`}
              >
                {d.active ? <CheckIcon className="size-3.5" strokeWidth={3} aria-hidden /> : null}
              </span>
              <span className={cn('text-xs', today ? 'text-foreground font-medium' : 'text-muted-foreground')}>
                {WEEKDAY(d.date)}
              </span>
            </li>
          );
        })}
      </ol>
      <p className="text-muted-foreground text-sm">
        {studiedToday
          ? 'Today counts. Come back tomorrow to keep it going.'
          : streak
            ? 'Answer one question today to keep your streak.'
            : 'Answer one question a day to build a streak.'}
      </p>
    </div>
  );
}

/**
 * Courses in progress: learned and secure topics for each active course with topics, and the way
 * back into its study plan at the topic to continue with.
 */
export function LearningNow({
  courses,
  topics,
  mastery,
  only,
  compact,
  className,
}: {
  courses: { id: string; name: string; archived: boolean }[];
  topics: { id: string; courseId: string }[];
  mastery: TopicMastery[];
  /** Show one course only. */
  only?: string;
  /** Rows under hairlines for a side column, rather than cards. */
  compact?: boolean;
  className?: string;
}) {
  const rows = courses
    .filter(c => !c.archived && (!only || c.id === only))
    .map(c => ({ course: c, progress: courseProgress(topics, mastery, c.id) }))
    .filter(c => c.progress.total > 0);
  if (!rows.length) return null;
  if (compact)
    return (
      <ul className={cn('divide-y border-y', className)}>
        {rows.map(({ course: c, progress: p }) => (
          <li key={c.id} className="flex flex-col gap-snug py-base">
            <div className="flex items-baseline justify-between gap-snug">
              <Link to={`/course/${c.id}`} className="min-w-0 truncate text-base font-medium hover:underline">
                {c.name}
              </Link>
              <Link
                to={p.currentId ? topicPath(c.id, p.currentId) : `/course/${c.id}`}
                className="text-muted-foreground hover:text-foreground inline-flex shrink-0 items-center gap-1 text-sm"
              >
                {p.currentId ? 'Continue' : 'Open'}
                <ArrowRightIcon className="size-3.5" aria-hidden />
              </Link>
            </div>
            <CountMeter label="Learned" value={p.learned} total={p.total} />
            <CountMeter label="Secure" value={p.secure} total={p.total} />
          </li>
        ))}
      </ul>
    );
  return (
    <ul className={cn('grid gap-base md:grid-cols-2', className)}>
      {rows.map(({ course: c, progress: p }) => (
        <li key={c.id} className="bg-card flex flex-col gap-snug rounded-lg border p-base shadow-raised">
          <Link to={`/course/${c.id}`} className="truncate text-base font-semibold hover:underline">
            {c.name}
          </Link>
          <div className="flex items-center gap-base">
            <div className="flex min-w-0 flex-1 flex-col gap-tight">
              <CountMeter label="Learned topics" value={p.learned} total={p.total} />
              <CountMeter label="Secure topics" value={p.secure} total={p.total} />
            </div>
            <Button asChild variant="secondary" className="shrink-0">
              <Link to={p.currentId ? topicPath(c.id, p.currentId) : `/course/${c.id}`}>
                {p.currentId ? 'Continue' : 'Open'}
                <ArrowRightIcon />
              </Link>
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

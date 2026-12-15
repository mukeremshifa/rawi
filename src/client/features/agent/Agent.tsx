import { useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { TOOL_LABEL, type AgentRun, type AgentView, type StudyGoal } from '@shared/contracts/agent';
import { daysBetweenDates } from '@shared/domain/planner';
import type { PlannerView } from '../../../server/api-types';

import { PlusIcon, RefreshCwIcon } from 'lucide-react';

import { formatDate, formatRelative, formatRelativeInline } from '@/components/domain';
import { Page, PageHeader } from '@/components/layout';
import { Meter } from '@/components/Meter';
import { EmptyState, ErrorState, PageLoading } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateField } from '@/components/ui/date-field';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useAccount } from '@/lib/account';
import { useApi, useSave } from '@/lib/data';
import { keys, pathKey } from '@/lib/query';
import { cn } from '@/lib/utils';

const agentKey = pathKey('/v1/agent');
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 1e6 ? 4 : 2)}`;
const TRIGGER: Record<AgentRun['trigger'], string> = {
  schedule: 'On its own',
  session: 'After a study session',
  student: 'You asked',
  setup: 'After setup',
};
const STATUS = {
  done: { label: 'Done', variant: 'success' },
  skipped: { label: 'Nothing to do', variant: 'neutral' },
  failed: { label: 'Did not finish', variant: 'danger' },
} as const;
/** "Today, 14:20" within the week, a date further back. In the workspace timezone, as the planner shows. */
const when = (iso: string, timeZone?: string) => {
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short', timeZone }).format(new Date(iso));
  const day = formatRelative(iso, timeZone);
  return /^(Today|Yesterday|\d+ days ago)$/.test(day)
    ? `${day}, ${time}`
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));
};

/** What Rawi did and why: the agent's goals, and every step it took with its reason, outcome and cost. */
export function Agent() {
  const view = useApi<AgentView>('/v1/agent');
  const planner = useApi<PlannerView>('/v1/planner');
  const timeZone = useAccount().preferences.timezone;
  const save = useSave();
  if (view.isPending) return <PageLoading label="Loading what Rawi did" />;
  if (view.error) return <ErrorState error={view.error} onRetry={() => void view.refetch()} />;
  const { goals, runs, totals, checks } = view.data;
  const courseName = (id: string | null) => planner.data?.courses.find(c => c.id === id)?.name ?? '';
  const checkNow = () =>
    save.run<{ started: boolean; view: AgentView }>(
      { path: '/v1/agent/run' },
      {
        id: `agent-run-${Date.now()}`,
        invalidate: [keys.planner, keys.notifications, keys.progress],
        onSuccess: r => {
          view.setData(r.view);
          if (!r.started) toast('Rawi looked less than a minute ago. The latest run is below.');
        },
      },
    );
  return (
    <Page width="wide">
      <PageHeader
        title="Rawi agent"
        description="Every few hours and after each study session, Rawi looks at your courses and does what helps next, such as writing new questions or planning your week."
        actions={
          <div className="flex flex-col items-end gap-1">
            <Button onClick={checkNow} disabled={save.busy}>
              <RefreshCwIcon className={save.busy ? 'animate-spin' : undefined} />
              {save.busy ? 'Rawi is looking' : 'Check now'}
            </Button>
            {runs[0] && (
              <span className="text-muted-foreground text-xs">
                Last run {formatRelativeInline(runs[0].startedAt, timeZone)}
              </span>
            )}
          </div>
        }
      />
      {save.error && <p className="text-danger-text text-sm">{save.error}</p>}
      <div className="grid gap-section border-t pt-gutter lg:grid-cols-[minmax(0,1fr)_18rem]">
        <section aria-labelledby="agent-runs" className="flex min-w-0 flex-col gap-base">
          <div className="flex flex-col gap-1">
            <h2 id="agent-runs" className="text-lg font-semibold">
              Runs
            </h2>
            {totals.runs > 0 && (
              <p className="text-muted-foreground text-sm">
                {`${totals.actions} ${totals.actions === 1 ? 'step' : 'steps'} in the last ${totals.runs} ${totals.runs === 1 ? 'run' : 'runs'}${totals.costMicros ? `, ${usd(totals.costMicros)} of AI use` : ''}.`}
              </p>
            )}
          </div>
          {!runs.length ? (
            <EmptyState
              compact
              title="Rawi has not run yet"
              description="It runs every few hours, after each study session, and when you choose Check now."
            />
          ) : (
            <ol className="flex flex-col">
              {runs.map((r, i) => (
                <RunItem
                  key={r.id}
                  run={r}
                  latest={i === 0}
                  last={i === runs.length - 1}
                  courseName={courseName}
                  timeZone={timeZone}
                />
              ))}
            </ol>
          )}
        </section>
        <aside className="flex flex-col gap-section">
          <Checks checks={checks} />
          <Goals goals={goals} planner={planner.data} courseName={courseName} />
        </aside>
      </div>
    </Page>
  );
}

/** How answers were reached lately: alone, with a hint, or with language support. Counts, never a score. */
function Checks({ checks }: { checks: AgentView['checks'] }) {
  const total = checks.unaided + checks.concept + checks.language + checks.notRight;
  if (!total) return null;
  const rows = [
    { label: 'Right on your own', n: checks.unaided },
    { label: 'Right with a hint', n: checks.concept },
    { label: 'Right with language support', n: checks.language },
    { label: 'Not right yet', n: checks.notRight },
  ];
  return (
    <section aria-labelledby="agent-checks" className="flex flex-col gap-base">
      <div className="flex flex-col gap-1">
        <h2 id="agent-checks" className="text-lg font-semibold">
          How your answers went
        </h2>
        <p className="text-muted-foreground text-sm">
          Marked answers in the last {checks.days} days. Only answers given alone move a section toward secure.
        </p>
      </div>
      <dl className="flex flex-col gap-snug">
        {rows.map(r => (
          <div key={r.label} className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-snug text-sm">
              <dt>{r.label}</dt>
              <dd className="tabular font-medium">{r.n}</dd>
            </div>
            <Meter value={r.n / total} label={`${r.label}: ${r.n} of ${total}`} />
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * One run on the timeline. A run where every step had nothing to do takes a single line, with what
 * Rawi looked at and why it did nothing under it: open on the latest run, a click away on older ones.
 */
function RunItem({
  run,
  latest,
  last,
  courseName,
  timeZone,
}: {
  run: AgentRun;
  latest: boolean;
  last: boolean;
  courseName: (id: string | null) => string;
  timeZone?: string;
}) {
  const [open, setOpen] = useState(false);
  const [explained, setExplained] = useState(latest);
  const shown = open ? run.actions : run.actions.filter(a => a.status !== 'skipped');
  const hidden = run.actions.length - shown.length;
  const quiet = !shown.length && run.state !== 'running';
  const looked = run.observation?.courses.length
    ? `Looked at ${run.observation.courses
        .map(c =>
          [
            c.name,
            c.goal ? `${c.goal}${c.daysToGoal !== null ? ` ${daysText(c.daysToGoal)}` : ''}` : '',
            c.shaky ? `${c.shaky} shaky` : '',
            c.unchecked ? `${c.unchecked} not checked yet` : '',
            c.due ? `${c.due} due` : '',
            c.languageSupported ? `${c.languageSupported} with language support` : '',
            `${c.plannedThisWeek} ${c.plannedThisWeek === 1 ? 'session' : 'sessions'} planned this week`,
            c.missed ? `${c.missed} missed` : '',
          ]
            .filter(Boolean)
            .join(', '),
        )
        .join('. ')}.`
    : '';
  const m = run.observation?.model;
  const model = !m
    ? ''
    : m.fallback
      ? "The AI that proposes further steps was unavailable, so only Rawi's rules ran."
      : m.proposed === 0
        ? `The AI looked and proposed no further steps${m.costMicros ? `, for ${usd(m.costMicros)}` : ''}.`
        : `The AI proposed ${m.proposed} further ${m.proposed === 1 ? 'step' : 'steps'} and Rawi accepted ${m.accepted}${m.costMicros ? `, for ${usd(m.costMicros)}` : ''}.`;
  // Why nothing was done: what the rules found no need for, the steps that had nothing to do, and the AI's part.
  const why = [...(run.observation?.notes ?? []), ...run.actions.map(a => a.outcome), model].filter(Boolean);
  return (
    <li className={cn('relative flex gap-snug', quiet ? 'pb-base' : 'pb-gutter')}>
      {!last && <span aria-hidden className="bg-border absolute top-4 bottom-0 left-[5px] w-px" />}
      <span
        aria-hidden
        className={cn(
          'bg-background relative mt-1 size-[11px] shrink-0 rounded-full border-2',
          quiet ? 'border-border-strong' : 'border-foreground',
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-tight">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          {quiet ? (
            <>
              <span className="text-muted-foreground">
                {when(run.startedAt, timeZone)} · {TRIGGER[run.trigger]} ·{' '}
                {run.state === 'failed' ? 'Did not finish' : 'Nothing to do'}
              </span>
              {!explained && (looked || why.length > 0) && (
                <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setExplained(true)}>
                  Why
                </Button>
              )}
            </>
          ) : (
            <>
              <span className="font-medium">{when(run.startedAt, timeZone)}</span>
              <Badge>{TRIGGER[run.trigger]}</Badge>
            </>
          )}
          {run.state === 'failed' && <Badge variant="outline">Stopped early</Badge>}
          {run.state === 'running' && <Badge variant="accent">Running</Badge>}
          {shown.length > 0 && (
            <span className="text-muted-foreground tabular ml-auto">
              {run.actions.length} {run.actions.length === 1 ? 'step' : 'steps'}
            </span>
          )}
        </div>
        {run.summary && !quiet && (
          <p className="text-base">
            {run.summaryBy === 'model' && (
              <span className="text-muted-foreground block text-xs">Summary written by AI from the steps below.</span>
            )}
            {run.summary}
          </p>
        )}
        {looked && (!quiet || explained) && <p className="text-muted-foreground text-sm">{looked}</p>}
        {model && !quiet && <p className="text-muted-foreground text-sm">{model}</p>}
        {quiet && explained && why.length > 0 && (
          <p className="text-muted-foreground text-sm">
            <span className="text-foreground">Why nothing was done: </span>
            {why.join(' ')}
          </p>
        )}
        {shown.length > 0 && (
          <ul className="bg-card divide-y rounded-lg border shadow-raised">
            {shown.map(a => (
              <li key={a.id} className="flex flex-col gap-1 px-base py-snug">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{TOOL_LABEL[a.tool]}</span>
                  {a.decidedBy === 'model' && <Badge variant="outline">Proposed by AI</Badge>}
                  {a.status !== 'done' && <Badge variant={STATUS[a.status].variant}>{STATUS[a.status].label}</Badge>}
                  {a.courseId && <span className="text-muted-foreground text-sm">{courseName(a.courseId)}</span>}
                  {a.costMicros > 0 && (
                    <span className="text-muted-foreground tabular ml-auto text-sm">{usd(a.costMicros)}</span>
                  )}
                </div>
                <p className="text-sm">
                  <span className="text-muted-foreground">Why: </span>
                  {a.reason}
                </p>
                <p className="text-sm">
                  <span className="text-muted-foreground">Result: </span>
                  {a.outcome}
                </p>
                {a.ask && (
                  <p className="text-sm">
                    <span className="text-muted-foreground">Question: </span>
                    {a.ask.question} <span className="text-muted-foreground">Your reply: </span>
                    {a.ask.answer ?? 'none yet'}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {hidden > 0 && !quiet && (
          <Button variant="link" className="self-start" onClick={() => setOpen(true)}>
            Show {hidden} {hidden === 1 ? 'step' : 'steps'} with nothing to do
          </Button>
        )}
      </div>
    </li>
  );
}

function Goals({
  goals,
  planner,
  courseName,
}: {
  goals: StudyGoal[];
  planner: PlannerView | undefined;
  courseName: (id: string | null) => string;
}) {
  const save = useSave();
  const [adding, setAdding] = useState(false);
  const active = goals.filter(g => g.status === 'active');
  const setStatus = (g: StudyGoal, status: StudyGoal['status']) =>
    save.run(
      { path: `/v1/goals/${g.id}`, method: 'PATCH', body: { operationId: crypto.randomUUID(), status } },
      { id: `goal-${g.id}-${status}`, invalidate: [agentKey] },
    );
  const today = planner?.today;
  const upcoming = planner?.assessments.filter(a => a.date && today && a.date >= today).length ?? 0;
  return (
    <section aria-labelledby="agent-goals" className="flex flex-col gap-base">
      <div className="flex flex-col gap-1">
        <h2 id="agent-goals" className="text-lg font-semibold">
          Goals
        </h2>
        <p className="text-muted-foreground text-sm">
          What Rawi plans toward. Dated assessments from your syllabus become goals on their own.
        </p>
      </div>
      {adding && planner && <GoalForm planner={planner} onDone={() => setAdding(false)} />}
      {!active.length ? (
        !adding && (
          <p className="text-muted-foreground text-sm">
            {upcoming
              ? `No goals yet. Rawi makes goals of your ${upcoming === 1 ? 'dated assessment' : `${upcoming} dated assessments`} on its next check, or you can add one now.`
              : 'No goals yet. Add one, such as a midterm and its date.'}
          </p>
        )
      ) : (
        <ul className="divide-y border-y">
          {active.map(g => {
            const days = g.date && today ? daysBetweenDates(today, g.date) : null;
            return (
              <li key={g.id} className="flex flex-col gap-1 py-snug">
                <div className="flex items-start justify-between gap-tight">
                  <span className="font-medium">{g.title}</span>
                  {days !== null && (
                    <Badge variant={days >= 0 && days <= 7 ? 'warning' : 'neutral'}>{daysLeft(days)}</Badge>
                  )}
                </div>
                <span className="text-muted-foreground text-sm">
                  <Link className="hover:underline" to={`/course/${g.courseId}`}>
                    {courseName(g.courseId) || 'Course'}
                  </Link>
                  {g.date ? ` · ${formatDate(`${g.date}T12:00:00`)}` : ''}
                  {/* Rawi's goals carry source 'syllabus'. Only one for an assessment the syllabus lists says so. */}
                  {g.source === 'syllabus' && planner?.assessments.some(a => a.id === g.assessmentId && a.source)
                    ? ' · From the syllabus'
                    : ''}
                </span>
                <div className="-ml-2 flex gap-1">
                  {planner?.assessments.some(a => a.id === g.assessmentId && a.type === 'essay') && (
                    <Button size="sm" variant="ghost" asChild>
                      <Link to={`/course/${g.courseId}/essays/${g.assessmentId}`}>Prepare the essay</Link>
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" disabled={save.busy} onClick={() => setStatus(g, 'done')}>
                    Mark done
                  </Button>
                  <Button size="sm" variant="ghost" disabled={save.busy} onClick={() => setStatus(g, 'dropped')}>
                    Drop
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!adding && (
        <Button variant="ghost" className="self-start" onClick={() => setAdding(true)} disabled={!planner}>
          <PlusIcon />
          Add goal
        </Button>
      )}
      {save.error && <p className="text-danger-text text-sm">{save.error}</p>}
    </section>
  );
}
const daysLeft = (n: number) => (n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : n < 0 ? 'Passed' : `In ${n} days`);
const daysText = (n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : n < 0 ? 'passed' : `in ${n} days`);

function GoalForm({ planner, onDone }: { planner: PlannerView; onDone: () => void }) {
  const save = useSave();
  const courses = planner.courses.filter(c => !c.archived);
  const [courseId, setCourseId] = useState(courses[0]?.id ?? '');
  const [assessmentId, setAssessmentId] = useState('');
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const assessments = planner.assessments.filter(a => a.courseId === courseId && (!a.date || a.date >= planner.today));
  const pick = (id: string) => {
    setAssessmentId(id);
    const a = assessments.find(x => x.id === id);
    if (a) {
      setTitle(a.title);
      setDate(a.date ?? '');
    }
  };
  if (!courses.length) return <p className="text-muted-foreground">Add a course first.</p>;
  return (
    <form
      className="bg-card flex flex-col gap-snug rounded-lg border p-base"
      onSubmit={e => {
        e.preventDefault();
        save.run(
          {
            path: `/v1/courses/${courseId}/goals`,
            body: {
              operationId: crypto.randomUUID(),
              title: title.trim(),
              date: date || null,
              assessmentId: assessmentId || null,
            },
          },
          { id: `goal-new-${courseId}-${assessmentId}-${title}`, invalidate: [agentKey], onSuccess: onDone },
        );
      }}
    >
      <Field label="Course">
        <Select
          value={courseId}
          onValueChange={v => {
            setCourseId(v);
            setAssessmentId('');
          }}
          options={courses.map(c => ({ value: c.id, label: c.name }))}
        />
      </Field>
      {assessments.length > 0 && (
        <Field label="Assessment" description="Optional. Rawi then works on what the assessment covers.">
          <Select
            value={assessmentId}
            onValueChange={pick}
            options={[
              { value: '', label: 'The whole course' },
              ...assessments.map(a => ({ value: a.id, label: a.title })),
            ]}
          />
        </Field>
      )}
      <Field label="Goal">
        <Input value={title} maxLength={120} placeholder="Midterm" onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label="Date" description="Optional. Rawi counts down to it.">
        <DateField value={date} onValueChange={setDate} />
      </Field>
      {save.error && <p className="text-danger-text text-sm">{save.error}</p>}
      <div className="flex gap-tight">
        <Button type="submit" disabled={!title.trim() || save.busy}>
          Save goal
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

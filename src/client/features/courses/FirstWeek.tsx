import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CheckIcon } from 'lucide-react';
import type { AgentView } from '@shared/contracts/agent';
import type { OutlineView } from '@shared/contracts/outline';

import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { QueueRow, unsettled, useUploadQueue } from '@/features/materials/queue';
import { useAccount } from '@/lib/account';
import { errorMessage, request } from '@/lib/api';
import { useApi } from '@/lib/data';
import { keys, queryClient } from '@/lib/query';
import { cn } from '@/lib/utils';

type Stage = OutlineView['reading'][number]['stage'];
/** What each stage of reading a document is doing, in the student's words. */
export const READING_STAGE: Record<Stage, string> = {
  structure: 'Finding its sections',
  embed: 'Indexing its passages for search',
  digest: 'Writing summaries and key terms',
  figures: 'Describing its figures',
  repair: 'Finishing up',
  done: 'Finishing up',
};
/** How far along a stage is, roughly by the time each takes, so the bar keeps moving. */
const STAGE_SHARE: Record<Stage, number> = { structure: 10, embed: 25, digest: 45, figures: 80, repair: 90, done: 95 };
export const JOB_LINE = {
  read_syllabus: 'Reading the syllabus',
  assign_topics: 'Sorting sections into topics',
} as const;
/** How long reading may sit finished with no topics before the card says so. */
const NO_TOPICS_AFTER = 20_000;

/** The time something became true, kept while it stays true. */
function useSince(on: boolean) {
  const [since, setSince] = useState<number | null>(on ? Date.now() : null);
  useEffect(() => setSince(previous => (on ? (previous ?? Date.now()) : null)), [on]);
  return since;
}
/** The current time, once a second while anything is waiting. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
const seconds = (since: number | null, now: number) =>
  since ? `${Math.max(0, Math.round((now - since) / 1000))} s` : '';

/**
 * The end of a new account's setup, on its course page: the document being read, the topics being
 * worked out, then the agent planning the first week in the student's study times. Home opens on
 * the first session as soon as the week is planned, while the rest of the agent's run carries on.
 */
export function FirstWeek({
  courseId,
  courseName,
  view,
}: {
  courseId: string;
  courseName: string;
  view?: OutlineView;
}) {
  const { user } = useAccount();
  const navigate = useNavigate();
  const queue = useUploadQueue();
  const files = queue.items.filter(i => i.courseId === courseId && i.stage !== 'ready');
  const moving = files.filter(unsettled);
  const reading = view?.reading ?? [];
  // Titles stay listed once read, so the finished step still names them.
  const titles = useRef<string[]>([]);
  for (const t of [...files.map(f => f.title), ...reading.map(r => r.title)])
    if (!titles.current.includes(t)) titles.current.push(t);
  const readDone = !!view && !moving.length && !reading.length;
  const topicsDone = readDone && !view.pending && view.topics.length > 0;
  const readSince = useSince(!!view && !readDone);
  const topicsSince = useSince(readDone && !topicsDone);
  const [planning, setPlanning] = useState(false);
  const [failed, setFailed] = useState('');
  const planSince = useSince(planning && !failed);
  const now = useNow(!topicsDone || planning);
  // The agent's run, read while it works, to name what it has done so far.
  const agent = useApi<AgentView>(planning && !failed ? '/v1/agent' : null, {
    refetchInterval: 2000,
    refetchIntervalInBackground: true,
  });
  const run = agent.data?.runs.find(r => r.trigger === 'setup');
  // Whether this card is still on screen, so a run that finishes after the student moved on never pulls them back.
  const live = useRef(false);
  const left = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const home = () => {
    if (!live.current || left.current) return;
    left.current = true;
    // Home reads the plan fresh rather than showing what was cached before it existed.
    queryClient.removeQueries({ queryKey: keys.progress });
    queryClient.removeQueries({ queryKey: keys.planner });
    navigate('/', { replace: true });
  };
  const plan = async () => {
    setPlanning(true);
    setFailed('');
    try {
      // A reload after setup finds the run it already started, rather than starting another.
      const prior = (await request<AgentView>('/v1/agent', user.id)).runs.find(r => r.trigger === 'setup');
      if (prior?.state === 'running') return;
      if (prior) return home();
      await request('/v1/agent/run?trigger=setup', user.id, {}, 'POST');
      home();
    } catch (e) {
      if (live.current) setFailed(errorMessage(e));
    }
  };
  const started = useRef(false);
  useEffect(() => {
    if (!topicsDone || started.current) return;
    started.current = true;
    void plan();
  }, [topicsDone]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (run && (run.state !== 'running' || run.actions.some(a => a.tool === 'plan_week'))) home();
  }, [run]); // eslint-disable-line react-hooks/exhaustive-deps
  const stuck =
    readDone && !view.pending && !view.topics.length && !!topicsSince && now - topicsSince > NO_TOPICS_AFTER;
  // A short syllabus can be read before this page opens, and the course still names it.
  const named = titles.current.join(', ') || view?.syllabus?.material.title || 'your document';
  const latest = run?.actions.filter(a => a.status === 'done').at(-1);
  return (
    <section
      aria-labelledby="first-week-title"
      className="bg-card flex flex-col gap-base rounded-xl border p-gutter shadow-raised md:p-8"
    >
      <div className="flex flex-col gap-1">
        <h2 id="first-week-title" className="font-serif text-lg font-semibold">
          Rawi is setting up {courseName}
        </h2>
        <p className="text-muted-foreground text-base">
          This takes about a minute. Home opens on your first session once your week is planned.
        </p>
      </div>
      <ol className="flex flex-col gap-base" aria-live="polite">
        <Row
          state={!view ? 'waiting' : readDone ? 'done' : 'active'}
          title={
            readDone ? `Read ${named}` : moving.length && !reading.length ? `Uploading ${named}` : `Reading ${named}`
          }
          detail={
            readDone
              ? null
              : reading.length
                ? `${READING_STAGE[reading[0]!.stage]}, ${seconds(readSince, now)}. Usually about half a minute.`
                : seconds(readSince, now)
          }
          progress={!readDone && reading.length ? STAGE_SHARE[reading[0]!.stage] : undefined}
        >
          {files.map(f => (
            <QueueRow key={f.id} item={f} />
          ))}
        </Row>
        <Row
          state={topicsDone ? 'done' : readDone ? 'active' : 'waiting'}
          title={
            topicsDone
              ? `Found ${view.topics.length} ${view.topics.length === 1 ? 'topic' : 'topics'}`
              : view?.pending
                ? JOB_LINE[view.pending]
                : 'Work out the topics'
          }
          detail={
            stuck
              ? 'No topics have come from it yet. You can add another document on the course page, or go on to Home.'
              : readDone && !topicsDone
                ? seconds(topicsSince, now)
                : null
          }
          progress={readDone && !topicsDone && !stuck ? null : undefined}
        >
          {stuck && (
            <Button asChild variant="secondary" size="sm" className="self-start">
              <Link to="/">Go to Home</Link>
            </Button>
          )}
        </Row>
        <Row
          state={failed ? 'failed' : planning ? 'active' : 'waiting'}
          title={planning ? 'Planning your first week' : 'Plan your first week'}
          detail={
            failed
              ? `The week was not planned. ${failed}`
              : planning
                ? `${latest ? latest.outcome : 'Choosing sessions inside your study times.'} ${seconds(planSince, now)}`
                : null
          }
          progress={planning && !failed ? null : undefined}
        >
          {failed && (
            <div className="flex flex-wrap gap-tight">
              <Button size="sm" onClick={() => void plan()}>
                Try again
              </Button>
              <Button asChild variant="ghost" size="sm">
                <Link to="/">Go to Home</Link>
              </Button>
            </div>
          )}
        </Row>
      </ol>
    </section>
  );
}

function Row({
  state,
  title,
  detail,
  progress,
  children,
}: {
  state: 'waiting' | 'active' | 'done' | 'failed';
  title: string;
  detail: ReactNode;
  /** A number for a known share, null while the size is unknown, undefined for no bar. */
  progress?: number | null;
  children?: ReactNode;
}) {
  return (
    <li className="flex items-start gap-snug">
      <span
        aria-hidden
        className={cn(
          'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border',
          state === 'done' && 'bg-primary border-primary text-primary-foreground',
          state === 'active' && 'border-primary',
          state === 'failed' && 'border-danger-text',
        )}
      >
        {state === 'done' ? (
          <CheckIcon className="size-3" strokeWidth={3} />
        ) : state === 'active' ? (
          <span className="bg-primary size-2 animate-pulse rounded-full" />
        ) : null}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span
          className={cn('text-base', state === 'waiting' ? 'text-muted-foreground' : 'font-medium')}
          role={state === 'active' ? 'status' : undefined}
        >
          {title}
        </span>
        {detail && (
          <span className={cn('text-sm', state === 'failed' ? 'text-danger-text' : 'text-muted-foreground')}>
            {detail}
          </span>
        )}
        {progress !== undefined && <Progress value={progress} aria-label={title} className="max-w-sm" />}
        {children}
      </div>
    </li>
  );
}

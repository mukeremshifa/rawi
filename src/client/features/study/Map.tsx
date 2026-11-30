import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { OutlineTopic, OutlineView } from '@shared/contracts/outline';

import { MEDIA_DESKTOP, Page, PageHeader, useMediaQuery } from '@/components/layout';
import { EmptyState, ErrorState, PageLoading } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ProgressData } from '@/features/progress/parts';
import { STATE_LABEL, mapColumns, studyPlan, topicPath, type PlanTopic, type TopicState } from '@/features/study/plan';
import { TopicMark } from '@/features/study/parts';
import { useApi } from '@/lib/data';
import { usePageMeta } from '@/lib/shell';
import { cn } from '@/lib/utils';

type Edge = { from: string; to: string };
type Box = { left: number; right: number; top: number; bottom: number };

/**
 * The knowledge map: a course's topics in columns, each one to the right of every topic it builds
 * on, with the links between them. Choosing a topic lights up what it needs and what needs it.
 * Without links between topics the columns are the course's weeks or units.
 */
export function KnowledgeMap() {
  const { id = '' } = useParams();
  const outline = useApi<OutlineView>(`/v1/courses/${id}/outline`);
  const progress = useApi<ProgressData>('/v1/progress');
  const desktop = useMediaQuery(MEDIA_DESKTOP);
  usePageMeta({ crumbs: [{ label: 'Knowledge map' }] });
  const plan = useMemo(
    () => (outline.data ? studyPlan(outline.data.topics, progress.data?.mastery ?? []) : null),
    [outline.data, progress.data],
  );
  const layout = useMemo(() => {
    if (!outline.data) return null;
    const topics = outline.data.topics;
    const ids = new Set(topics.map(t => t.id));
    const edges: Edge[] = topics.flatMap(t => t.buildsOn.filter(b => ids.has(b)).map(b => ({ from: b, to: t.id })));
    if (edges.length) {
      const columns = mapColumns(topics);
      return {
        edges,
        columns: columns.map((c, i) => ({ label: i === 0 ? 'Start here' : `Step ${i + 1}`, topics: c })),
      };
    }
    const modules: { label: string; topics: OutlineTopic[] }[] = [];
    for (const t of topics) {
      const last = modules.at(-1);
      if (last && last.label === t.module) last.topics.push(t);
      else modules.push({ label: t.module, topics: [t] });
    }
    return { edges, columns: modules.map(m => ({ label: m.label || 'Topics', topics: m.topics })) };
  }, [outline.data]);

  const header = (
    <PageHeader
      title="Knowledge map"
      description="Each topic sits to the right of the topics it builds on, as your materials show it. Choose one to see what it needs and what needs it."
    />
  );
  if (outline.isPending)
    return (
      <Page>
        {header}
        <PageLoading label="Drawing the map" />
      </Page>
    );
  if (outline.error)
    return (
      <Page>
        {header}
        <ErrorState error={outline.error} onRetry={() => void outline.refetch()} />
      </Page>
    );
  if (!plan || !layout || !plan.total)
    return (
      <Page>
        {header}
        <EmptyState
          title="No topics yet"
          description="The map fills in once Rawi has outlined the course from its syllabus or materials."
          action={
            <Button asChild variant="secondary">
              <Link to={`/course/${id}`}>Back to the study plan</Link>
            </Button>
          }
        />
      </Page>
    );
  const items = new Map(plan.items.map(i => [i.topic.id, i]));
  const counts = (state: TopicState[]) => plan.items.filter(i => state.includes(i.state)).length;
  return (
    <Page width={desktop ? 'full' : 'wide'} className={cn(desktop && 'gap-section px-gutter py-8')}>
      <div className={cn(desktop && 'mx-auto w-full max-w-5xl')}>{header}</div>
      <div
        className={cn(
          'flex flex-wrap items-center gap-x-gutter gap-y-snug text-sm',
          desktop && 'mx-auto w-full max-w-5xl',
        )}
      >
        <span className="text-muted-foreground">
          <span className="text-foreground tabular font-medium">{counts(['new', 'started'])}</span> to learn
        </span>
        <span className="text-muted-foreground">
          <span className="text-foreground tabular font-medium">{counts(['learned', 'secure'])}</span> learned
        </span>
        <span className="text-muted-foreground">
          <span className="text-foreground tabular font-medium">{counts(['secure'])}</span> secure
        </span>
        <span className="bg-border hidden h-4 w-px sm:block" aria-hidden />
        <Legend />
      </div>
      {!layout.edges.length && (
        <p className={cn('text-muted-foreground text-sm', desktop && 'mx-auto w-full max-w-5xl')}>
          Your materials do not show any topic building on another yet, so the map follows the course order.
        </p>
      )}
      {desktop ? (
        <MapCanvas
          courseId={id}
          columns={layout.columns}
          edges={layout.edges}
          items={items}
          currentId={plan.current?.topic.id ?? null}
        />
      ) : (
        <MapList courseId={id} columns={layout.columns} items={items} currentId={plan.current?.topic.id ?? null} />
      )}
    </Page>
  );
}

function Legend() {
  return (
    <ul className="text-muted-foreground flex flex-wrap items-center gap-x-snug gap-y-1" aria-label="Map symbols">
      {(['new', 'started', 'learned', 'secure'] as const).map(state => (
        <li key={state} className="inline-flex items-center gap-1.5">
          <TopicMark state={state} className="size-4" />
          {STATE_LABEL[state]}
        </li>
      ))}
    </ul>
  );
}

function MapCanvas({
  courseId,
  columns,
  edges,
  items,
  currentId,
}: {
  courseId: string;
  columns: { label: string; topics: OutlineTopic[] }[];
  edges: Edge[];
  items: Map<string, PlanTopic>;
  currentId: string | null;
}) {
  const inner = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const [boxes, setBoxes] = useState<Map<string, Box>>(new Map());
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [chosen, setChosen] = useState<string | null>(null);
  // Card positions are measured, so the links follow whatever height a title wraps to.
  useLayoutEffect(() => {
    const node = inner.current;
    if (!node) return;
    const measure = () => {
      const origin = node.getBoundingClientRect();
      const next = new Map<string, Box>();
      for (const [topicId, card] of cards.current) {
        const r = card.getBoundingClientRect();
        next.set(topicId, {
          left: r.left - origin.left,
          right: r.right - origin.left,
          top: r.top - origin.top,
          bottom: r.bottom - origin.top,
        });
      }
      setBoxes(next);
      setSize({ width: node.scrollWidth, height: node.scrollHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [columns]);
  const related = useMemo(() => {
    if (!chosen) return null;
    const set = new Set([chosen]);
    for (const e of edges) {
      if (e.to === chosen) set.add(e.from);
      if (e.from === chosen) set.add(e.to);
    }
    return set;
  }, [chosen, edges]);
  return (
    <div className="overflow-x-auto pb-4">
      <div ref={inner} className="relative mx-auto flex w-max min-w-full justify-center gap-x-16 px-gutter">
        <svg
          aria-hidden
          className="pointer-events-none absolute top-0 left-0"
          width={size.width}
          height={size.height}
          viewBox={`0 0 ${size.width} ${size.height}`}
        >
          {edges.map(e => {
            const a = boxes.get(e.from),
              b = boxes.get(e.to);
            if (!a || !b) return null;
            const forward = a.right <= b.left;
            const x1 = forward ? a.right : a.left,
              y1 = (a.top + a.bottom) / 2,
              x2 = forward ? b.left : b.right,
              y2 = (b.top + b.bottom) / 2;
            const bend = Math.max(32, Math.abs(x2 - x1) / 2);
            const lit = !!related && related.has(e.from) && related.has(e.to) && (e.from === chosen || e.to === chosen);
            return (
              <path
                key={`${e.from}:${e.to}`}
                d={`M ${x1} ${y1} C ${x1 + (forward ? bend : -bend)} ${y1}, ${x2 - (forward ? bend : -bend)} ${y2}, ${x2} ${y2}`}
                fill="none"
                strokeWidth={lit ? 2 : 1.25}
                className={cn(
                  'transition-[stroke,opacity] duration-150',
                  lit ? 'stroke-primary' : 'stroke-border-strong',
                  related && !lit && 'opacity-30',
                )}
              />
            );
          })}
        </svg>
        {columns.map((column, i) => (
          <section key={i} className="relative flex w-56 shrink-0 flex-col gap-snug" aria-label={column.label}>
            <h2 className="text-muted-foreground truncate text-xs font-medium tracking-wide uppercase">
              {column.label}
            </h2>
            <ul className="flex flex-col gap-snug">
              {column.topics.map(topic => {
                const item = items.get(topic.id)!;
                return (
                  <li key={topic.id}>
                    <Link
                      ref={node => {
                        if (node) cards.current.set(topic.id, node);
                        else cards.current.delete(topic.id);
                      }}
                      to={topicPath(courseId, topic.id)}
                      onMouseEnter={() => setChosen(topic.id)}
                      onMouseLeave={() => setChosen(null)}
                      onFocus={() => setChosen(topic.id)}
                      onBlur={() => setChosen(null)}
                      className={cn(
                        'bg-card focus-visible:ring-ring relative flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 shadow-raised outline-none transition-[opacity,border-color] duration-150 focus-visible:ring-2',
                        topic.id === currentId && 'border-primary',
                        chosen === topic.id && 'border-primary',
                        related && !related.has(topic.id) && 'opacity-40',
                      )}
                    >
                      <span className="flex items-start gap-tight">
                        <TopicMark state={item.state} current={topic.id === currentId} className="mt-0.5 size-4" />
                        <span className="min-w-0 flex-1 text-sm leading-snug font-medium">{topic.title}</span>
                      </span>
                      <span className="text-muted-foreground flex flex-wrap items-center gap-1.5 pl-6 text-xs">
                        {STATE_LABEL[item.state]}
                        {item.due && <span className="text-warning-text">· Due</span>}
                        {topic.id === currentId && <Badge variant="accent">Learn next</Badge>}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

/** On a phone the map is a list by column, each topic with what it builds on. */
function MapList({
  courseId,
  columns,
  items,
  currentId,
}: {
  courseId: string;
  columns: { label: string; topics: OutlineTopic[] }[];
  items: Map<string, PlanTopic>;
  currentId: string | null;
}) {
  return (
    <div className="flex flex-col gap-section">
      {columns.map((column, i) => (
        <section key={i} className="flex flex-col gap-tight">
          <h2 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">{column.label}</h2>
          <ul className="flex flex-col divide-y border-y">
            {column.topics.map(topic => {
              const item = items.get(topic.id)!;
              const needs = topic.buildsOn.map(b => items.get(b)?.topic.title).filter(Boolean);
              return (
                <li key={topic.id}>
                  <Link to={topicPath(courseId, topic.id)} className="hover:bg-accent flex items-start gap-snug py-2.5">
                    <TopicMark state={item.state} current={topic.id === currentId} className="mt-0.5 size-4" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-base font-medium">{topic.title}</span>
                      <span className="text-muted-foreground text-sm">
                        {topic.id === currentId ? 'Learn next' : STATE_LABEL[item.state]}
                        {needs.length ? ` · Builds on ${needs.join(', ')}` : ''}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  BookOpenIcon,
  CheckCircle2Icon,
  CircleIcon,
  ListTreeIcon,
  MessageSquareTextIcon,
  PenLineIcon,
  PlusIcon,
  SparklesIcon,
  PencilIcon,
  TimerIcon,
  Trash2Icon,
  ClipboardCheckIcon,
} from 'lucide-react';
import type { EssaySuggestion, EssayView } from '../../../server/api-types';
import {
  countWords,
  FEEDBACK_WORDS,
  paragraphsOf,
  QUESTION_CHARS,
  SCORE_LABEL,
  toWorkOn,
  type EssayDraft,
  type EssayFeedback,
  type EssayPassage,
  type EssayStep,
  type FeedbackPoint,
  type RubricScore,
} from '@shared/contracts/essays';

import { Breadcrumbs, Page, PageHeader, Section } from '@/components/layout';
import { ErrorState, Notice, PageLoading, SaveIndicator } from '@/components/states';
import { DueLabel } from '@/components/domain';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberField } from '@/components/ui/number-field';
import { RadioGroup } from '@/components/ui/radio-group';
import { Select } from '@/components/ui/select';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { useConfirm } from '@/components/ui/alert-dialog';
import { Prose } from '@/components/Prose';
import { renderCitations } from '@/features/tutor/citations';
import { SourcePanel } from '@/features/tutor/SourcePanel';
import { useApi, useSave } from '@/lib/data';
import { useUnsentGuard } from '@/lib/hooks';
import { keys } from '@/lib/query';
import { cn } from '@/lib/utils';

type View = EssayView;
type Section = { id: string; heading: string; point: string; passageIds: string[] };
type OutlineDraft = { claim: string; sections: Section[]; suggested: boolean };

const STEP_LABEL: Record<EssayStep, string> = { outline: 'Outline', write: 'Timed write', check: 'Self-check' };
const STEP_ICON: Record<EssayStep, typeof ListTreeIcon> = {
  outline: ListTreeIcon,
  write: PenLineIcon,
  check: ClipboardCheckIcon,
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const dayLabel = (iso: string) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const readerLink = (p: EssayPassage) => `/materials/${p.materialId}/versions/${p.versionId}#block-${p.blockIds[0]}`;
const blankSection = (): Section => ({ id: crypto.randomUUID(), heading: '', point: '', passageIds: [] });
const outlineOf = (o: View['outline']): OutlineDraft =>
  o
    ? {
        claim: o.claim,
        sections: o.sections.map(s => ({
          id: s.id,
          heading: s.heading,
          point: s.point,
          passageIds: s.passages.map(p => p.id),
        })),
        suggested: o.suggested,
      }
    : { claim: '', sections: [blankSection()], suggested: false };
const sameOutline = (a: OutlineDraft, b: OutlineDraft) =>
  JSON.stringify({ c: a.claim, s: a.sections }) === JSON.stringify({ c: b.claim, s: b.sections });
/** The timer's minutes when no planned session gives them. */
const DEFAULT_MINUTES = 45;
/** Seconds left of a timed write, never below zero. */
const secondsLeft = (d: EssayDraft, now: number) =>
  Math.max(0, Math.round((Date.parse(d.startedAt) + d.minutes * 60_000 - now) / 1000));

/**
 * An essay's preparation: an outline built from the course materials, timed writing rehearsals with
 * the outline beside them, and a rubric self-check on each draft with tutor feedback on a paragraph.
 * Only a paragraph the student asks about goes to a model, on a route that keeps no copy.
 */
export function Essay() {
  const { id: courseId = '', assessmentId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const planned = params.get('plannedSessionId') ?? undefined;
  const path = `/v1/courses/${courseId}/essays/${assessmentId}`;
  const view = useApi<View>(path);
  const qc = useQueryClient();
  // A save returns the saved record, which goes straight into the page so the steps and the result
  // show it at once. The page is read again behind it for the planned sessions it completed.
  const patch = (change: (v: View) => View) => qc.setQueryData<View>(view.key, old => old && change(old));
  const putDraft = (d: EssayDraft) =>
    patch(v => ({
      ...v,
      drafts: v.drafts.some(x => x.id === d.id) ? v.drafts.map(x => (x.id === d.id ? d : x)) : [d, ...v.drafts],
    }));

  if (view.isPending) return <PageLoading label="Loading the essay" />;
  if (view.isError || !view.data)
    return (
      <Page width="narrow">
        <ErrorState error={view.error} onRetry={() => void view.refetch()} />
      </Page>
    );
  const v = view.data;
  const finished = v.drafts.filter(d => d.finishedAt);
  const fallback: EssayStep =
    v.drafts.some(d => !d.finishedAt) || (v.outline && !finished.length) ? 'write' : !v.outline ? 'outline' : 'check';
  const step = (['outline', 'write', 'check'] as const).find(s => s === params.get('step')) ?? fallback;
  const go = (s: EssayStep) =>
    setParams(
      p => {
        // A planned session belongs to the step it was opened for.
        if (p.get('step') !== s) p.delete('plannedSessionId');
        p.set('step', s);
        return p;
      },
      { replace: true },
    );
  /** The self-check and feedback for one draft. */
  const review = (draftId: string) =>
    setParams(
      p => {
        if (p.get('step') !== 'check') p.delete('plannedSessionId');
        p.set('step', 'check');
        p.set('draft', draftId);
        return p;
      },
      { replace: true },
    );
  const refresh = [view.key, keys.planner, keys.progress];

  return (
    <Page>
      <div className="flex flex-col gap-snug">
        <Breadcrumbs
          items={[
            { label: v.course.name, to: `/course/${courseId}` },
            { label: 'Planner', to: '/planner' },
            { label: v.assessment.title },
          ]}
        />
        <PageHeader
          display
          title={`Prepare ${v.assessment.title}`}
          description={
            <span className="flex flex-wrap items-baseline gap-x-1.5">
              <span>
                Essay
                {v.assessment.weightPercent !== undefined ? ` · ${v.assessment.weightPercent}% of the grade` : ''}
                {v.assessment.date ? ` · Due ${dayLabel(v.assessment.date)} ·` : ' · No date yet'}
              </span>
              {v.assessment.date && <DueLabel date={v.assessment.date} />}
            </span>
          }
        />
      </div>
      <QuestionBox
        view={v}
        path={path}
        open={params.has('question')}
        onSaved={question => patch(x => ({ ...x, question }))}
        onClose={() => {
          // A reminder's link opens the box once, so a reload does not open it again.
          if (params.has('question'))
            setParams(
              p => {
                p.delete('question');
                return p;
              },
              { replace: true },
            );
        }}
      />
      <Steps view={v} step={step} onStep={go} />
      {step === 'outline' && (
        <OutlineStep
          key={`${v.outline?.revision ?? 0}`}
          view={v}
          path={path}
          planned={params.get('step') === 'outline' ? planned : undefined}
          refresh={refresh}
          onSaved={outline => patch(x => ({ ...x, outline }))}
          onDone={() => go('write')}
        />
      )}
      {step === 'write' && (
        <WriteStep
          view={v}
          path={path}
          planned={params.get('step') === 'write' ? planned : undefined}
          refresh={refresh}
          onDraft={putDraft}
          onFinished={d => {
            putDraft(d);
            review(d.id);
          }}
          onReview={review}
          onOutline={() => go('outline')}
        />
      )}
      {step === 'check' && (
        <CheckStep
          view={v}
          planned={params.get('step') === 'check' ? planned : undefined}
          initialDraft={params.get('draft') ?? undefined}
          refresh={refresh}
          onDraft={putDraft}
          onWrite={() => go('write')}
        />
      )}
    </Page>
  );
}

/**
 * The question the student is answering, as their course words it. The outline suggestion and the
 * tutor's feedback work from it. It opens for editing while empty, or when a reminder asks for it.
 */
function QuestionBox({
  view,
  path,
  open,
  onSaved,
  onClose,
}: {
  view: View;
  path: string;
  open: boolean;
  onSaved: (question: string | null) => void;
  onClose: () => void;
}) {
  const saved = view.question ?? '';
  const [editing, setEditing] = useState(open || !saved);
  const [text, setText] = useState(saved);
  const save = useSave();
  const dirty = editing && text.trim() !== saved;
  const allow = useUnsentGuard(dirty);
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) box.current?.scrollIntoView({ block: 'center' });
  }, [open]);
  const submit = () =>
    save.run<{ question: string | null }>(
      { path: `${path}/question`, method: 'PUT', body: { question: text.trim() } },
      {
        id: `question:${crypto.randomUUID()}`,
        onSuccess: r => {
          allow();
          setText(r.question ?? '');
          setEditing(!r.question);
          onSaved(r.question);
          onClose();
          toast.success(r.question ? 'Question saved' : 'Question removed');
        },
      },
    );

  if (!editing)
    return (
      <section ref={box} aria-labelledby="essay-question" className="flex flex-col gap-1 rounded-lg border p-3">
        <div className="flex items-center gap-tight">
          <h2 id="essay-question" className="text-muted-foreground text-sm font-medium">
            Essay question
          </h2>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            aria-label="Edit the essay question"
            onClick={() => setEditing(true)}
          >
            <PencilIcon />
            Edit
          </Button>
        </div>
        <p className="text-md whitespace-pre-wrap">{saved}</p>
      </section>
    );
  return (
    <section ref={box} aria-label="Essay question" className="flex flex-col gap-snug rounded-lg border p-3">
      <Field
        label="Essay question"
        description="The question you are answering, as your course words it. Rawi builds the outline suggestion and the tutor's feedback around it."
      >
        <Textarea
          value={text}
          rows={2}
          maxLength={QUESTION_CHARS}
          placeholder="Paste or type the question you chose"
          // Focus follows Edit or a reminder's link, never an empty box on a page that just opened.
          autoFocus={open || !!saved}
          onChange={e => setText(e.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-tight">
        <span className="ml-auto" />
        <SaveIndicator status={save.status} dirty={dirty} error={save.error} onRetry={save.retry} />
        {saved && (
          <Button
            variant="ghost"
            onClick={() => {
              allow();
              setText(saved);
              setEditing(false);
              onClose();
            }}
          >
            Cancel
          </Button>
        )}
        <Button onClick={submit} disabled={save.busy || !dirty}>
          Save question
        </Button>
      </div>
    </section>
  );
}

/** The three steps, each with what it holds so far and when it is planned. */
function Steps({ view, step, onStep }: { view: View; step: EssayStep; onStep: (s: EssayStep) => void }) {
  const finished = view.drafts.filter(d => d.finishedAt);
  const checked = finished.find(d => d.check);
  const work = checked?.check ? toWorkOn(checked.check) : [];
  const summary: Record<EssayStep, { done: boolean; text: string }> = {
    outline: view.outline
      ? {
          done: true,
          text: `${plural(view.outline.sections.length, 'section')}, ${plural(
            view.outline.sections.reduce((n, s) => n + s.passages.length, 0),
            'passage',
          )} cited`,
        }
      : { done: false, text: 'A claim and sections, with passages from your readings' },
    write: finished.length
      ? {
          done: true,
          text: `${plural(finished.length, 'draft')}. Latest ${plural(finished[0]!.words, 'word')} in a ${finished[0]!.minutes} minute write`,
        }
      : { done: false, text: 'Write under a timer with your outline beside you' },
    check: checked
      ? {
          done: true,
          text: work.length ? `${plural(work.length, 'criterion', 'criteria')} to work on` : 'Every criterion met',
        }
      : { done: false, text: 'Rate a draft against the rubric' },
  };
  return (
    <nav aria-label="Essay steps" className="grid gap-tight sm:grid-cols-3">
      {(['outline', 'write', 'check'] as const).map((s, i) => {
        const Icon = STEP_ICON[s];
        const next = view.sessions.find(x => x.step === s && x.status === 'planned');
        return (
          <button
            key={s}
            type="button"
            aria-current={step === s ? 'step' : undefined}
            onClick={() => onStep(s)}
            className={cn(
              'hover:bg-surface flex flex-col items-start gap-1 rounded-lg border p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30',
              step === s && 'border-primary bg-primary-subtle/40',
            )}
          >
            <span className="flex w-full items-center gap-tight">
              <Icon className="text-muted-foreground size-4" aria-hidden />
              <span className="text-base font-medium">
                {i + 1}. {STEP_LABEL[s]}
              </span>
              {summary[s].done ? (
                <CheckCircle2Icon className="text-success ml-auto size-4" aria-label="Done" />
              ) : (
                <CircleIcon className="text-muted-foreground ml-auto size-4" aria-label="Not done yet" />
              )}
            </span>
            <span className="text-muted-foreground text-sm">{summary[s].text}</span>
            {next && (
              <Badge variant="outline">
                Planned {dayLabel(next.date)}, {clock(next.startMinutes)}
              </Badge>
            )}
          </button>
        );
      })}
    </nav>
  );
}

/* ── Outline ──────────────────────────────────────────────────────────── */

function OutlineStep({
  view,
  path,
  planned,
  refresh,
  onSaved,
  onDone,
}: {
  view: View;
  path: string;
  planned?: string;
  refresh: QueryKey[];
  onSaved: (outline: NonNullable<View['outline']>) => void;
  onDone: () => void;
}) {
  const saved = useMemo(() => outlineOf(view.outline), [view.outline]);
  const [draft, setDraft] = useState(saved);
  const [picking, setPicking] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const save = useSave();
  const suggest = useSave();
  const confirm = useConfirm();
  const dirty = !sameOutline(draft, saved);
  const allow = useUnsentGuard(dirty);
  // Passages the outline can show: the course's, and those an earlier save cited.
  const passages = useMemo(() => {
    const map = new Map(view.passages.map(p => [p.id, p]));
    for (const s of view.outline?.sections ?? []) for (const p of s.passages) if (!map.has(p.id)) map.set(p.id, p);
    return map;
  }, [view]);
  const setSection = (id: string, patch: Partial<Section>) =>
    setDraft(d => ({ ...d, sections: d.sections.map(s => (s.id === id ? { ...s, ...patch } : s)) }));
  const empty = !draft.claim.trim() && draft.sections.every(s => !s.heading.trim() && !s.point.trim());

  const askRawi = async () => {
    if (
      !empty &&
      !(await confirm({
        title: 'Replace your outline with a suggestion?',
        description: 'Rawi suggests a first outline from your readings. Your changes stay until you save.',
        confirmLabel: 'Suggest an outline',
      }))
    )
      return;
    suggest.run<EssaySuggestion>(
      { path: `${path}/suggestion`, body: { operationId: crypto.randomUUID() } },
      {
        id: `suggest:${crypto.randomUUID()}`,
        onSuccess: s => {
          setDraft({
            claim: s.claim,
            sections: s.sections.map(x => ({
              id: crypto.randomUUID(),
              heading: x.heading,
              point: x.point,
              passageIds: x.passages.map(p => p.id),
            })),
            suggested: true,
          });
          setNote(
            `Rawi suggested this from your readings${s.dropped ? `, and left out ${plural(s.dropped, 'citation')} to passages it was not given` : ''}. Make it yours, then save.`,
          );
        },
      },
    );
  };
  const submit = () => {
    save.run<NonNullable<View['outline']>>(
      {
        path: `${path}/outline`,
        method: 'PUT',
        body: {
          operationId: crypto.randomUUID(),
          expectedRevision: view.outline?.revision ?? 0,
          claim: draft.claim.trim(),
          sections: draft.sections
            .filter(s => s.heading.trim() || s.point.trim() || s.passageIds.length)
            .map(s => ({ ...s, heading: s.heading.trim(), point: s.point.trim() })),
          suggested: draft.suggested,
          ...(planned ? { plannedSessionId: planned } : {}),
        },
      },
      {
        id: `outline:${crypto.randomUUID()}`,
        invalidate: refresh,
        onSuccess: outline => {
          allow();
          setNote('');
          toast.success('Outline saved');
          onSaved(outline);
        },
      },
    );
  };

  return (
    <Section
      title="Outline"
      description="State the claim the essay defends, then the sections that build it. Cite the passages from your readings each section rests on."
      actions={
        <Button variant="secondary" onClick={() => void askRawi()} disabled={suggest.busy || !view.passages.length}>
          <SparklesIcon />
          {suggest.busy ? 'Suggesting' : 'Suggest an outline'}
        </Button>
      }
    >
      {!view.passages.length && (
        <Notice>
          Rawi has no readings for this course yet, so there are no passages to cite.{' '}
          <Link className="underline" to={`/course/${view.course.id}/materials`}>
            Add a reading
          </Link>
        </Notice>
      )}
      {view.passages.length > 0 && !view.scoped && (
        <Notice>
          The essay's topics are not recorded, or no reading teaches them yet, so passages come from the whole course.
        </Notice>
      )}
      {view.passages.length > 0 && !view.question && (
        <Notice>Add the essay question above, and the suggestion answers that question.</Notice>
      )}
      {suggest.error && <p className="text-danger-text text-sm">{suggest.error}</p>}
      {note && <Notice>{note}</Notice>}
      <Field label="Claim" description="One or two sentences: what the essay argues.">
        <Textarea
          value={draft.claim}
          rows={2}
          maxLength={600}
          onChange={e => setDraft(d => ({ ...d, claim: e.target.value }))}
        />
      </Field>
      <ol className="flex flex-col gap-base">
        {draft.sections.map((s, i) => (
          <li key={s.id} className="flex flex-col gap-snug rounded-lg border p-3">
            <div className="flex items-center gap-tight">
              <span className="text-muted-foreground tabular text-sm">Section {i + 1}</span>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                aria-label={`Remove section ${i + 1}`}
                onClick={() => setDraft(d => ({ ...d, sections: d.sections.filter(x => x.id !== s.id) }))}
              >
                <Trash2Icon />
              </Button>
            </div>
            <Field label="Heading">
              <Input value={s.heading} maxLength={160} onChange={e => setSection(s.id, { heading: e.target.value })} />
            </Field>
            <Field label="Point" description="What this section argues, and how it supports the claim.">
              <Textarea
                value={s.point}
                rows={2}
                maxLength={1200}
                onChange={e => setSection(s.id, { point: e.target.value })}
              />
            </Field>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">Passages</span>
              {s.passageIds.length ? (
                <ul className="flex flex-col gap-1.5">
                  {s.passageIds.map(pid => {
                    const p = passages.get(pid);
                    return (
                      <li key={pid} className="bg-surface flex items-start gap-tight rounded-md px-2.5 py-2">
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">
                            {p ? `${p.materialTitle}, ${p.heading}` : 'Passage'}
                          </span>
                          {p && <span className="text-muted-foreground line-clamp-2 text-sm">{p.excerpt}</span>}
                        </div>
                        {p && (
                          <Button variant="ghost" size="sm" asChild>
                            <Link to={readerLink(p)} aria-label={`Read ${p.heading} in ${p.materialTitle}`}>
                              <BookOpenIcon />
                            </Link>
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="Remove passage"
                          onClick={() => setSection(s.id, { passageIds: s.passageIds.filter(x => x !== pid) })}
                        >
                          <Trash2Icon />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground text-sm">No passages cited yet.</p>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="-ml-2 self-start"
                disabled={!view.passages.length || s.passageIds.length >= 12}
                onClick={() => setPicking(s.id)}
              >
                <PlusIcon />
                Cite a passage
              </Button>
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-tight">
        <Button
          variant="ghost"
          disabled={draft.sections.length >= 12}
          onClick={() => setDraft(d => ({ ...d, sections: [...d.sections, blankSection()] }))}
        >
          <PlusIcon />
          Add section
        </Button>
        <span className="ml-auto" />
        <SaveIndicator status={save.status} dirty={dirty} error={save.error} onRetry={save.retry} />
        {view.outline && !dirty && (
          <Button variant="secondary" onClick={onDone}>
            Go to the timed write
          </Button>
        )}
        <Button onClick={submit} disabled={save.busy || !dirty || !draft.claim.trim()}>
          Save outline
        </Button>
      </div>
      {picking && (
        <PassagePicker
          passages={view.passages}
          chosen={draft.sections.find(s => s.id === picking)?.passageIds ?? []}
          onToggle={pid => {
            const s = draft.sections.find(x => x.id === picking)!;
            setSection(picking, {
              passageIds: s.passageIds.includes(pid)
                ? s.passageIds.filter(x => x !== pid)
                : [...s.passageIds, pid].slice(0, 12),
            });
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </Section>
  );
}

function PassagePicker({
  passages,
  chosen,
  onToggle,
  onClose,
}: {
  passages: EssayPassage[];
  chosen: string[];
  onToggle: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = passages.filter(p =>
    words.every(w => `${p.materialTitle} ${p.heading} ${p.excerpt}`.toLowerCase().includes(w)),
  );
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Cite passages</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-snug">
          <Input
            type="search"
            placeholder="Filter by words in the passage"
            aria-label="Filter passages"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <ul className="flex max-h-[55vh] flex-col gap-1.5 overflow-y-auto">
            {shown.map(p => {
              const on = chosen.includes(p.id);
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => onToggle(p.id)}
                    className={cn(
                      'hover:bg-surface flex w-full items-start gap-tight rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30',
                      on && 'border-primary bg-primary-subtle/40',
                    )}
                  >
                    {on ? (
                      <CheckCircle2Icon className="text-primary mt-0.5 size-4 shrink-0" aria-hidden />
                    ) : (
                      <CircleIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
                    )}
                    <span className="flex min-w-0 flex-col">
                      <span className="text-sm font-medium">
                        {p.materialTitle}, {p.heading}
                      </span>
                      <span className="text-muted-foreground line-clamp-3 text-sm">{p.excerpt}</span>
                    </span>
                  </button>
                </li>
              );
            })}
            {!shown.length && <li className="text-muted-foreground text-sm">No passage has those words.</li>}
          </ul>
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The saved outline, read only, beside a timed write. */
function OutlinePanel({ view, onOutline }: { view: View; onOutline: () => void }) {
  const o = view.outline;
  return (
    <aside aria-label="Your outline" className="flex flex-col gap-snug rounded-lg border p-3">
      {view.question && (
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground text-sm">The question</span>
          <p className="text-base whitespace-pre-wrap">{view.question}</p>
        </div>
      )}
      <h3 className="text-md font-semibold">Your outline</h3>
      {o ? (
        <>
          <p className="text-base">{o.claim}</p>
          <ol className="flex flex-col gap-snug">
            {o.sections.map((s, i) => (
              <li key={s.id} className="flex flex-col gap-0.5">
                <span className="text-sm font-medium">
                  {i + 1}. {s.heading}
                </span>
                {s.point && <span className="text-muted-foreground text-sm">{s.point}</span>}
                {s.passages.map(p => (
                  <Link
                    key={p.id}
                    to={readerLink(p)}
                    target="_blank"
                    className="text-sm underline-offset-2 hover:underline"
                  >
                    {p.materialTitle}, {p.heading}
                  </Link>
                ))}
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="text-muted-foreground text-sm">
          No outline yet. A timed write goes better with one.{' '}
          <Button variant="link" size="sm" className="px-0" onClick={onOutline}>
            Build the outline
          </Button>
        </p>
      )}
    </aside>
  );
}

/* ── Timed write ──────────────────────────────────────────────────────── */

function WriteStep({
  view,
  path,
  planned,
  refresh,
  onDraft,
  onFinished,
  onReview,
  onOutline,
}: {
  view: View;
  path: string;
  planned?: string;
  refresh: QueryKey[];
  onDraft: (d: EssayDraft) => void;
  onFinished: (d: EssayDraft) => void;
  onReview: (draftId: string) => void;
  onOutline: () => void;
}) {
  const open = view.drafts.find(d => !d.finishedAt);
  // Opened from a planned timed write, the timer runs for that session's length.
  const session = view.sessions.find(s => s.id === planned && s.step === 'write');
  const [minutes, setMinutes] = useState<number | null>(
    session ? Math.min(240, Math.max(5, session.durationMinutes)) : DEFAULT_MINUTES,
  );
  const start = useSave();
  const finished = view.drafts.filter(d => d.finishedAt);
  if (open)
    return (
      <Writer
        key={open.id}
        draft={open}
        view={view}
        planned={planned}
        refresh={refresh}
        onFinished={onFinished}
        onOutline={onOutline}
      />
    );
  return (
    <div className="grid gap-section lg:grid-cols-[minmax(0,1fr)_20rem]">
      <Section
        title="Timed write"
        description="Write the essay, or the part you choose, under a timer, as you would on the day. The text saves as you go, and the timer keeps running if you leave."
      >
        <div className="flex flex-wrap items-end gap-tight">
          <Field label="Minutes">
            <NumberField value={minutes} onValueChange={setMinutes} min={5} max={240} step={5} suffix="min" />
          </Field>
          <Button
            disabled={start.busy || !minutes}
            onClick={() =>
              start.run<EssayDraft>(
                {
                  path: `${path}/drafts`,
                  body: {
                    id: crypto.randomUUID(),
                    minutes: minutes ?? DEFAULT_MINUTES,
                    ...(planned ? { plannedSessionId: planned } : {}),
                  },
                },
                { id: `draft:${crypto.randomUUID()}`, invalidate: refresh, onSuccess: onDraft },
              )
            }
          >
            <TimerIcon />
            Start the timer
          </Button>
        </div>
        {start.error && <p className="text-danger-text text-sm">{start.error}</p>}
        {finished.length > 0 && (
          <div className="flex flex-col gap-snug">
            <h3 className="text-md font-semibold">Your drafts</h3>
            <ul className="divide-y border-y">
              {finished.map(d => (
                <li key={d.id} className="flex flex-col gap-1 py-2.5">
                  <div className="flex flex-wrap items-center gap-tight">
                    <span className="text-base font-medium">
                      {new Date(d.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
                    </span>
                    <span className="text-muted-foreground text-sm">
                      {plural(d.words, 'word')} in a {d.minutes} minute write
                    </span>
                    {d.check ? <Badge variant="success">Checked</Badge> : <Badge>Not checked</Badge>}
                  </div>
                  <details>
                    <summary className="text-muted-foreground cursor-pointer text-sm">Read the draft</summary>
                    <p className="mt-1 whitespace-pre-wrap text-base">{d.text || 'Nothing was written.'}</p>
                  </details>
                  <Button variant="link" size="sm" className="self-start px-0" onClick={() => onReview(d.id)}>
                    {d.check ? 'Self-check and tutor feedback' : 'Check it and ask for feedback'}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>
      <OutlinePanel view={view} onOutline={onOutline} />
    </div>
  );
}

/** A timed write in progress. Saves every few seconds while the text changes, and once at the end. */
function Writer({
  draft,
  view,
  planned,
  refresh,
  onFinished,
  onOutline,
}: {
  draft: EssayDraft;
  view: View;
  planned?: string;
  refresh: QueryKey[];
  onFinished: (d: EssayDraft) => void;
  onOutline: () => void;
}) {
  const [text, setText] = useState(draft.text);
  const [now, setNow] = useState(() => Date.now());
  const savedText = useRef(draft.text);
  const finishing = useRef(false);
  const auto = useSave();
  const finish = useSave();
  const left = secondsLeft(draft, now);
  const dirty = text !== savedText.current;
  const allow = useUnsentGuard(dirty || !finishing.current);

  const sendFinish = (value: string) => {
    finishing.current = true;
    finish.run<EssayDraft>(
      {
        path: `/v1/essay-drafts/${draft.id}`,
        method: 'PUT',
        body: { text: value, finish: true, ...(planned ? { plannedSessionId: planned } : {}) },
      },
      {
        id: `finish:${draft.id}`,
        invalidate: refresh,
        onSuccess: saved => {
          savedText.current = value;
          allow();
          toast.success('Draft saved. Rate it against the rubric next.');
          onFinished(saved);
        },
      },
    );
  };
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // Saves the text every 15 seconds when it changed. The timer renders every second, so the latest
  // text and save are read from refs rather than from a closure.
  const latest = useRef({ text, auto });
  latest.current = { text, auto };
  useEffect(() => {
    const t = setInterval(() => {
      const { text: value, auto: save } = latest.current;
      if (finishing.current || value === savedText.current || save.busy) return;
      save.run(
        { path: `/v1/essay-drafts/${draft.id}`, method: 'PUT', body: { text: value } },
        { id: `auto:${draft.id}:${Date.now()}`, onSuccess: () => (savedText.current = value) },
      );
    }, 15_000);
    return () => clearInterval(t);
  }, [draft.id]);
  // Time is up: the draft is finished with what was written.
  useEffect(() => {
    if (left === 0 && !finishing.current) sendFinish(text);
  });

  const m = Math.floor(left / 60),
    s = left % 60;
  return (
    <div className="grid gap-section lg:grid-cols-[minmax(0,1fr)_20rem]">
      <section aria-label="Timed write" className="flex flex-col gap-snug">
        <div className="flex flex-wrap items-center gap-tight">
          <span
            role="timer"
            aria-label={`${plural(m, 'minute')} ${plural(s, 'second')} left`}
            className={cn('tabular text-2xl font-semibold', left <= 300 && 'text-warning-text')}
          >
            {String(m).padStart(2, '0')}:{String(s).padStart(2, '0')}
          </span>
          <span className="text-muted-foreground text-sm">{plural(countWords(text), 'word')}</span>
          <span className="ml-auto" />
          <SaveIndicator
            status={finish.status !== 'idle' ? finish.status : auto.status}
            dirty={dirty}
            error={finish.error || auto.error}
            onRetry={finish.error ? finish.retry : auto.retry}
          />
          <Button onClick={() => sendFinish(text)} disabled={finish.busy || finishing.current}>
            Finish
          </Button>
        </div>
        <Textarea
          aria-label="Your essay"
          value={text}
          readOnly={left === 0 || finishing.current}
          onChange={e => setText(e.target.value)}
          className="min-h-[55vh] font-serif text-md leading-relaxed"
          placeholder="Start with your claim."
          autoFocus
        />
        {left === 0 && <Notice>Time is up. Your draft is saved as it stands.</Notice>}
      </section>
      <OutlinePanel view={view} onOutline={onOutline} />
    </div>
  );
}

/* ── Self-check ───────────────────────────────────────────────────────── */

function CheckStep({
  view,
  planned,
  initialDraft,
  refresh,
  onDraft,
  onWrite,
}: {
  view: View;
  planned?: string;
  initialDraft?: string;
  refresh: QueryKey[];
  onDraft: (d: EssayDraft) => void;
  onWrite: () => void;
}) {
  const finished = view.drafts.filter(d => d.finishedAt);
  const [draftId, setDraftId] = useState(
    finished.find(d => d.id === initialDraft)?.id ?? finished.find(d => !d.check)?.id ?? finished[0]?.id ?? '',
  );
  const draft = finished.find(d => d.id === draftId);
  // The paragraph last asked about opens with its feedback, so a reload shows it again.
  const [picked, setPicked] = useState<number | null>(() => draft?.feedback.at(-1)?.paragraph ?? null);
  const paragraphs = useMemo(() => paragraphsOf(draft?.text ?? ''), [draft?.text]);
  if (!draft)
    return (
      <Section title="Self-check">
        <p className="text-muted-foreground text-base">
          Finish a timed write first, then rate it here against the rubric.
        </p>
        <Button className="self-start" onClick={onWrite}>
          Go to the timed write
        </Button>
      </Section>
    );
  return (
    <div className="grid gap-section lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-section">
        <CheckForm
          key={draft.id}
          view={view}
          draft={draft}
          planned={planned}
          refresh={refresh}
          onSaved={onDraft}
          onWrite={onWrite}
        />
        <FeedbackSection
          key={`feedback:${draft.id}`}
          draft={draft}
          paragraphs={paragraphs}
          picked={picked}
          onPick={setPicked}
          refresh={refresh}
          onSaved={onDraft}
        />
      </div>
      <aside
        aria-label="The draft"
        className="flex flex-col gap-snug rounded-lg border p-3 lg:sticky lg:top-4 lg:self-start"
      >
        {finished.length > 1 && (
          <Field label="Draft">
            <Select
              value={draftId}
              onValueChange={id => {
                setDraftId(id);
                setPicked(finished.find(d => d.id === id)?.feedback.at(-1)?.paragraph ?? null);
              }}
              options={finished.map(d => ({
                value: d.id,
                label: `${new Date(d.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${plural(d.words, 'word')}${d.check ? ', checked' : ''}`,
              }))}
            />
          </Field>
        )}
        <h3 className="text-md font-semibold">
          Your draft, {plural(draft.words, 'word')} in a {draft.minutes} minute write
        </h3>
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto font-serif text-base">
          {paragraphs.length ? (
            paragraphs.map((p, i) => (
              <p key={i} className={cn('rounded-sm px-1 whitespace-pre-wrap', picked === i && 'bg-primary-subtle/60')}>
                {p}
              </p>
            ))
          ) : (
            <p>Nothing was written.</p>
          )}
        </div>
      </aside>
    </div>
  );
}

/* ── Tutor feedback on a paragraph ────────────────────────────────────── */

/**
 * Pick a paragraph of a finished draft and the tutor reads it against the rubric. The feedback is
 * saved with the draft. It says what to change and never hands back new wording.
 */
function FeedbackSection({
  draft,
  paragraphs,
  picked,
  onPick,
  refresh,
  onSaved,
}: {
  draft: EssayDraft;
  paragraphs: string[];
  picked: number | null;
  onPick: (paragraph: number) => void;
  refresh: QueryKey[];
  onSaved: (d: EssayDraft) => void;
}) {
  const ask = useSave();
  const [asked, setAsked] = useState<{ paragraph: number; id: string } | null>(null);
  const [source, setSource] = useState<{ feedback: EssayFeedback; index: number } | null>(null);
  // Later entries are newer, so each paragraph keeps its latest feedback.
  const latest = useMemo(() => new Map(draft.feedback.map(f => [f.paragraph, f])), [draft.feedback]);
  // Waiting lasts until the draft shows the feedback asked for, so the button does not come back
  // while the page reloads the draft and invite a second request.
  const waiting = !!asked && !ask.error && !draft.feedback.some(f => f.id === asked.id);
  const text = picked === null ? undefined : paragraphs[picked];
  const words = text ? countWords(text) : 0;
  const fits = words >= FEEDBACK_WORDS.least && words <= FEEDBACK_WORDS.most;
  const feedback = picked === null ? undefined : latest.get(picked);
  const request = (paragraph: number) => {
    const id = crypto.randomUUID();
    setAsked({ paragraph, id });
    ask.run<EssayDraft>(
      { path: `/v1/essay-drafts/${draft.id}/feedback`, body: { operationId: id, paragraph } },
      { id: `feedback:${id}`, invalidate: refresh, onSuccess: onSaved },
    );
  };
  if (!paragraphs.length) return null;

  return (
    <Section
      title="Tutor feedback on a paragraph"
      description="Pick a paragraph and the tutor reads it against the rubric: what already works, the change that would help most, and passages from your readings that would back it up. It says what to change and leaves the writing to you."
    >
      <ol aria-label="Paragraphs of the draft" className="flex flex-col gap-1.5">
        {paragraphs.map((p, i) => {
          const n = countWords(p);
          return (
            <li key={i}>
              <button
                type="button"
                aria-pressed={picked === i}
                onClick={() => onPick(i)}
                className={cn(
                  'hover:bg-surface flex w-full items-start gap-tight rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30',
                  picked === i && 'border-primary bg-primary-subtle/40',
                )}
              >
                <span className="text-muted-foreground tabular w-5 shrink-0 text-sm">{i + 1}</span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="line-clamp-2 text-sm">{p}</span>
                  <span className="text-muted-foreground text-xs">
                    {plural(n, 'word')}
                    {n < FEEDBACK_WORDS.least ? ', too short for feedback' : ''}
                  </span>
                </span>
                {latest.has(i) && <Badge variant="accent">Feedback</Badge>}
              </button>
            </li>
          );
        })}
      </ol>
      {picked !== null && text && (
        <div className="flex flex-col gap-base rounded-lg border p-3">
          <div className="flex flex-wrap items-center gap-tight">
            <h3 className="text-md font-semibold">Paragraph {picked + 1}</h3>
            <span className="ml-auto" />
            {feedback && fits && (
              <Button variant="ghost" size="sm" disabled={waiting} onClick={() => request(picked)}>
                Ask again
              </Button>
            )}
          </div>
          {waiting && asked?.paragraph === picked ? (
            <p role="status" className="text-muted-foreground text-sm">
              The tutor is reading paragraph {picked + 1} against the rubric.
            </p>
          ) : (
            !feedback &&
            (fits ? (
              <Button className="self-start" disabled={waiting} onClick={() => request(picked)}>
                <MessageSquareTextIcon />
                Ask the tutor about this paragraph
              </Button>
            ) : (
              <p className="text-muted-foreground text-sm">
                {words < FEEDBACK_WORDS.least
                  ? `Feedback needs a paragraph of at least ${FEEDBACK_WORDS.least} words, and this one has ${words}.`
                  : `Feedback reads paragraphs of up to ${FEEDBACK_WORDS.most} words, and this one has ${words}. Start a new line for each paragraph in your next write.`}
              </p>
            ))
          )}
          {ask.error && asked?.paragraph === picked && (
            <p className="text-danger-text text-sm">
              {ask.error}{' '}
              <Button variant="link" size="sm" className="px-0" onClick={ask.retry}>
                Try again
              </Button>
            </p>
          )}
          {feedback && <FeedbackView feedback={feedback} onSource={index => setSource({ feedback, index })} />}
        </div>
      )}
      <Sheet
        open={!!source}
        onOpenChange={open => {
          if (!open) setSource(null);
        }}
      >
        <SheetContent size="lg" aria-describedby={undefined}>
          {source && (
            <SourcePanel
              citations={source.feedback.sources}
              index={source.index}
              onIndex={index => setSource({ ...source, index })}
            />
          )}
        </SheetContent>
      </Sheet>
    </Section>
  );
}

/** The tutor's feedback on a paragraph. `[n]` marks open the cited passage, as in a tutor reply. */
function FeedbackView({ feedback, onSource }: { feedback: EssayFeedback; onSource: (index: number) => void }) {
  const count = feedback.sources.length;
  const point = (p: FeedbackPoint, i: number) => (
    <li key={i} className="flex flex-col gap-1">
      <Badge variant="outline" className="self-start">
        {p.criterion}
      </Badge>
      <Prose
        text={renderCitations(p.text, count)}
        size="compact"
        onCitation={count ? n => feedback.sources[n - 1] && onSource(n - 1) : undefined}
      />
    </li>
  );
  return (
    <div className="flex flex-col gap-base">
      <span className="text-muted-foreground text-sm">
        <span className="font-medium">Rawi tutor</span>,{' '}
        {new Date(feedback.at).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}
      </span>
      {feedback.strengths.length > 0 && (
        <div className="flex flex-col gap-snug">
          <h4 className="text-base font-semibold">What works</h4>
          <ul className="flex flex-col gap-snug">{feedback.strengths.map(point)}</ul>
        </div>
      )}
      {feedback.changes.length > 0 && (
        <div className="flex flex-col gap-snug">
          <h4 className="text-base font-semibold">What would help most</h4>
          <ol className="flex flex-col gap-snug">{feedback.changes.map(point)}</ol>
        </div>
      )}
      <div className="flex flex-col gap-snug">
        <h4 className="text-base font-semibold">Passages that would support it</h4>
        {feedback.support.length ? (
          <ul className="flex flex-col gap-1.5">
            {feedback.support.map(s => {
              const p = feedback.sources[s.source - 1];
              if (!p) return null;
              return (
                <li key={s.source}>
                  <button
                    type="button"
                    onClick={() => onSource(s.source - 1)}
                    className="hover:bg-surface flex w-full flex-col gap-0.5 rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
                  >
                    <span className="flex items-start gap-tight text-sm font-medium">
                      <span className="text-primary-text tabular">[{s.source}]</span>
                      <span>
                        {p.materialTitle}, {p.heading}
                      </span>
                    </span>
                    <span className="text-base">{s.use}</span>
                    <span className="text-muted-foreground line-clamp-2 text-sm">{p.excerpt}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-muted-foreground text-sm">
            The tutor found no passage in your readings that backs this paragraph up.
          </p>
        )}
      </div>
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        {count > 0 && (
          <button
            type="button"
            className="text-primary-text hover:bg-primary-subtle inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs"
            onClick={() => onSource(0)}
          >
            <BookOpenIcon className="size-3.5" aria-hidden />
            {count === 1 ? '1 source' : `${count} sources`}
          </button>
        )}
        {feedback.dropped > 0 && (
          <span>
            {feedback.dropped === 1
              ? 'One citation did not match your materials and was removed.'
              : `${feedback.dropped} citations did not match your materials and were removed.`}
          </span>
        )}
      </div>
    </div>
  );
}

function CheckForm({
  view,
  draft,
  planned,
  refresh,
  onSaved,
  onWrite,
}: {
  view: View;
  draft: EssayDraft;
  planned?: string;
  refresh: QueryKey[];
  onSaved: (d: EssayDraft) => void;
  onWrite: () => void;
}) {
  const [editing, setEditing] = useState(!draft.check);
  const rubric = editing || !draft.check ? view.rubric.criteria : draft.check.rubric;
  const [ratings, setRatings] = useState<Record<string, RubricScore>>(() =>
    Object.fromEntries((draft.check?.ratings ?? []).map(r => [r.criterionId, r.score])),
  );
  const [note, setNote] = useState(draft.check?.note ?? '');
  const save = useSave();
  const complete = rubric.every(c => ratings[c.id]);
  const dirty =
    editing &&
    (Object.keys(ratings).length > 0 || note !== (draft.check?.note ?? '')) &&
    JSON.stringify(ratings) !==
      JSON.stringify(Object.fromEntries((draft.check?.ratings ?? []).map(r => [r.criterionId, r.score])));
  const allow = useUnsentGuard(dirty);

  if (draft.check && !editing) {
    const work = toWorkOn(draft.check);
    return (
      <Section
        title="Self-check"
        description={`Rated on ${new Date(draft.check.at).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}.`}
        actions={
          <Button variant="ghost" onClick={() => setEditing(true)}>
            Rate again
          </Button>
        }
      >
        {work.length ? (
          <div className="flex flex-col gap-snug">
            <h3 className="text-md font-semibold">Work on these next</h3>
            <ol className="flex flex-col gap-snug">
              {work.map(c => {
                const score = draft.check!.ratings.find(r => r.criterionId === c.id)!.score;
                return (
                  <li key={c.id} className="flex flex-col gap-0.5 rounded-lg border p-3">
                    <span className="flex items-center gap-tight">
                      <span className="text-base font-medium">{c.title}</span>
                      <Badge variant={score === 1 ? 'warning' : 'neutral'}>{SCORE_LABEL[score]}</Badge>
                    </span>
                    {c.description && <span className="text-muted-foreground text-sm">{c.description}</span>}
                  </li>
                );
              })}
            </ol>
          </div>
        ) : (
          <Notice>Every line of the rubric is a Yes. Another timed write will show whether it holds.</Notice>
        )}
        <ul className="flex flex-col gap-1">
          {draft.check.rubric
            .filter(c => !work.includes(c))
            .map(c => (
              <li key={c.id} className="text-muted-foreground flex items-center gap-tight text-sm">
                <CheckCircle2Icon className="text-success size-4" aria-hidden />
                {c.title}
              </li>
            ))}
        </ul>
        {draft.check.note && <p className="text-base whitespace-pre-wrap">{draft.check.note}</p>}
        <Button variant="secondary" className="self-start" onClick={onWrite}>
          Write again
        </Button>
      </Section>
    );
  }

  return (
    <Section
      title="Self-check"
      description={
        view.rubric.fromSyllabus
          ? 'Rate your draft against the marking criteria in your syllabus.'
          : 'Your syllabus states no marking criteria, so Rawi uses a short rubric for university essays.'
      }
    >
      <ol className="flex flex-col gap-base">
        {rubric.map(c => (
          <li key={c.id} className="flex flex-col gap-snug rounded-lg border p-3">
            <div className="flex flex-col gap-0.5">
              <span id={`criterion-${c.id}`} className="text-base font-medium">
                {c.title}
              </span>
              {c.description && <span className="text-muted-foreground text-sm">{c.description}</span>}
            </div>
            <RadioGroup
              aria-labelledby={`criterion-${c.id}`}
              className="flex-row flex-wrap gap-base"
              value={ratings[c.id] ? String(ratings[c.id]) : ''}
              onValueChange={value => setRatings(r => ({ ...r, [c.id]: Number(value) as RubricScore }))}
              options={([1, 2, 3] as const).map(n => ({ value: String(n), label: SCORE_LABEL[n] }))}
            />
          </li>
        ))}
      </ol>
      <Field label="Note to yourself" optional>
        <Textarea value={note} rows={2} maxLength={2000} onChange={e => setNote(e.target.value)} />
      </Field>
      <div className="flex flex-wrap items-center gap-tight">
        <span className="ml-auto" />
        <SaveIndicator status={save.status} dirty={dirty} error={save.error} onRetry={save.retry} />
        {draft.check && (
          <Button variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        )}
        <Button
          disabled={!complete || save.busy}
          onClick={() =>
            save.run<EssayDraft>(
              {
                path: `/v1/essay-drafts/${draft.id}/check`,
                method: 'PUT',
                body: {
                  operationId: crypto.randomUUID(),
                  ratings: rubric.map(c => ({ criterionId: c.id, score: ratings[c.id]! })),
                  ...(note.trim() ? { note: note.trim() } : {}),
                  ...(planned ? { plannedSessionId: planned } : {}),
                },
              },
              {
                id: `check:${crypto.randomUUID()}`,
                invalidate: refresh,
                onSuccess: saved => {
                  allow();
                  onSaved(saved);
                  setEditing(false);
                },
              },
            )
          }
        >
          Save self-check
        </Button>
      </div>
    </Section>
  );
}

import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BookOpenIcon,
  ChevronRightIcon,
  CombineIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
  SettingsIcon,
  Trash2Icon,
  UploadIcon,
  WaypointsIcon,
} from 'lucide-react';
import type { Course } from '@shared/contracts/workspace';
import type { CorrectionResult, OutlineCorrection, OutlineTopic, OutlineView } from '@shared/contracts/outline';

import { DueLabel, MODE_LABEL, VERSION_STATUS_LABEL, formatRelative, formatRelativeInline } from '@/components/domain';
import { useArchived } from '@/lib/shell';
import { Page, PageHeader, Section } from '@/components/layout';
import { ErrorState, LoadingState, PageLoading } from '@/components/states';
import { useConfirm } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  RowActions,
} from '@/components/ui/dropdown-menu';
import { Field, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { lastStudied, type ProgressData } from '@/features/progress/parts';
import { STATE_LABEL, studyPlan, topicPath, type PlanTopic, type StudyPlan } from '@/features/study/plan';
import { CountMeter, HabitWeek, TopicMark } from '@/features/study/parts';
import { useTopicPractice } from '@/features/study/practise';
import { notUploaded, outstanding, QueueRow, unsettled, useUploadQueue } from '@/features/materials/queue';
import { ACCEPT, MAX_BATCH, checkFile, dragHasFiles, hashFile, titleFromName } from '@/features/materials/upload';
import { FirstWeek, JOB_LINE, READING_STAGE } from '@/features/courses/FirstWeek';
import { useApi, useSave } from '@/lib/data';
import { keys } from '@/lib/query';
import { cn } from '@/lib/utils';

type Change = OutlineCorrection extends infer C
  ? C extends unknown
    ? Omit<C, 'operationId' | 'expectedRevision'>
    : never
  : never;
const placeLink = (p: { materialId: string; versionId: string; blockId: string | null }) =>
  `/materials/${p.materialId}/versions/${p.versionId}${p.blockId ? `#block-${p.blockId}` : ''}`;

/**
 * Course page: the study plan. Progress through the topics, the path of topics with the next one
 * open, the habit and what is due beside it, and the syllabus and materials it is made from.
 */
export function CourseOverview() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const queue = useUploadQueue();
  const data = useApi<ProgressData>('/v1/progress');
  const course = useApi<{ course: Course }>(`/v1/courses/${id}/topics`);
  const incoming = queue.items.filter(i => i.courseId === id && unsettled(i));
  // The end of a new account's setup: the reading, the topics and the first week's plan, then Home.
  const [params] = useSearchParams();
  const setup = params.get('setup') === '1';
  const [polling, setPolling] = useState(setup);
  const outline = useApi<OutlineView>(`/v1/courses/${id}/outline`, {
    refetchInterval: polling ? 3000 : undefined,
    refetchIntervalInBackground: true,
  });
  const view = outline.data;
  const syllabusConverting =
    view?.syllabus?.version?.status === 'pending' || view?.syllabus?.version?.status === 'processing';
  const reading = view?.reading.length ?? 0;
  useEffect(() => {
    setPolling(setup || !!view?.pending || syllabusConverting || incoming.length > 0 || reading > 0);
  }, [setup, view?.pending, syllabusConverting, incoming.length, reading]);
  // A file that just became readable may have queued an outline job, so read the outline again.
  const readyFiles = queue.items
    .filter(i => i.courseId === id && i.stage === 'ready')
    .map(i => i.id)
    .join(',');
  useEffect(() => {
    if (readyFiles) void outline.refetch();
  }, [readyFiles]); // eslint-disable-line react-hooks/exhaustive-deps
  // One toast when a job finishes outlining the course while this page is open, like the upload toasts.
  const opened = useRef(new Date().toISOString());
  const seen = useRef<{ latest: string | null } | null>(null);
  useEffect(() => {
    if (!view) return;
    const before = seen.current;
    if (
      before &&
      !view.pending &&
      view.latest &&
      view.latest.id !== before.latest &&
      view.latest.finishedAt >= opened.current
    ) {
      if (view.latest.failure) toast.error('The outline could not be updated', { description: view.latest.failure });
      else if (view.latest.result?.topics)
        toast.success(`Outline ready, ${view.topics.length} ${view.topics.length === 1 ? 'topic' : 'topics'}`);
      void data.refetch();
      void course.refetch();
    }
    if (!view.pending) seen.current = { latest: view.latest?.id ?? null };
    else seen.current ??= { latest: null };
  }, [view, data, course]);
  const save = useSave();
  if (data.isPending || course.isPending)
    return (
      <Page>
        <PageLoading label="Loading course" />
      </Page>
    );
  if (course.error || data.error)
    return (
      <Page>
        <ErrorState
          error={course.error ?? data.error}
          onRetry={() => {
            void course.refetch();
            void data.refetch();
          }}
        />
      </Page>
    );
  const row = data.data,
    info = course.data.course;
  const run = row.runs.find(r => r.courseId === id);
  const plan = view ? studyPlan(view.topics, row.mastery) : null;
  // Finished practice and finished tutor sessions, newest first.
  const recent = [
    ...row.attempts
      .filter(a => a.courseId === id && a.completedAt)
      .map(a => ({
        key: a.id,
        to: `/attempts/${a.id}`,
        title: a.title,
        at: a.completedAt!,
        kind: MODE_LABEL[a.mode],
        score: a.marksAvailable ? `${a.marksAwarded} of ${a.marksAvailable}` : null,
      })),
    ...row.tutorActivity
      .filter(s => s.courseId === id && s.completedAt)
      .map(s => ({
        key: s.id,
        to: `/tutor/${s.id}`,
        title: s.title,
        at: String(s.completedAt),
        kind: 'Tutor session',
        score: null,
      })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 4);
  const due = row.due.filter(d => d.courseId === id).slice(0, 5);
  const upcoming = row.assessments
    .filter(a => a.courseId === id)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 4);
  const uploads = view && (
    <div className="grid gap-base md:grid-cols-2">
      <SyllabusSlot view={view} onChanged={() => void outline.refetch()} onView={outline.setData} />
      <MaterialsTarget courseId={id} />
    </div>
  );
  const archive = async () => {
    if (
      !info.archived &&
      !(await confirm({
        title: `Archive ${info.name}?`,
        description:
          'It leaves your active courses and can be read but not changed. Everything in it is kept, and you can restore it any time.',
        confirmLabel: 'Archive course',
      }))
    )
      return;
    save.run<Course>(
      {
        path: `/v1/courses/${id}`,
        method: 'PATCH',
        body: { operationId: crypto.randomUUID(), archived: !info.archived, expectedRevision: info.revision },
      },
      {
        id: `archive:${info.revision}`,
        invalidate: [keys.courses.all, keys.progress],
        onSuccess: saved => {
          course.setData({ ...course.data, course: saved });
          toast.success(saved.archived ? 'Course archived' : 'Course restored');
        },
      },
    );
  };
  const current = plan?.current;
  return (
    <Page>
      <PageHeader
        display
        title={info.name}
        description={info.description || undefined}
        actions={
          <>
            {info.archived && <Badge>Archived</Badge>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="icon" aria-label="Course options">
                  <MoreHorizontalIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => navigate(`/course/${id}/settings`)}>
                  <SettingsIcon />
                  Course settings
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={save.busy} onSelect={() => void archive()}>
                  {info.archived ? (
                    <>
                      <ArchiveRestoreIcon />
                      Restore course
                    </>
                  ) : (
                    <>
                      <ArchiveIcon />
                      Archive course
                    </>
                  )}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {current && (
              <Button asChild size="lg">
                <Link to={topicPath(id, current.topic.id)}>
                  Continue
                  <ArrowRightIcon />
                </Link>
              </Button>
            )}
          </>
        }
      />
      {save.error && <ErrorState title="The course was not updated" detail={save.error} onRetry={save.retry} />}
      {setup && <FirstWeek courseId={id} courseName={info.name} view={view} />}
      {/* Adding files leads only while the course has no topics. Setup shows its own progress instead. */}
      {view && !view.topics.length && !setup && uploads}
      {plan && plan.total > 0 && (
        <div className="grid gap-x-section gap-y-base border-y py-base sm:grid-cols-2">
          <CountMeter label="Learned topics" value={plan.learned} total={plan.total} />
          <CountMeter label="Secure topics" value={plan.secure} total={plan.total} />
        </div>
      )}
      <div className="grid items-start gap-section lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="flex min-w-0 flex-col gap-section">
          {outline.error ? (
            <ErrorState error={outline.error} onRetry={() => void outline.refetch()} />
          ) : !view || !plan ? (
            <LoadingState lines={4} label="Loading the study plan" />
          ) : (
            <OutlineSection
              view={view}
              plan={plan}
              quiet={setup}
              evidence={row.evidence}
              onView={next => {
                outline.setData(next);
                void data.refetch();
              }}
            />
          )}
        </div>
        <aside className="flex flex-col gap-base [&>*+*]:border-t [&>*+*]:pt-base" aria-label="Your study">
          <div className="bg-card rounded-lg border p-4 shadow-raised">
            <HabitWeek streak={row.streak} studiedToday={row.studiedToday} week={row.week} />
          </div>
          {run && (
            <RailBlock title="Practice in progress">
              <Link to={`/runs/${run.id}`} className="hover:bg-accent -mx-2 flex flex-col rounded-md px-2 py-1.5">
                <span className="truncate text-base font-medium">{run.title}</span>
                <span className="text-muted-foreground text-sm">
                  {run.answered} of {run.total} answered
                </span>
              </Link>
            </RailBlock>
          )}
          <RailBlock title="Due for review">
            {due.length ? (
              <ul className="flex flex-col">
                {due.map(d => (
                  <li key={d.topicId}>
                    <Link
                      to={topicPath(id, d.topicId)}
                      className="hover:bg-accent -mx-2 flex flex-col rounded-md px-2 py-1.5"
                    >
                      <span className="truncate text-base">
                        {row.topics.find(t => t.id === d.topicId)?.title ?? 'Topic'}
                      </span>
                      <span className="text-muted-foreground text-sm">
                        {d.daysSince === 0
                          ? 'Studied today, due again'
                          : d.daysSince === 1
                            ? '1 day since you studied it'
                            : `${d.daysSince} days since you studied it`}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">Nothing due.</p>
            )}
          </RailBlock>
          <RailBlock title="Upcoming assessments">
            {upcoming.length ? (
              <ul className="flex flex-col gap-1">
                {upcoming.map(a => (
                  <li key={a.id} className="flex items-baseline justify-between gap-snug">
                    <Link
                      to={a.type === 'essay' ? `/course/${id}/essays/${a.id}` : '/planner'}
                      className="min-w-0 truncate text-base hover:underline"
                    >
                      {a.title}
                    </Link>
                    <DueLabel date={a.date} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">None planned.</p>
            )}
          </RailBlock>
          {/* The map earns its place once one topic builds on another. Until then it repeats this list. */}
          {plan && plan.total > 1 && view?.topics.some(t => t.buildsOn.length > 0) && (
            <Link
              to={`/course/${id}/map`}
              className="hover:bg-accent flex items-center gap-snug rounded-lg border px-4 py-3 transition-colors"
            >
              <WaypointsIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-base font-medium">Knowledge map</span>
                <span className="text-muted-foreground text-sm">How the topics build on each other</span>
              </span>
              <ArrowRightIcon className="text-muted-foreground size-4" aria-hidden />
            </Link>
          )}
          {recent.length > 0 && (
            <RailBlock title="Recent activity">
              <ul className="flex flex-col">
                {recent.map(a => (
                  <li key={a.key}>
                    <Link to={a.to} className="hover:bg-accent -mx-2 flex flex-col rounded-md px-2 py-1.5">
                      <span className="truncate text-base">{a.title}</span>
                      <span className="text-muted-foreground text-sm">
                        {a.kind} · {formatRelative(a.at)}
                        {a.score ? ` · ${a.score}` : ''}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </RailBlock>
          )}
        </aside>
      </div>
      {view && view.topics.length > 0 && uploads}
    </Page>
  );
}

/** A titled block in the course page's side rail. */
function RailBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-tight">
      <h2 className="text-muted-foreground text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

/** A drop target that also works from the keyboard, through its button. */
function DropTarget({
  title,
  hint,
  multiple,
  onFiles,
  children,
  busy,
}: {
  title: string;
  hint: string;
  multiple: boolean;
  onFiles: (files: File[]) => void;
  children?: ReactNode;
  busy?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  // Nothing is added to an archived course.
  const archived = useArchived();
  const drop = (e: DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    onFiles(Array.from(e.dataTransfer.files));
  };
  if (archived) return null;
  return (
    <section
      aria-label={title}
      onDragOver={e => {
        if (dragHasFiles(e)) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
      className={cn(
        'flex flex-col gap-snug rounded-lg border border-dashed p-4 transition-colors',
        over ? 'border-primary bg-primary-subtle' : 'bg-surface',
      )}
    >
      <div className="flex items-center gap-2">
        <h2 className="text-md flex-1 font-semibold">{title}</h2>
        <Button variant="secondary" size="sm" loading={busy} onClick={() => input.current?.click()}>
          <UploadIcon />
          {over ? 'Drop to add' : multiple ? 'Choose files' : 'Choose a file'}
        </Button>
        <input
          ref={input}
          type="file"
          multiple={multiple}
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          accept={ACCEPT}
          onChange={e => {
            onFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </div>
      <p className="text-muted-foreground text-sm">{hint}</p>
      {children}
    </section>
  );
}

/** Queue files from a drop, flagging any that cannot be uploaded. */
function useQueueFiles(courseId: string) {
  const queue = useUploadQueue();
  const [problem, setProblem] = useState('');
  const [hashing, setHashing] = useState(false);
  const add = async (files: File[], kind: 'syllabus' | 'material', material?: OutlineView['syllabus']) => {
    const chosen = kind === 'syllabus' ? files.slice(0, 1) : files.slice(0, MAX_BATCH);
    const accepted = chosen.flatMap(file => {
      const checked = checkFile(file);
      return 'reason' in checked ? [] : [{ file, type: checked.type }];
    });
    const refused = chosen.filter(f => !accepted.some(a => a.file === f));
    setProblem(
      refused.length
        ? `${refused.map(f => f.name).join(', ')}: use PDF, Word, PowerPoint, Markdown or text within the size limit.`
        : kind === 'syllabus' && files.length > 1
          ? 'The syllabus is one file. The first one was used.'
          : '',
    );
    if (!accepted.length) return;
    setHashing(true);
    try {
      queue.enqueue(
        await Promise.all(
          accepted.map(async ({ file, type }) => ({
            courseId,
            file,
            type,
            checksum: await hashFile(file),
            title: material?.material.title ?? titleFromName(file.name),
            kind:
              kind === 'syllabus'
                ? ('syllabus' as const)
                : type === 'pptx'
                  ? ('slides' as const)
                  : ('reading' as const),
            ...(material ? { material: material.material } : {}),
          })),
        ),
      );
    } finally {
      setHashing(false);
    }
  };
  return { add, problem, hashing };
}

/** The syllabus slot: a drop zone when empty, its conversion status, then the ready syllabus. */
function SyllabusSlot({
  view,
  onChanged,
  onView,
}: {
  view: OutlineView;
  onChanged: () => void;
  onView: (view: OutlineView) => void;
}) {
  const queue = useUploadQueue();
  const files = useQueueFiles(view.course.id);
  const read = useSave();
  const syllabus = view.syllabus;
  const moving = queue.items.filter(i => i.courseId === view.course.id && i.kind === 'syllabus' && unsettled(i));
  // A file that never arrived stays here for Retry, beside the syllabus the course already has.
  const failed = queue.items.filter(i => i.courseId === view.course.id && i.kind === 'syllabus' && notUploaded(i));
  useEffect(() => {
    if (moving.some(i => i.stage === 'converting')) onChanged();
  }, [moving.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const v = syllabus?.version;
  const fallback =
    view.latest?.kind === 'read_syllabus' &&
    view.latest.result?.provider === 'rules' &&
    (view.latest.result.fallback === 'budget' || view.latest.result.fallback === 'failed');
  const readAgain = () =>
    read.run<OutlineView>(
      { path: `/v1/courses/${view.course.id}/outline/read`, body: {} },
      { id: `read:${view.latest?.id}`, onSuccess: onView },
    );
  return (
    <DropTarget
      title="Syllabus"
      multiple={false}
      busy={files.hashing}
      onFiles={f => void files.add(f, 'syllabus', syllabus)}
      hint={
        syllabus
          ? 'A new file becomes a new version of the syllabus. Rawi reads it again and keeps the topics you changed.'
          : 'Rawi reads it for the topics, weeks and assessments. PDF, Word, PowerPoint, Markdown or text.'
      }
    >
      {[...moving, ...failed].map(item => (
        <QueueRow key={item.id} item={item} />
      ))}
      {!syllabus && !moving.length && (
        <p className="text-muted-foreground text-sm">
          A syllabus on a web page can be{' '}
          <Link className="text-foreground underline" to={`/course/${view.course.id}/materials?add=1&paste=syllabus`}>
            pasted as text
          </Link>
          .
        </p>
      )}
      {syllabus && !moving.length && (
        <div className="flex flex-wrap items-center gap-x-snug gap-y-1">
          <FileTextIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <Link
            to={`/materials/${syllabus.material.id}`}
            className="min-w-0 truncate text-base font-medium hover:underline"
          >
            {syllabus.material.title}
          </Link>
          {v && (
            <span className="text-muted-foreground text-sm">
              Version {v.number}
              {v.status !== 'ready' ? `, ${VERSION_STATUS_LABEL[v.status].toLowerCase()}` : ''}
            </span>
          )}
          {(v?.status === 'pending' || v?.status === 'processing') && (
            <span className="bg-primary size-2 animate-pulse rounded-full" aria-hidden />
          )}
        </div>
      )}
      {v?.status === 'failed' && (
        <p className="text-danger-text text-sm">
          {v.failure ?? 'The syllabus could not be converted.'}{' '}
          <Link className="underline" to={`/materials/${syllabus!.material.id}`}>
            Open it
          </Link>{' '}
          to try again.
        </p>
      )}
      {fallback && !view.pending && (
        <div className="flex flex-wrap items-center gap-snug">
          <Button size="sm" variant="secondary" loading={read.busy} onClick={readAgain}>
            <RotateCwIcon />
            Read again
          </Button>
        </div>
      )}
      {(files.problem || read.error) && <FieldError>{files.problem || read.error}</FieldError>}
    </DropTarget>
  );
}

function MaterialsTarget({ courseId }: { courseId: string }) {
  const queue = useUploadQueue();
  const files = useQueueFiles(courseId);
  const moving = queue.items.filter(
    i => i.courseId === courseId && i.kind !== 'syllabus' && !i.material && outstanding(i),
  );
  return (
    <DropTarget
      title="Materials"
      multiple
      busy={files.hashing}
      onFiles={f => void files.add(f, 'material')}
      hint="Readings, notes and slides. Each one is linked to the outline once it is readable."
    >
      {moving.length > 0 && (
        <ul className="flex flex-col gap-snug">
          {moving.map(item => (
            <li key={item.id}>
              <QueueRow item={item} />
            </li>
          ))}
        </ul>
      )}
      <Link
        to={`/course/${courseId}/materials`}
        className="text-primary-text inline-flex items-center gap-1 self-start text-sm hover:underline"
      >
        <BookOpenIcon className="size-3.5" aria-hidden />
        Open the library
      </Link>
      {files.problem && <FieldError>{files.problem}</FieldError>}
    </DropTarget>
  );
}

/**
 * The study plan: the outline as one path, grouped by week or unit, with the current topic open.
 * Corrections apply in place: rename, merge, remove, add and reorder, each with one toast and Undo.
 */
function OutlineSection({
  view,
  plan,
  quiet,
  evidence,
  onView,
}: {
  view: OutlineView;
  plan: StudyPlan;
  /** Leaves the reading lines to the setup card above. */
  quiet?: boolean;
  evidence: ProgressData['evidence'];
  onView: (view: OutlineView) => void;
}) {
  const save = useSave();
  // The plan of an archived course is read as it stands.
  const archived = useArchived();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [merging, setMerging] = useState<OutlineTopic | null>(null);
  const [adding, setAdding] = useState(false);
  const courseId = view.course.id;
  const currentId = plan.current?.topic.id ?? null;
  // The current topic's group starts open, the rest closed. A course without groups is one open list.
  const currentModule = plan.modules.findIndex(m => m.topics.some(t => t.topic.id === currentId));
  const [opened, setOpened] = useState<Set<number>>(() => new Set([Math.max(0, currentModule)]));
  const grouped = plan.modules.length > 1;
  const invalidate = [keys.progress, keys.planner, keys.course(courseId).topics, keys.course(courseId).materials];
  const undo = (changeId: string) =>
    save.run<CorrectionResult>(
      { path: `/v1/courses/${courseId}/outline/undo`, body: { operationId: crypto.randomUUID(), changeId } },
      {
        id: `undo:${changeId}`,
        invalidate,
        onSuccess: result => {
          onView(result.outline);
          toast.success('Undone');
        },
      },
    );
  const correct = (change: Change, done?: () => void) =>
    save.run<CorrectionResult>(
      {
        path: `/v1/courses/${courseId}/outline/corrections`,
        body: { ...change, operationId: crypto.randomUUID(), expectedRevision: view.course.outlineRevision },
      },
      {
        id: `correct:${view.course.outlineRevision}:${JSON.stringify(change)}`,
        invalidate,
        onSuccess: result => {
          onView(result.outline);
          done?.();
          toast.success(result.message, { action: { label: 'Undo', onClick: () => undo(result.changeId) } });
        },
      },
    );
  // What Rawi is reading and working out now. A syllabus being read says so once.
  const status = [
    ...view.reading
      .filter(r => !(view.pending === 'read_syllabus' && r.materialId === view.course.syllabusMaterialId))
      .map(r => ({ key: r.materialId, text: `Reading ${r.title}`, detail: READING_STAGE[r.stage] })),
    ...(view.pending ? [{ key: view.pending, text: JOB_LINE[view.pending], detail: '' }] : []),
  ];
  const note =
    view.latest?.result?.provider === 'rules' && view.topics.length > 0 && !view.pending
      ? view.latest.result.fallback === 'unconfigured'
        ? 'Outlined from headings.'
        : 'Outlined from headings. A closer reading is available when AI budget allows.'
      : null;
  const empty = !view.topics.length;
  const position = new Map(view.topics.map((t, i) => [t.id, i]));
  const row = (item: PlanTopic) => {
    const topic = item.topic;
    const index = position.get(topic.id)!;
    const current = topic.id === currentId;
    // The same reading of "last studied" as My learning: the later of a finished attempt and a marked answer.
    const last = lastStudied(evidence.find(e => e.topicId === topic.id)?.lastWorkedAt, item.mastery?.lastDay);
    return (
      <li key={topic.id} className="relative flex gap-snug pb-gutter last:pb-0">
        {/* The path: a line from this mark down to the next one. */}
        <span
          aria-hidden
          className="bg-border-strong absolute top-6 bottom-0 left-[9px] w-0.5 [li:last-child>&]:hidden"
        />
        <TopicMark state={item.state} current={current} className="mt-0.5" />
        <div
          className={cn(
            'flex min-w-0 flex-1 flex-col gap-1',
            current && 'bg-card -mt-2 gap-tight rounded-lg border p-gutter py-base shadow-raised',
          )}
        >
          <div className="flex items-start gap-tight">
            <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', current && 'flex-col-reverse gap-1')}>
              {renaming === topic.id ? (
                <RenameField
                  topic={topic}
                  busy={save.busy}
                  onCancel={() => setRenaming(null)}
                  onSave={title => correct({ action: 'rename', topicId: topic.id, title }, () => setRenaming(null))}
                />
              ) : (
                <Link
                  to={topicPath(courseId, topic.id)}
                  className={cn(
                    'hover:underline',
                    current ? 'font-serif text-lg leading-snug font-semibold' : 'text-base font-medium',
                  )}
                >
                  {topic.title}
                </Link>
              )}
              <span className="text-muted-foreground flex flex-wrap items-center gap-x-snug gap-y-0.5 text-sm">
                {current && <span className="text-primary-text font-medium">Up next</span>}
                {/* Ungrouped, a week or unit label is a tag on its topic rather than a header. */}
                {!grouped && topic.module.trim() && <Badge>{topic.module.trim()}</Badge>}
                {/* Worked on with nothing marked yet: My learning's wording, not "Not started". */}
                <span>{item.state === 'new' && last ? 'Not checked yet' : STATE_LABEL[item.state]}</span>
                {item.due && <span className="text-warning-text">Due for review</span>}
                {last && <span>Studied {formatRelativeInline(last)}</span>}
                {!item.readable && <span>Nothing to read yet</span>}
              </span>
            </div>
            {!archived && (
              <RowActions label={`Change ${topic.title}`}>
                <DropdownMenuItem onSelect={() => setRenaming(topic.id)}>
                  <PencilIcon />
                  Rename
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={index === 0}
                  onSelect={() => correct({ action: 'move', topicId: topic.id, step: -1 })}
                >
                  <ArrowUpIcon />
                  Move up
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={index === view.topics.length - 1}
                  onSelect={() => correct({ action: 'move', topicId: topic.id, step: 1 })}
                >
                  <ArrowDownIcon />
                  Move down
                </DropdownMenuItem>
                <DropdownMenuItem disabled={view.topics.length < 2} onSelect={() => setMerging(topic)}>
                  <CombineIcon />
                  Merge into another topic
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive onSelect={() => correct({ action: 'remove', topicId: topic.id })}>
                  <Trash2Icon />
                  Remove
                </DropdownMenuItem>
              </RowActions>
            )}
          </div>
          {current && <CurrentTopic courseId={courseId} item={item} view={view} />}
        </div>
      </li>
    );
  };
  return (
    <Section
      title="Study plan"
      description={
        empty ? undefined : `${plan.total} ${plan.total === 1 ? 'topic' : 'topics'}, in the order to study them`
      }
      actions={
        !empty &&
        !archived && (
          <>
            {/* Topics are worked out from the materials when there is no syllabus, and can be worked out again. */}
            {!view.syllabus && (
              <Button
                variant="ghost"
                size="sm"
                disabled={save.busy || !!view.pending}
                onClick={() =>
                  save.run<OutlineView>(
                    { path: `/v1/courses/${courseId}/outline/read`, body: {} },
                    { id: `rebuild:${view.course.outlineRevision}`, invalidate, onSuccess: onView },
                  )
                }
              >
                Work out topics again
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={save.busy} onClick={() => setAdding(true)}>
              <PlusIcon />
              Add topic
            </Button>
          </>
        )
      }
    >
      {!quiet && status.length > 0 && (
        <ul className="flex flex-col gap-1" role="status">
          {status.map(s => (
            <li key={s.key} className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-base">
              <span className="bg-primary size-2 animate-pulse rounded-full" aria-hidden />
              <span className="text-foreground">{s.text}</span>
              {s.detail && <span className="text-sm">{s.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {note && <p className="text-muted-foreground text-sm">{note}</p>}
      {save.error && (
        <ErrorState
          title={save.conflict ? 'The outline changed elsewhere' : 'The outline was not changed'}
          detail={save.conflict ? 'It has been reloaded. Try the change again.' : save.error}
          onRetry={save.conflict ? undefined : save.retry}
        />
      )}
      {empty &&
        !status.length &&
        (view.syllabus || view.readyMaterials >= 2 ? (
          <p className="text-muted-foreground text-base">No topics yet.</p>
        ) : (
          <p className="text-muted-foreground text-base">
            Rawi outlines the course from its syllabus, or from your materials once it has read them.
          </p>
        ))}
      {!empty && !grouped && <ol className="flex flex-col pt-2">{plan.modules[0]!.topics.map(row)}</ol>}
      {!empty && grouped && (
        <div className="flex flex-col border-y">
          {plan.modules.map((m, i) => {
            const open = opened.has(i);
            return (
              <div key={i} className={cn(i > 0 && 'border-t')}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setOpened(old => {
                      const next = new Set(old);
                      if (open) next.delete(i);
                      else next.add(i);
                      return next;
                    })
                  }
                  className="hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-snug px-1 py-3 text-left outline-none focus-visible:ring-2"
                >
                  <ChevronRightIcon
                    className={cn('text-muted-foreground size-4 shrink-0 transition-transform', open && 'rotate-90')}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate text-base font-medium">{m.label || 'Other topics'}</span>
                  <span className="text-muted-foreground tabular text-sm whitespace-nowrap">
                    {m.learned} of {m.topics.length} learned
                  </span>
                </button>
                {open && <ol className="flex flex-col pt-1 pb-gutter pl-1">{m.topics.map(row)}</ol>}
              </div>
            );
          })}
        </div>
      )}
      {adding && (
        <AddTopic
          view={view}
          busy={save.busy}
          onCancel={() => setAdding(false)}
          onAdd={(title, module) =>
            correct({ action: 'add', title, module, afterId: view.topics.at(-1)?.id ?? null }, () => setAdding(false))
          }
        />
      )}
      <MergeDialog
        topic={merging}
        topics={view.topics}
        busy={save.busy}
        onClose={() => setMerging(null)}
        onMerge={targetId => correct({ action: 'merge', topicId: merging!.id, targetId }, () => setMerging(null))}
      />
    </Section>
  );
}

/** The open card for the topic to study next: what it is, how much there is to read, and the way in. */
function CurrentTopic({ courseId, item, view }: { courseId: string; item: PlanTopic; view: OutlineView }) {
  const practice = useTopicPractice(courseId, item.topic.id);
  const archived = useArchived();
  const topic = item.topic;
  const reading = topic.places.filter(p => p.depth !== 'mentions').length;
  const builds = topic.buildsOn.map(id => view.topics.find(t => t.id === id)?.title).filter(Boolean);
  return (
    <div className="flex flex-col gap-snug pt-1">
      {topic.summary && <p className="text-muted-foreground text-base">{topic.summary}</p>}
      <span className="text-muted-foreground flex flex-wrap items-center gap-x-snug gap-y-1 text-sm">
        <span className="inline-flex items-center gap-1.5">
          <BookOpenIcon className="size-3.5" aria-hidden />
          {reading ? `${reading} ${reading === 1 ? 'section' : 'sections'} to read` : 'Nothing to read yet'}
        </span>
        {topic.source && (
          <Link
            className="hover:underline"
            to={placeLink({ ...topic.source, blockId: topic.source.blockIds[0] ?? null })}
          >
            {sourceLabel(topic)}
          </Link>
        )}
        {builds.length > 0 && <span>Builds on {builds.join(', ')}</span>}
      </span>
      <div className="flex flex-wrap items-center gap-tight">
        <Button asChild>
          <Link to={topicPath(courseId, topic.id)}>
            {item.state === 'new' && reading ? 'Start reading' : 'Open the topic'}
            <ArrowRightIcon />
          </Link>
        </Button>
        <Button
          variant="secondary"
          loading={practice.starting}
          disabled={!reading || archived}
          onClick={() => void practice.start()}
        >
          {item.state === 'new' ? 'I know this, check me' : 'Practise'}
        </Button>
      </div>
      {practice.error && <FieldError>{practice.error}</FieldError>}
    </div>
  );
}

/** "Syllabus, week 3" or the material a drafted topic came from. */
function sourceLabel(topic: OutlineTopic) {
  if (topic.origin === 'syllabus')
    return topic.module ? `Syllabus, ${topic.module.charAt(0).toLowerCase()}${topic.module.slice(1)}` : 'Syllabus';
  return topic.sourceTitle ?? 'Source';
}

function RenameField({
  topic,
  busy,
  onSave,
  onCancel,
}: {
  topic: OutlineTopic;
  busy: boolean;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(topic.title);
  // The menu returns focus to its button as it closes, so focus the field after that.
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => field.current?.select(), 50);
    return () => clearTimeout(timer);
  }, []);
  return (
    <form
      className="flex flex-wrap items-center gap-tight"
      onSubmit={e => {
        e.preventDefault();
        if (title.trim() && title.trim() !== topic.title) onSave(title.trim());
        else onCancel();
      }}
    >
      <Input
        ref={field}
        className="h-8 w-80 max-w-full"
        maxLength={200}
        value={title}
        aria-label={`New name for ${topic.title}`}
        onChange={e => setTitle(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Escape') onCancel();
        }}
      />
      <Button type="submit" size="sm" loading={busy} disabled={!title.trim()}>
        Save
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function AddTopic({
  view,
  busy,
  onAdd,
  onCancel,
}: {
  view: OutlineView;
  busy: boolean;
  onAdd: (title: string, module: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState('');
  const [module, setModule] = useState(view.topics.at(-1)?.module ?? '');
  return (
    <form
      className="flex flex-wrap items-end gap-snug"
      onSubmit={e => {
        e.preventDefault();
        if (title.trim()) onAdd(title.trim(), module.trim());
      }}
      onKeyDown={e => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <Field label="New topic" className="w-80 max-w-full">
        <Input autoFocus maxLength={200} value={title} onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label="Week or unit" optional className="w-40">
        <Input maxLength={200} value={module} onChange={e => setModule(e.target.value)} placeholder="Week 3" />
      </Field>
      <Button type="submit" loading={busy} disabled={!title.trim()}>
        Add topic
      </Button>
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function MergeDialog({
  topic,
  topics,
  busy,
  onMerge,
  onClose,
}: {
  topic: OutlineTopic | null;
  topics: OutlineTopic[];
  busy: boolean;
  onMerge: (targetId: string) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState('');
  useEffect(() => setTarget(''), [topic]);
  return (
    <Dialog
      open={!!topic}
      onOpenChange={next => {
        if (!next && !busy) onClose();
      }}
    >
      {topic && (
        <DialogContent>
          <form
            onSubmit={e => {
              e.preventDefault();
              if (target) onMerge(target);
            }}
          >
            <DialogHeader>
              <DialogTitle>Merge {topic.title}</DialogTitle>
              <DialogDescription>
                Its sections, questions, tutor sessions, planned study and assessment coverage move to the topic you
                choose.
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              <Field label="Merge into" required>
                <Combobox
                  value={target}
                  onValueChange={setTarget}
                  placeholder="Choose a topic"
                  options={topics
                    .filter(t => t.id !== topic.id)
                    .map(t => ({ value: t.id, label: t.title, hint: t.module || undefined }))}
                />
              </Field>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" loading={busy} disabled={!target}>
                Merge
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}

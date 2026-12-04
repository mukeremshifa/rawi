import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowRightIcon,
  CalendarIcon,
  HistoryIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
} from 'lucide-react';
import { createCourseInput, type Course, type CourseDetail, type CreateCourseInput } from '@shared/contracts/workspace';
import type { ProgressView } from '../../../server/api-types';

import { DueLabel, formatRelativeInline } from '@/components/domain';
import { Page, PageHeader, Toolbar } from '@/components/layout';
import { EmptyState, ErrorState } from '@/components/states';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { DropdownMenuItem, RowActions } from '@/components/ui/dropdown-menu';
import { Field, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Meter } from '@/components/Meter';
import { lastStudied } from '@/features/progress/parts';
import { courseProgress, topicPath } from '@/features/study/plan';
import { useApi, useApiPages, useSave } from '@/lib/data';
import { useUnsentGuard } from '@/lib/hooks';
import { keys } from '@/lib/query';

/** Courses: search, Active or Archived, and a card for each course. */
export function CourseLibrary() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [status, setStatus] = useState<'false' | 'true'>('false');
  const [query, setQuery] = useState('');
  const pages = useApiPages<Course, 'courses'>(`/v1/courses?archived=${status}`, 'courses');
  const progress = useApi<ProgressView>('/v1/progress');
  const save = useSave();
  const creating = params.get('new') === '1';
  const setCreating = (open: boolean) => {
    const next = new URLSearchParams(params);
    if (open) next.set('new', '1');
    else next.delete('new');
    setParams(next, { replace: true });
  };
  const rows = useMemo(
    () => (pages.items ?? []).filter(c => c.name.toLowerCase().includes(query.trim().toLowerCase())),
    [pages.items, query],
  );
  const facts = (id: string) => {
    const p = progress.data;
    if (!p) return null;
    const deadline = p.assessments.filter(a => a.courseId === id).sort((a, b) => a.date.localeCompare(b.date))[0];
    const last = lastStudied(
      p.evidence
        .filter(e => e.courseId === id && e.lastWorkedAt)
        .map(e => e.lastWorkedAt!)
        .sort()
        .at(-1),
      p.mastery
        .filter(m => m.courseId === id && m.lastDay)
        .map(m => m.lastDay!)
        .sort()
        .at(-1),
    );
    return { progress: courseProgress(p.topics, p.mastery, id), deadline, last };
  };
  const archive = (course: Course) =>
    save.run<Course>(
      {
        path: `/v1/courses/${course.id}`,
        method: 'PATCH',
        body: { operationId: crypto.randomUUID(), archived: !course.archived, expectedRevision: course.revision },
      },
      {
        id: `archive:${course.id}:${course.revision}`,
        invalidate: [keys.courses.all, keys.progress],
        onSuccess: saved => toast.success(saved.archived ? `${saved.name} archived` : `${saved.name} restored`),
      },
    );
  return (
    <Page>
      <PageHeader
        title="Courses"
        description="A course holds a syllabus, its materials and your practice."
        actions={
          <Button size="lg" onClick={() => setCreating(true)}>
            <PlusIcon />
            New course
          </Button>
        }
      />
      <div className="flex flex-col gap-snug">
        <Toolbar
          actions={
            <SegmentedControl
              aria-label="Course status"
              value={status}
              onValueChange={setStatus}
              options={[
                { value: 'false', label: 'Active' },
                { value: 'true', label: 'Archived' },
              ]}
            />
          }
        >
          <div className="relative w-64 max-w-full">
            <SearchIcon
              className="text-muted-foreground absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
              aria-hidden
            />
            <Input
              aria-label="Search courses"
              placeholder="Search courses"
              className="pl-8"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
        </Toolbar>
        {save.error && <ErrorState title="The course was not updated" detail={save.error} onRetry={save.retry} />}
        {pages.error ? (
          <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />
        ) : !pages.isPending && !pages.items?.length && status === 'false' ? (
          <EmptyState
            title="No courses yet"
            description="A course holds a syllabus, its materials and your practice."
            action={
              <Button onClick={() => setCreating(true)}>
                <PlusIcon />
                New course
              </Button>
            }
          />
        ) : (
          <ul className="grid grid-cols-1 gap-base sm:grid-cols-2 xl:grid-cols-3">
            {pages.isPending &&
              [0, 1, 2].map(i => <li key={i} aria-hidden className="bg-muted h-48 animate-pulse rounded-lg" />)}
            {!pages.isPending && rows.length === 0 && (
              <li className="text-muted-foreground col-span-full py-section text-center text-base">
                {query ? 'No courses match your search.' : 'No archived courses.'}
              </li>
            )}
            {rows.map(course => {
              const f = facts(course.id);
              const p = f?.progress;
              return (
                <li
                  key={course.id}
                  className="bg-card flex min-w-0 flex-col gap-snug rounded-lg border p-base shadow-raised"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <Link
                      to={`/course/${course.id}`}
                      className="truncate text-lg font-semibold tracking-tight hover:underline"
                    >
                      {course.name}
                    </Link>
                    {course.description && (
                      <span className="text-muted-foreground truncate text-base">{course.description}</span>
                    )}
                  </div>
                  {f &&
                    (p && p.total ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-baseline justify-between gap-snug text-sm">
                          <span className="text-muted-foreground">Topics learned</span>
                          <span className="tabular font-medium">
                            {p.learned} of {p.total}
                          </span>
                        </div>
                        <Meter
                          value={p.learned / p.total}
                          label={`${course.name}: ${p.learned} of ${p.total} topics learned`}
                        />
                      </div>
                    ) : (
                      <p className="text-muted-foreground text-base">No topics yet. Add a syllabus to outline it.</p>
                    ))}
                  {f && (
                    <ul className="text-muted-foreground flex flex-col gap-1 text-sm">
                      <li className="flex items-center gap-1.5">
                        <CalendarIcon className="size-3.5 shrink-0" aria-hidden />
                        {f.deadline ? (
                          <span className="min-w-0 truncate">
                            Next deadline: {f.deadline.title}, <DueLabel date={f.deadline.date} />
                          </span>
                        ) : (
                          'No deadlines'
                        )}
                      </li>
                      <li className="flex items-center gap-1.5">
                        <HistoryIcon className="size-3.5 shrink-0" aria-hidden />
                        {f.last ? `Last studied ${formatRelativeInline(f.last)}` : 'Not studied yet'}
                      </li>
                    </ul>
                  )}
                  <div className="mt-auto flex items-center justify-between gap-tight border-t pt-snug">
                    <Button asChild variant="secondary" size="sm">
                      <Link to={p?.currentId ? topicPath(course.id, p.currentId) : `/course/${course.id}`}>
                        {p?.currentId ? 'Continue' : 'Open the course'}
                        {p?.currentId && <ArrowRightIcon />}
                      </Link>
                    </Button>
                    <RowActions label={`Actions for ${course.name}`}>
                      <DropdownMenuItem onSelect={() => navigate(`/course/${course.id}/settings`)}>
                        <SettingsIcon />
                        Course settings
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={save.busy} onSelect={() => archive(course)}>
                        {course.archived ? (
                          <>
                            <ArchiveRestoreIcon />
                            Restore
                          </>
                        ) : (
                          <>
                            <ArchiveIcon />
                            Archive
                          </>
                        )}
                      </DropdownMenuItem>
                    </RowActions>
                  </div>
                </li>
              );
            })}
            {!pages.isPending && status === 'false' && !query && (
              <li>
                <button
                  type="button"
                  onClick={() => setCreating(true)}
                  className="text-muted-foreground hover:bg-hover hover:text-foreground flex h-full min-h-48 w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed p-base text-sm transition-colors"
                >
                  <PlusIcon className="size-4" aria-hidden />
                  <span className="text-foreground font-medium">New course</span>
                  <span>A name is all it needs.</span>
                </button>
              </li>
            )}
          </ul>
        )}
        {pages.hasNextPage && (
          <Button
            variant="secondary"
            className="self-start"
            loading={pages.isFetchingNextPage}
            onClick={() => void pages.fetchNextPage()}
          >
            Load more
          </Button>
        )}
      </div>
      <NewCourseDialog open={creating} onOpenChange={setCreating} />
    </Page>
  );
}

/**
 * New course: a name only. On success the learner lands on the course page,
 * where the syllabus and materials go. A failed create keeps its id, so Retry
 * cannot make a second course.
 */
function NewCourseDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const [id, setId] = useState(() => crypto.randomUUID());
  const [name, setName] = useState('');
  const [submitted, setSubmitted] = useState<CreateCourseInput | null>(null);
  const [invalid, setInvalid] = useState('');
  const save = useSave();
  const allow = useUnsentGuard((open && !!name) || !!submitted);
  const create = () => {
    const parsed = createCourseInput.safeParse(submitted ?? { id, name });
    if (!parsed.success) {
      setInvalid('Enter a course name of up to 200 characters.');
      return;
    }
    setInvalid('');
    setSubmitted(parsed.data);
    save.run<CourseDetail>(
      { path: '/v1/courses', body: parsed.data },
      {
        id: `create:${parsed.data.id}`,
        invalidate: [keys.courses.all, keys.progress],
        onSuccess: result => {
          allow();
          setSubmitted(null);
          setName('');
          setId(crypto.randomUUID());
          navigate(`/course/${result.course.id}`);
        },
      },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!save.busy) onOpenChange(next);
      }}
    >
      <DialogContent>
        <form
          onSubmit={e => {
            e.preventDefault();
            create();
          }}
          className="flex min-h-0 flex-col"
        >
          <DialogHeader>
            <DialogTitle>New course</DialogTitle>
            <DialogDescription>
              Name it now. Add the syllabus and materials next, and Rawi outlines the course from them.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <Field label="Course name" required error={invalid || undefined}>
              <Input
                autoFocus
                maxLength={200}
                value={name}
                disabled={!!submitted}
                onChange={e => setName(e.target.value)}
                placeholder="Introductory statistics"
              />
            </Field>
            {save.error && (
              <FieldError>
                {save.error} Retry sends the same request, so it cannot create a duplicate.{' '}
                <Link to={`/course/${submitted?.id}`} className="underline">
                  Check whether it was saved
                </Link>
                .
              </FieldError>
            )}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={save.busy}
              onClick={() => {
                if (submitted && !save.busy) {
                  save.discard();
                  setSubmitted(null);
                  setId(crypto.randomUUID());
                }
                onOpenChange(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" loading={save.busy} disabled={!name.trim() && !submitted}>
              {save.status === 'failed' ? 'Retry' : 'Create course'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

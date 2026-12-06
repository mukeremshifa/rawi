import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { courseFields, type Course } from '@shared/contracts/workspace';

import { ArchiveIcon, ArchiveRestoreIcon, InfoIcon, Trash2Icon } from 'lucide-react';

import { Page, PageHeader } from '@/components/layout';
import { ErrorState, PageLoading, SaveIndicator } from '@/components/states';
import { useConfirm } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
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
import { Field, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useAccount } from '@/lib/account';
import { errorMessage, request } from '@/lib/api';
import { useApi, useSave } from '@/lib/data';
import { useUnsentGuard } from '@/lib/hooks';
import { keys } from '@/lib/query';

type Fields = { name: string; description: string };
const fieldsOf = (c: Course): Fields => ({ name: c.name, description: c.description });

/** Course settings: name, description and archive. The outline lives on the course page. */
export function CourseSettings() {
  const { id = '' } = useParams();
  const course = useApi<Course>(`/v1/courses/${id}`);
  if (course.isPending)
    return (
      <Page width="narrow">
        <PageLoading label="Loading course" />
      </Page>
    );
  if (course.error)
    return (
      <Page width="narrow">
        <ErrorState error={course.error} onRetry={() => void course.refetch()} />
      </Page>
    );
  return <LoadedSettings key={id} initial={course.data} onSaved={course.setData} />;
}

function LoadedSettings({ initial, onSaved }: { initial: Course; onSaved: (course: Course) => void }) {
  const { user } = useAccount();
  const confirm = useConfirm();
  const [base, setBase] = useState(initial);
  const [fields, setFields] = useState(fieldsOf(initial));
  const [review, setReview] = useState<Course | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [invalid, setInvalid] = useState('');
  const save = useSave();
  const dirty = JSON.stringify(fields) !== JSON.stringify(fieldsOf(base));
  useUnsentGuard(dirty || save.pending);
  const accept = (next: Course) => {
    setBase(next);
    onSaved(next);
  };

  const submit = (archived?: boolean) => {
    const parsed = courseFields.safeParse(fields);
    if (!parsed.success) {
      setInvalid('Enter a course name and check the field lengths.');
      return;
    }
    setInvalid('');
    save.run<Course>(
      {
        path: `/v1/courses/${base.id}`,
        method: 'PATCH',
        body: {
          ...parsed.data,
          operationId: crypto.randomUUID(),
          ...(archived === undefined ? {} : { archived }),
          expectedRevision: base.revision,
        },
      },
      {
        id: `course:${base.revision}:${archived}`,
        invalidate: [keys.courses.all, keys.progress, keys.course(base.id).all],
        onSuccess: course => {
          accept(course);
          setFields(fieldsOf(course));
          if (archived !== undefined) toast.success(course.archived ? 'Course archived' : 'Course restored');
        },
      },
    );
  };
  const loadReview = async () => {
    setReviewError('');
    try {
      setReview(await request<Course>(`/v1/courses/${base.id}`, user.id));
    } catch (e) {
      setReviewError(errorMessage(e));
    }
  };

  return (
    <Page width="narrow">
      <PageHeader
        title="Course settings"
        description="The outline lives on the course page."
        actions={base.archived ? <Badge>Archived</Badge> : undefined}
      />
      {save.conflict && (
        <div className="bg-warning-subtle text-warning-text border-warning/40 flex flex-wrap items-center gap-snug rounded-lg border px-base py-snug text-sm">
          <InfoIcon className="size-4 shrink-0" aria-hidden />
          <span className="flex-1">This course changed in another tab. Your edits are kept here.</span>
          <Button size="sm" variant="secondary" onClick={() => void loadReview()}>
            Compare
          </Button>
        </div>
      )}
      {reviewError && <FieldError>{reviewError}</FieldError>}
      <form
        className="flex flex-col gap-section"
        onSubmit={e => {
          e.preventDefault();
          submit();
        }}
      >
        <section className="flex flex-col gap-1">
          <div className="flex flex-col gap-gutter border-t pt-gutter">
            <Field label="Course name" required>
              <Input
                maxLength={200}
                value={fields.name}
                disabled={base.archived}
                onChange={e => setFields({ ...fields, name: e.target.value })}
              />
            </Field>
            <Field
              label="Description"
              optional
              description="A sentence about the course. Shown on the course page and given to the tutor."
            >
              <Textarea
                maxLength={4000}
                value={fields.description}
                disabled={base.archived}
                onChange={e => setFields({ ...fields, description: e.target.value })}
              />
            </Field>
          </div>
          {invalid && <FieldError className="pt-2">{invalid}</FieldError>}
          <div className="mt-gutter flex flex-wrap items-center justify-end gap-snug border-t pt-base">
            <SaveIndicator
              status={save.status}
              dirty={dirty}
              error={save.conflict ? undefined : save.error}
              onRetry={save.conflict ? undefined : save.retry}
            />
            {dirty && !save.busy && (
              <Button type="button" variant="ghost" onClick={() => setFields(fieldsOf(base))}>
                Undo
              </Button>
            )}
            <Button
              type="submit"
              loading={save.busy}
              disabled={(!dirty && !save.pending) || save.conflict || base.archived}
            >
              Save
            </Button>
          </div>
        </section>
        <section className="flex flex-wrap items-start justify-between gap-x-gutter gap-y-snug border-t pt-section">
          <div className="flex max-w-md flex-col gap-1">
            <h2 className="text-md font-semibold">{base.archived ? 'Restore' : 'Archive'}</h2>
            <p className="text-muted-foreground text-base">
              {base.archived
                ? 'Return it to your active courses, so you can study and change it again.'
                : 'Archived courses leave the sidebar and the planner, and can be read but not changed. Everything is kept and you can restore it.'}
            </p>
            {dirty && <p className="text-muted-foreground text-sm">Save or undo your changes first.</p>}
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={save.busy || dirty || save.conflict}
            onClick={async () => {
              if (
                base.archived ||
                (await confirm({
                  title: `Archive ${base.name}?`,
                  description: 'It leaves your active courses and can be read but not changed. Nothing is deleted.',
                  confirmLabel: 'Archive course',
                }))
              )
                submit(!base.archived);
            }}
          >
            {base.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            {base.archived ? 'Restore course' : 'Archive course'}
          </Button>
        </section>
      </form>
      <DeleteCourse course={base} disabled={dirty} />

      <Dialog
        open={!!review}
        onOpenChange={open => {
          if (!open) setReview(null);
        }}
      >
        {review && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Latest saved version</DialogTitle>
              <DialogDescription>Compare it with your edits, then choose which to keep.</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <p className="font-medium">{review.name}</p>
              {review.description && <p className="text-muted-foreground">{review.description}</p>}
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                onClick={() => {
                  save.discard();
                  accept(review);
                  setFields(fieldsOf(review));
                  setReview(null);
                }}
              >
                Use the saved version
              </Button>
              <Button
                onClick={() => {
                  save.discard();
                  accept(review);
                  setReview(null);
                }}
              >
                Keep my edits
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Page>
  );
}

/** Deleting is permanent, so the student types the course's name to confirm. */
function DeleteCourse({ course, disabled }: { course: Course; disabled: boolean }) {
  const navigate = useNavigate();
  const removal = useSave();
  const [typed, setTyped] = useState('');
  const remove = () =>
    removal.run<{ filesComplete: boolean }>(
      { path: `/v1/courses/${course.id}/delete`, body: {} },
      {
        id: `delete:${course.id}`,
        invalidate: [keys.courses.all, keys.progress, keys.planner, keys.notifications],
        onSuccess: () => {
          toast.success(`${course.name} deleted`);
          navigate('/courses', { replace: true });
        },
      },
    );
  return (
    <section className="flex flex-col gap-snug border-t pt-section">
      <h2 className="text-md font-semibold">Delete course</h2>
      <p className="text-muted-foreground max-w-prose text-base">
        Removes this course and everything in it at once: materials and their files, topics, questions, practice and
        exam history, tutor sessions, goals and planned sessions. It cannot be undone.
      </p>
      <div className="flex flex-wrap items-center gap-tight">
        <Input
          aria-label="Type the course name to confirm"
          placeholder="Type the course name to confirm"
          className="w-72"
          value={typed}
          onChange={e => setTyped(e.target.value)}
        />
        <Button
          variant="destructive"
          disabled={disabled || typed.trim() !== course.name.trim()}
          loading={removal.busy}
          onClick={remove}
        >
          <Trash2Icon />
          Delete course
        </Button>
      </div>
      {disabled && <p className="text-muted-foreground text-sm">Save or undo your changes first.</p>}
      {removal.error && <FieldError>{removal.error}</FieldError>}
    </section>
  );
}

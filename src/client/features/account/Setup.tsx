import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckIcon, FileTextIcon, UploadIcon, XIcon } from 'lucide-react';
import type { OutlineView } from '@shared/contracts/outline';
import type { Course, Me, Preferences } from '@shared/contracts/workspace';
import type { AssessmentType, Availability, Weekday } from '@shared/domain/types';
import type { PlannerView } from '../../../server/api-types';

import { Logo } from '@/components/Logo';
import { ASSESSMENT_LABEL, formatDate } from '@/components/domain';
import { Button } from '@/components/ui/button';
import { DateField } from '@/components/ui/date-field';
import { Field, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { RadioCards } from '@/components/ui/radio-group';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { TimeField } from '@/components/ui/time-field';
import { useUploadQueue } from '@/features/materials/queue';
import { ACCEPT, checkFile, dragHasFiles, formatSize, hashFile, titleFromName } from '@/features/materials/upload';
import { useAccount } from '@/lib/account';
import { errorMessage, request, RequestError } from '@/lib/api';
import { useApi } from '@/lib/data';
import { useUnsentGuard } from '@/lib/hooks';
import { browserZone, cn } from '@/lib/utils';

/**
 * A new account's first run, after consent: the course, its syllabus or first reading, the next
 * deadline if there is one, and the hours the student usually studies. Each step saves as it goes,
 * so the reading starts while the student answers the rest. Setup ends on the course page, which
 * shows the reading and then the agent planning the first week.
 */
type Step = 'course' | 'material' | 'reading' | 'deadline' | 'times';
type Added = { title: string; kind: 'syllabus' | 'reading' };
/** The next deadline: one the syllabus lists (`pick`), or one the student names, saved under `ownId`. */
type Deadline = {
  ownId: string;
  pick: string | null;
  title: string;
  type: AssessmentType;
  date: string;
  saved?: string;
};
const STEPS: { step: Step; label: string }[] = [
  { step: 'course', label: 'Course' },
  { step: 'material', label: 'Syllabus or reading' },
  { step: 'deadline', label: 'Next deadline' },
  { step: 'times', label: 'Study times' },
];
/** Monday first, as the planner shows the week. */
const DAYS: { day: Weekday; short: string; long: string }[] = [
  { day: 1, short: 'Mon', long: 'Monday' },
  { day: 2, short: 'Tue', long: 'Tuesday' },
  { day: 3, short: 'Wed', long: 'Wednesday' },
  { day: 4, short: 'Thu', long: 'Thursday' },
  { day: 5, short: 'Fri', long: 'Friday' },
  { day: 6, short: 'Sat', long: 'Saturday' },
  { day: 0, short: 'Sun', long: 'Sunday' },
];
/** The suggestion the student confirms or edits. Rawi never plans outside hours the student gave. */
const SUGGESTED = { days: [1, 2, 3, 4, 5] as Weekday[], from: 18 * 60, until: 20 * 60 };
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A write that carries the planner's revision, read fresh. A reading in the background can move it, so a conflict tries again. */
async function plannerWrite<T>(userId: string, send: (revision: number) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    const planner = await request<PlannerView>('/v1/planner', userId);
    try {
      return { result: await send(planner.revision), planner };
    } catch (e) {
      if (attempt < 2 && e instanceof RequestError && e.code === 'revision_conflict') continue;
      throw e;
    }
  }
}

export function Setup({ onSaved }: { onSaved: (account: Me) => void }) {
  const account = useAccount();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('course');
  const [name, setName] = useState(account.user.name);
  const savedName = useRef(account.user.name);
  const [courseName, setCourseName] = useState('');
  const [course, setCourse] = useState<Course | null>(null);
  const [added, setAdded] = useState<Added[]>([]);
  const [deadline, setDeadline] = useState<Deadline>(() => ({
    ownId: crypto.randomUUID(),
    pick: null,
    title: '',
    type: 'midterm',
    date: '',
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A setup left halfway, by a reload or another tab, picks up its course instead of making a second one.
  const existing = useApi<{ courses: Course[] }>('/v1/courses?limit=1');
  const [resumed, setResumed] = useState(false);
  useEffect(() => {
    const first = existing.data?.courses[0];
    if (resumed || !existing.data) return;
    setResumed(true);
    if (first) {
      setCourse(first);
      setCourseName(first.name);
    }
  }, [existing.data, resumed]);
  // What a resumed course already holds, so its step can be passed without adding a second copy.
  const held = useApi<{ materials: unknown[] }>(
    course && !added.length ? `/v1/courses/${course.id}/materials?limit=1&archived=all` : null,
  );
  const allowNavigation = useUnsentGuard(busy);
  const index = STEPS.findIndex(s => s.step === (step === 'reading' ? 'material' : step));
  /** Run one step's saving, keeping the student's input when it fails. */
  const save = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const saveCourse = () =>
    save(async () => {
      if (name.trim() !== savedName.current) {
        await request<Me['user']>('/v1/profile', account.user.id, { name: name.trim() }, 'PATCH');
        savedName.current = name.trim();
      }
      if (!course) {
        const created = await request<{ course: Course }>(
          '/v1/courses',
          account.user.id,
          { id: crypto.randomUUID(), name: courseName.trim() },
          'POST',
        );
        setCourse(created.course);
      } else if (course.name !== courseName.trim()) {
        setCourse(
          await request<Course>(
            `/v1/courses/${course.id}`,
            account.user.id,
            { operationId: crypto.randomUUID(), name: courseName.trim(), expectedRevision: course.revision },
            'PATCH',
          ),
        );
      }
      setStep('material');
    });
  const finish = (times: Availability) =>
    save(async () => {
      await plannerWrite(account.user.id, revision =>
        request(
          '/v1/planner/availability',
          account.user.id,
          { operationId: crypto.randomUUID(), expectedRevision: revision, availability: times },
          'PUT',
        ),
      );
      const zone = browserZone();
      let me = account;
      let preferences: Preferences | null = null;
      for (let attempt = 0; !preferences; attempt++) {
        try {
          preferences = await request<Preferences>(
            '/v1/preferences',
            account.user.id,
            {
              operationId: crypto.randomUUID(),
              expectedRevision: me.preferences.revision,
              onboardingCompleted: true,
              ...(zone ? { timezone: zone } : {}),
            },
            'PATCH',
          );
        } catch (e) {
          // Only these two values are written, so a change made in another tab is read and kept.
          if (attempt > 1 || !(e instanceof RequestError && e.code === 'revision_conflict')) throw e;
          me = await request<Me>('/v1/me', account.user.id);
          if (me.preferences.values.onboardingCompleted) preferences = me.preferences;
        }
      }
      allowNavigation();
      navigate(`/course/${course!.id}?setup=1`, { replace: true });
      onSaved({ ...account, user: { ...account.user, name: savedName.current }, preferences });
    });
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-section px-4 py-10">
        <Logo />
        <ol className="flex flex-wrap gap-x-base gap-y-1 text-sm" aria-label="Setup steps">
          {STEPS.map((s, i) => (
            <li
              key={s.step}
              aria-current={i === index ? 'step' : undefined}
              className={cn(
                'flex items-center gap-1.5',
                i === index ? 'text-foreground font-medium' : 'text-muted-foreground',
              )}
            >
              <span
                className={cn(
                  'tabular flex size-5 items-center justify-center rounded-full border text-xs',
                  i < index && 'bg-primary border-primary text-primary-foreground',
                  i === index && 'border-foreground',
                )}
                aria-hidden
              >
                {i < index ? <CheckIcon className="size-3" strokeWidth={3} /> : i + 1}
              </span>
              {s.label}
            </li>
          ))}
        </ol>
        {step === 'course' && (
          <StepFrame
            title="Set up your first course"
            description="Four short steps. Rawi reads what you add and plans your first week of study."
            error={error}
            onSubmit={() => void saveCourse()}
            actions={
              <Button
                size="lg"
                type="submit"
                loading={busy || existing.isPending}
                disabled={!name.trim() || !courseName.trim()}
              >
                Next
              </Button>
            }
          >
            <Field label="Your name" required>
              <Input maxLength={80} value={name} onChange={e => setName(e.target.value)} autoComplete="name" />
            </Field>
            <Field label="Course name" required description="As your timetable names it, such as Cell biology.">
              <Input maxLength={200} value={courseName} onChange={e => setCourseName(e.target.value)} />
            </Field>
          </StepFrame>
        )}
        {(step === 'material' || step === 'reading') && course && (
          <MaterialStep
            key={step}
            course={course}
            second={step === 'reading'}
            done={added[step === 'reading' ? 1 : 0]}
            held={!added.length && (!!course.syllabusMaterialId || !!held.data?.materials.length)}
            onBack={() => setStep(step === 'reading' ? 'material' : 'course')}
            onAdded={item => {
              setAdded(list => [...list, item]);
              setStep(item.kind === 'syllabus' ? 'reading' : 'deadline');
            }}
            onSkip={() => setStep(step === 'material' && added[0]?.kind === 'syllabus' ? 'reading' : 'deadline')}
          />
        )}
        {step === 'deadline' && course && (
          <DeadlineStep
            course={course}
            syllabus={added[0]?.kind === 'syllabus' || !!course.syllabusMaterialId}
            draft={deadline}
            onDraft={setDeadline}
            onBack={() => setStep(added[0]?.kind === 'syllabus' ? 'reading' : 'material')}
            onDone={() => setStep('times')}
          />
        )}
        {step === 'times' && (
          <TimesStep
            busy={busy}
            error={error}
            onBack={() => setStep('deadline')}
            onFinish={times => void finish(times)}
          />
        )}
      </div>
    </main>
  );
}

function StepFrame({
  title,
  description,
  error,
  children,
  actions,
  onSubmit,
}: {
  title: string;
  description: ReactNode;
  error?: string;
  children: ReactNode;
  actions: ReactNode;
  onSubmit: () => void;
}) {
  return (
    <form
      className="flex flex-col gap-section"
      onSubmit={e => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className="flex flex-col gap-2">
        <h1 className="font-serif text-2xl leading-tight font-medium tracking-tight">{title}</h1>
        <p className="text-muted-foreground text-md">{description}</p>
      </div>
      <div className="flex flex-col gap-gutter">{children}</div>
      {error && <FieldError>{error}</FieldError>}
      <div className="flex flex-wrap items-center gap-tight">{actions}</div>
    </form>
  );
}

/**
 * The syllabus or a first reading, as a file or pasted text. A file joins the upload queue, which
 * keeps sending while setup goes on, and pasted text is saved at once. After a syllabus, the same
 * step asks for a reading too, since Rawi teaches from readings.
 */
function MaterialStep({
  course,
  second,
  done,
  held,
  onBack,
  onAdded,
  onSkip,
}: {
  course: Course;
  /** The reading asked for after a syllabus. */
  second: boolean;
  /** What this step already added, when the student comes back to it. */
  done: Added | undefined;
  /** Whether a course resumed from an earlier setup already holds a document. */
  held: boolean;
  onBack: () => void;
  onAdded: (item: Added) => void;
  onSkip: () => void;
}) {
  const account = useAccount();
  const queue = useUploadQueue();
  const [mode, setMode] = useState<'upload' | 'paste'>('upload');
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState('');
  // A course has one syllabus, so after one only readings are offered.
  const syllabusTaken = second || !!course.syllabusMaterialId;
  const [kind, setKind] = useState<'syllabus' | 'reading'>(syllabusTaken ? 'reading' : 'syllabus');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [materialId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useUnsentGuard(busy || (mode === 'paste' && !!text.trim()));
  const choose = (files: File[]) => {
    const picked = files[0];
    if (!picked) return;
    const checked = checkFile(picked);
    if ('reason' in checked) {
      setProblem(`${picked.name}: ${checked.reason}`);
      return;
    }
    setProblem('');
    setFile(picked);
  };
  const drop = (e: DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    setOver(false);
    choose(Array.from(e.dataTransfer.files));
  };
  const ready = mode === 'upload' ? !!file : !!title.trim() && !!text.trim();
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (mode === 'upload' && file) {
        const checked = checkFile(file);
        if ('reason' in checked) throw new Error(checked.reason);
        const name = titleFromName(file.name);
        queue.enqueue([
          {
            courseId: course.id,
            file,
            type: checked.type,
            checksum: await hashFile(file),
            title: name,
            kind: kind === 'syllabus' ? 'syllabus' : checked.type === 'pptx' ? 'slides' : 'reading',
          },
        ]);
        onAdded({ title: name, kind });
      } else {
        // The id is kept, so a retry after a lost response never saves the text twice.
        await request(
          `/v1/courses/${course.id}/materials`,
          account.user.id,
          { id: materialId, title: title.trim(), kind, attribution: '', text, format: 'md' },
          'POST',
        );
        onAdded({ title: title.trim(), kind });
      }
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  if (done)
    return (
      <StepFrame
        title={second ? 'Add a first reading too' : 'Add your syllabus or a first reading'}
        description={`${done.title} is added. Rawi reads it while you finish setting up.`}
        onSubmit={onSkip}
        actions={
          <>
            <Button type="button" variant="ghost" size="lg" onClick={onBack}>
              Back
            </Button>
            <Button size="lg" type="submit">
              Continue
            </Button>
          </>
        }
      >
        <div className="bg-surface flex items-center gap-snug rounded-lg border p-3">
          <CheckIcon className="text-success size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-base font-medium">{done.title}</span>
          <span className="text-muted-foreground text-sm">{done.kind === 'syllabus' ? 'Syllabus' : 'Reading'}</span>
        </div>
      </StepFrame>
    );
  return (
    <StepFrame
      title={second ? 'Add a first reading too' : 'Add your syllabus or a first reading'}
      description={
        second
          ? 'Rawi has your syllabus for the topics and deadlines. With a reading the tutor teaches from your course. Without one it teaches from general knowledge and says so.'
          : 'Rawi reads it and works out the topics of the course. Reading takes about half a minute, and it starts while you finish setting up.'
      }
      error={error}
      onSubmit={() => void submit()}
      actions={
        <>
          <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={onBack}>
            Back
          </Button>
          {(second || held) && (
            <Button type="button" variant="secondary" size="lg" disabled={busy} onClick={onSkip}>
              {second ? 'Skip for now' : 'Continue without adding'}
            </Button>
          )}
          <Button size="lg" type="submit" loading={busy} disabled={!ready}>
            {mode === 'upload' ? 'Upload and continue' : 'Save and continue'}
          </Button>
        </>
      }
    >
      {held && (
        <p className="text-muted-foreground text-base">
          This course already has a document from before. You can add another or continue.
        </p>
      )}
      <SegmentedControl
        aria-label="How to add it"
        value={mode}
        onValueChange={setMode}
        options={[
          { value: 'upload', label: 'Upload a file' },
          { value: 'paste', label: 'Paste text' },
        ]}
      />
      {mode === 'upload' ? (
        <>
          {file ? (
            <div className="bg-surface flex items-center gap-snug rounded-lg border p-3">
              <FileTextIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-base font-medium">{file.name}</span>
              <span className="text-muted-foreground tabular text-sm">{formatSize(file.size)}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove ${file.name}`}
                onClick={() => setFile(null)}
              >
                <XIcon />
              </Button>
            </div>
          ) : (
            <div
              onDragOver={e => {
                if (dragHasFiles(e)) {
                  e.preventDefault();
                  setOver(true);
                }
              }}
              onDragLeave={() => setOver(false)}
              onDrop={drop}
              className={cn(
                'flex flex-col items-center gap-snug rounded-lg border border-dashed px-4 py-8 text-center transition-colors',
                over ? 'border-primary bg-primary-subtle' : 'bg-surface',
              )}
            >
              <p className="text-base">{over ? 'Drop to add it' : 'Drag a file here, or'}</p>
              <Button type="button" variant="secondary" onClick={() => input.current?.click()}>
                <UploadIcon />
                Choose a file
              </Button>
              <input
                ref={input}
                type="file"
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                accept={ACCEPT}
                onChange={e => {
                  choose(Array.from(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
              <p className="text-muted-foreground text-sm">PDF, Word, PowerPoint, Markdown or text.</p>
            </div>
          )}
          {problem && <FieldError>{problem}</FieldError>}
        </>
      ) : (
        <>
          <Field label="Title" required>
            <Input
              maxLength={200}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={kind === 'syllabus' ? 'Course syllabus' : 'Week 1 reading'}
            />
          </Field>
          <Field label="Text" required description="Plain text or Markdown, as long as you like.">
            <Textarea
              className="max-h-[45vh] min-h-48 font-serif text-md"
              value={text}
              onChange={e => setText(e.target.value)}
            />
          </Field>
        </>
      )}
      {/* A syllabus copied from a course website is pasted, so both ways ask what it is. */}
      {!syllabusTaken && (
        <div className="flex flex-col gap-1.5">
          <span id="setup-kind" className="text-sm font-medium">
            What is it?
          </span>
          <RadioCards
            aria-labelledby="setup-kind"
            value={kind}
            onValueChange={setKind}
            options={[
              {
                value: 'syllabus',
                label: 'The syllabus',
                description: 'Rawi reads the topics, weeks and assessments from it.',
              },
              { value: 'reading', label: 'A reading', description: 'A chapter, article, notes or slides.' },
            ]}
          />
        </div>
      )}
    </StepFrame>
  );
}

/** "Essay 1" and "essay 1." name the same assessment, as the syllabus reader matches them. */
const sameTitle = (a: string, b: string) => {
  const normal = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  return normal(a) === normal(b);
};

/**
 * The next exam or deadline, if there is one. Saved as the course's assessment, so the agent plans
 * toward it. When the syllabus lists assessments the student dates one of those, so the course never
 * holds the same essay twice: once dated by the student and once weighted by the syllabus.
 */
function DeadlineStep({
  course,
  syllabus,
  draft,
  onDraft,
  onBack,
  onDone,
}: {
  course: Course;
  /** A syllabus was added, so its assessments may still arrive while this step is open. */
  syllabus: boolean;
  draft: Deadline;
  onDraft: (draft: Deadline) => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const account = useAccount();
  const [poll, setPoll] = useState(syllabus);
  const outline = useApi<OutlineView>(syllabus ? `/v1/courses/${course.id}/outline` : null, {
    refetchInterval: poll ? 3000 : undefined,
  });
  const view = outline.data;
  const status = view?.syllabus?.version?.status;
  const [opened] = useState(() => Date.now());
  // Wait while the syllabus uploads, converts and is read, for three minutes at most.
  const reading =
    syllabus &&
    Date.now() - opened < 180_000 &&
    (!view || !view.syllabus || status === 'pending' || status === 'processing' || view.pending === 'read_syllabus');
  useEffect(() => setPoll(reading), [reading]);
  const listed = (view?.assessments ?? [])
    .filter(a => a.source)
    .sort(
      (a, b) =>
        (a.date ?? '9999').localeCompare(b.date ?? '9999') ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.title.localeCompare(b.title, undefined, { numeric: true }),
    );
  const picked = listed.find(a => a.id === draft.pick);
  // A title typed by hand that the syllabus also lists dates the listed one.
  const match = picked ?? listed.find(a => sameTitle(a.title, draft.title));
  const title = match?.title ?? draft.title.trim();
  const type = match?.type ?? draft.type;
  const { date } = draft;
  const id = match?.id ?? draft.ownId;
  const set = (patch: Partial<Deadline>) => onDraft({ ...draft, ...patch });
  // The same id each time, so coming back and saving again changes the one assessment.
  const unchanged = draft.saved === JSON.stringify([id, title, type, date]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useUnsentGuard(busy);
  const choose = (value: string) => {
    const a = listed.find(x => x.id === value);
    set({ pick: a?.id ?? null, date: draft.date || a?.date || '' });
  };
  const submit = async () => {
    if (unchanged) return onDone();
    setBusy(true);
    setError('');
    try {
      // A listed assessment keeps what the syllabus says about it, its weight and topics, and gains the date.
      const assessment = match
        ? {
            title,
            type,
            date,
            topicIds: match.topicIds,
            ...(match.time ? { time: match.time } : {}),
            ...(match.durationMinutes ? { durationMinutes: match.durationMinutes } : {}),
            ...(match.weightPercent !== undefined ? { weightPercent: match.weightPercent } : {}),
            ...(match.notes ? { notes: match.notes } : {}),
          }
        : { title, type, date, topicIds: [] };
      await plannerWrite(account.user.id, revision =>
        request(
          `/v1/courses/${course.id}/assessments`,
          account.user.id,
          { operationId: crypto.randomUUID(), expectedRevision: revision, id, assessment },
          'PUT',
        ),
      );
      onDraft({ ...draft, saved: JSON.stringify([id, title, type, date]) });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <StepFrame
      title="Your next exam or deadline"
      description="Optional. Rawi plans toward it and reminds you as it gets close. You can add more in the planner."
      error={error}
      onSubmit={() => void submit()}
      actions={
        <>
          <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={onBack}>
            Back
          </Button>
          {!draft.saved && (
            <Button type="button" variant="secondary" size="lg" disabled={busy} onClick={onDone}>
              Skip
            </Button>
          )}
          <Button size="lg" type="submit" loading={busy} disabled={!title || !date}>
            Next
          </Button>
        </>
      }
    >
      {reading && (
        <p className="text-muted-foreground flex items-center gap-snug text-base" aria-live="polite">
          <span className="bg-primary size-2 shrink-0 animate-pulse rounded-full" aria-hidden />
          Rawi is still reading your syllabus. The assessments it lists appear here, so you can date one.
        </p>
      )}
      {listed.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span id="setup-assessment" className="text-sm font-medium">
            Your syllabus lists these. Which comes next?
          </span>
          <RadioCards
            aria-labelledby="setup-assessment"
            columns={1}
            value={draft.pick ?? 'own'}
            onValueChange={choose}
            options={[
              ...listed.map(a => ({
                value: a.id,
                label: a.title,
                description: [
                  ASSESSMENT_LABEL[a.type],
                  a.weightPercent !== undefined ? `${a.weightPercent}% of the grade` : '',
                  a.date ? formatDate(`${a.date}T12:00:00`) : 'no date yet',
                ]
                  .filter(Boolean)
                  .join(' · '),
              })),
              { value: 'own', label: 'Something else', description: 'An exam or deadline the syllabus does not list.' },
            ]}
          />
        </div>
      )}
      {!picked && (
        <>
          <Field label="What it is">
            <Input
              maxLength={200}
              value={draft.title}
              onChange={e => set({ title: e.target.value })}
              placeholder="Midterm exam"
            />
          </Field>
          {match ? (
            <p className="text-muted-foreground text-sm">
              Your syllabus lists {match.title}, so the date goes on that one.
            </p>
          ) : (
            <Field label="Kind" htmlFor="setup-type">
              <Select
                id="setup-type"
                value={draft.type}
                onValueChange={v => set({ type: v as AssessmentType })}
                options={(Object.keys(ASSESSMENT_LABEL) as AssessmentType[]).map(t => ({
                  value: t,
                  label: ASSESSMENT_LABEL[t],
                }))}
              />
            </Field>
          )}
        </>
      )}
      <Field label="Date">
        <DateField value={date} onValueChange={d => set({ date: d })} min={today()} />
      </Field>
    </StepFrame>
  );
}

/** Usual study times: a suggestion the student confirms or changes. The planner keeps finer control. */
function TimesStep({
  busy,
  error,
  onBack,
  onFinish,
}: {
  busy: boolean;
  error: string;
  onBack: () => void;
  onFinish: (availability: Availability) => void;
}) {
  const planner = useApi<PlannerView>('/v1/planner');
  const [days, setDays] = useState<Weekday[] | null>(null);
  const [from, setFrom] = useState(SUGGESTED.from);
  const [until, setUntil] = useState(SUGGESTED.until);
  // Hours already saved, by a setup left halfway, start the step instead of the suggestion.
  useEffect(() => {
    if (!planner.data || days) return;
    const windows = planner.data.availability.windows;
    if (windows.length) {
      setDays([...new Set(windows.map(w => w.day))]);
      setFrom(windows[0]!.startMinutes);
      setUntil(windows[0]!.endMinutes);
    } else setDays(SUGGESTED.days);
  }, [planner.data, days]);
  const chosen = days ?? SUGGESTED.days;
  const valid = chosen.length > 0 && until > from;
  const minutes = until - from;
  const hours =
    `${Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)} h` : ''}${minutes % 60 ? ` ${minutes % 60} min` : ''}`.trim();
  return (
    <StepFrame
      title="When do you usually study?"
      description="Here is a suggestion to start from. Change it to fit your week. Rawi plans study sessions only inside these hours."
      error={error}
      onSubmit={() =>
        onFinish({
          windows: DAYS.filter(d => chosen.includes(d.day)).map(d => ({
            id: crypto.randomUUID(),
            day: d.day,
            startMinutes: from,
            endMinutes: until,
          })),
          exceptions: planner.data?.availability.exceptions ?? [],
          sessionMinutes: planner.data?.availability.sessionMinutes ?? 30,
        })
      }
      actions={
        <>
          <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={onBack}>
            Back
          </Button>
          <Button size="lg" type="submit" loading={busy} disabled={!valid || planner.isPending}>
            {error ? 'Retry' : 'Finish setup'}
          </Button>
        </>
      }
    >
      <fieldset className="flex flex-col gap-1.5" disabled={busy}>
        <legend className="mb-1.5 text-sm font-medium">Days</legend>
        <div className="flex flex-wrap gap-tight">
          {DAYS.map(d => {
            const on = chosen.includes(d.day);
            return (
              <Button
                key={d.day}
                type="button"
                variant={on ? 'primary' : 'secondary'}
                aria-pressed={on}
                aria-label={d.long}
                className="w-14"
                onClick={() => setDays(on ? chosen.filter(x => x !== d.day) : [...chosen, d.day])}
              >
                {d.short}
              </Button>
            );
          })}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-end gap-tight">
        <Field label="From">
          <TimeField value={from} onValueChange={m => setFrom(m ?? 0)} disabled={busy} />
        </Field>
        <Field label="Until">
          <TimeField
            value={until}
            endOfDay
            onValueChange={m => setUntil(m ?? 1440)}
            disabled={busy}
            aria-invalid={until <= from || undefined}
          />
        </Field>
      </div>
      <p className={cn('text-sm', valid ? 'text-muted-foreground' : 'text-danger-text')} aria-live="polite">
        {!chosen.length
          ? 'Choose at least one day.'
          : until <= from
            ? 'The end has to come after the start.'
            : `${hours} on ${chosen.length} ${chosen.length === 1 ? 'day' : 'days'} a week. You can set different hours for each day later in the planner.`}
      </p>
    </StepFrame>
  );
}

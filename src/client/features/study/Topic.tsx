import { useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeftIcon, ArrowRightIcon, BookOpenIcon, ClockIcon, MessageSquareIcon, PlayIcon } from 'lucide-react';
import type { OutlineView, TopicStudy } from '@shared/contracts/outline';
import { MASTERY_LABEL } from '@shared/domain/mastery';

import { Page } from '@/components/layout';
import { useArchived } from '@/lib/shell';
import { MasteryMeter } from '@/components/Meter';
import { EmptyState, ErrorState, PageLoading } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { DocumentBlocks } from '@/features/materials/DocumentView';
import type { ProgressData } from '@/features/progress/parts';
import { STATE_LABEL, studyPlan, topicPath, type PlanTopic } from '@/features/study/plan';
import { StepTrack, stateLine } from '@/features/study/parts';
import { TOPIC_QUESTIONS, useTopicPractice } from '@/features/study/practise';
import { useApi } from '@/lib/data';
import { usePageMeta } from '@/lib/shell';
import { cn } from '@/lib/utils';

const assetUrl = (materialId: string, versionId: string) => (assetId: string) =>
  `/api/v1/materials/${materialId}/versions/${versionId}/assets/${assetId}`;
const readerPath = (materialId: string, versionId: string, blockId?: string | null) =>
  `/materials/${materialId}/versions/${versionId}${blockId ? `#block-${blockId}` : ''}`;

/**
 * A topic page: what it is, where it stands, its theory read from the sections that teach it, and
 * a short practice run at the end. Sections that only mention it are listed as places to look.
 */
export function TopicPage() {
  const { id = '', topicId = '' } = useParams();
  const outline = useApi<OutlineView>(`/v1/courses/${id}/outline`);
  const progress = useApi<ProgressData>('/v1/progress');
  const study = useApi<TopicStudy>(`/v1/courses/${id}/topics/${topicId}/study`);
  const practice = useTopicPractice(id, topicId);
  const archived = useArchived();
  const plan = useMemo(
    () => (outline.data ? studyPlan(outline.data.topics, progress.data?.mastery ?? []) : null),
    [outline.data, progress.data],
  );
  const index = plan?.items.findIndex(i => i.topic.id === topicId) ?? -1;
  const item = index >= 0 ? plan!.items[index]! : null;
  usePageMeta({ crumbs: item ? [{ label: item.topic.title }] : undefined });

  if (outline.isPending || study.isPending)
    return (
      <Page>
        <PageLoading label="Opening the topic" />
      </Page>
    );
  const error = outline.error ?? study.error;
  if (error)
    return (
      <Page>
        <ErrorState
          error={error}
          onRetry={() => {
            void outline.refetch();
            void study.refetch();
          }}
        />
      </Page>
    );
  if (!item || !plan)
    return (
      <Page>
        <EmptyState
          title="This topic is not in the outline any more"
          description="It may have been merged into another topic or removed."
          action={
            <Button asChild variant="secondary">
              <Link to={`/course/${id}`}>Back to the study plan</Link>
            </Button>
          }
        />
      </Page>
    );
  const s = study.data!;
  const topic = item.topic;
  const minutes = s.sections.reduce((n, x) => n + x.minutes, 0);
  const previous = plan.items[index - 1],
    next = plan.items[index + 1];
  const byId = new Map(plan.items.map(i => [i.topic.id, i]));
  const buildsOn = topic.buildsOn.flatMap(t => byId.get(t) ?? []);
  const leadsTo = plan.items.filter(i => i.topic.buildsOn.includes(topicId));
  const tutor = `/course/${id}/tutor?topicId=${topicId}`;
  const practiseButton = (size: 'lg' | 'md' = 'lg') => (
    <Button
      size={size}
      loading={practice.starting}
      disabled={!s.sections.length || archived}
      onClick={() => void practice.start()}
    >
      <PlayIcon />
      {item.state === 'new' ? 'Practise' : 'Practise again'}
    </Button>
  );

  return (
    <Page>
      <header className="flex flex-col gap-gutter">
        <div className="flex flex-col gap-1.5">
          <span className="text-muted-foreground text-sm">
            {[topic.module, `Topic ${index + 1} of ${plan.total}`].filter(Boolean).join(' · ')}
          </span>
          <div className="flex flex-wrap items-start justify-between gap-x-base gap-y-snug">
            <h1 className="min-w-0 font-serif text-3xl leading-tight font-medium tracking-tight text-balance">
              {topic.title}
            </h1>
            <div className="flex flex-wrap items-center gap-tight">
              <Button asChild variant="secondary" size="lg">
                <Link to={tutor}>
                  <MessageSquareIcon />
                  Ask the tutor
                </Link>
              </Button>
              {practiseButton()}
            </div>
          </div>
          {topic.summary && <p className="text-muted-foreground max-w-prose text-base">{topic.summary}</p>}
        </div>
        <div className="flex flex-col gap-snug border-y py-base">
          <StepTrack state={item.state} className="max-w-xs" />
          <div className="flex flex-wrap items-center gap-x-base gap-y-1">
            <p className="text-muted-foreground text-base">{stateLine(item.state, item.mastery?.dueOn)}</p>
            {item.mastery && item.mastery.level !== 'not-checked' && (
              <span className="sm:border-l sm:pl-base">
                <MasteryMeter
                  level={item.mastery.level}
                  secure={item.mastery.secure}
                  sections={item.mastery.sections}
                />
              </span>
            )}
          </div>
          {practice.error && <FieldError>{practice.error}</FieldError>}
        </div>
      </header>

      {!s.sections.length ? (
        <EmptyState
          title="No section of your materials teaches this topic yet"
          description={
            s.mentions.length
              ? 'It is only mentioned in passing. Read where it comes up, add a material that teaches it, or ask the tutor.'
              : `Add the reading that covers ${topic.title}, such as the chapter or paper your course sets for it. Until then the tutor explains it from general knowledge, marked as not from your materials.`
          }
          action={
            <Button asChild variant="secondary">
              <Link to={`/course/${id}/materials`}>Add the reading</Link>
            </Button>
          }
        />
      ) : (
        <div className="grid gap-section lg:grid-cols-[13rem_minmax(0,1fr)]">
          <aside className="hidden lg:block">
            <nav
              aria-label="Sections of this topic"
              className="sticky top-6 flex flex-col gap-base text-sm [&>*+*]:border-t [&>*+*]:pt-base"
            >
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <ClockIcon className="size-3.5" aria-hidden />
                  {minutes} min read
                </span>
                <ol className="mt-2 flex flex-col border-l">
                  {s.sections.map(x => (
                    <li key={x.id}>
                      <a
                        href={`#section-${x.id}`}
                        className="text-muted-foreground hover:text-foreground -ml-px block border-l border-transparent py-1 pl-3 hover:border-border-strong"
                      >
                        {x.heading || x.materialTitle}
                        {x.heading && s.sections.filter(o => o.heading === x.heading).length > 1 && (
                          <span className="text-muted-foreground block text-xs">{x.materialTitle}</span>
                        )}
                      </a>
                    </li>
                  ))}
                </ol>
              </div>
              <TopicLinks title="Builds on" items={buildsOn} courseId={id} />
              <TopicLinks title="Leads to" items={leadsTo} courseId={id} />
            </nav>
          </aside>

          <article className="flex min-w-0 flex-col gap-section">
            {s.sections.map(x => (
              <section key={x.id} id={`section-${x.id}`} className="flex scroll-mt-6 flex-col gap-snug">
                <div className="flex flex-col gap-1 border-b pb-snug">
                  <h2 className="text-lg font-semibold tracking-tight">{x.heading || x.materialTitle}</h2>
                  <div className="text-muted-foreground flex flex-wrap items-center gap-x-snug gap-y-1 text-sm">
                    <Link
                      to={readerPath(x.materialId, x.versionId, x.blocks[0]?.id)}
                      className="hover:text-foreground inline-flex items-center gap-1.5"
                    >
                      <BookOpenIcon className="size-3.5" aria-hidden />
                      {x.materialTitle}
                    </Link>
                    <span>{x.minutes} min</span>
                    <span>{MASTERY_LABEL[x.level]}</span>
                  </div>
                </div>
                {(x.summary || x.keyTerms.length > 0) && (
                  <div className="bg-surface flex flex-col gap-tight rounded-md border px-4 py-3">
                    {x.summary && (
                      <p className="text-base">
                        <span className="font-medium">In short. </span>
                        {x.summary}
                      </p>
                    )}
                    {x.keyTerms.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground text-sm">Key terms</span>
                        {x.keyTerms.map(term => (
                          <Badge key={term} variant="outline">
                            {term}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <DocumentBlocks
                  blocks={x.blocks[0]?.type === 'heading' && x.heading ? x.blocks.slice(1) : x.blocks}
                  pagination={x.pagination}
                  assetUrl={assetUrl(x.materialId, x.versionId)}
                />
              </section>
            ))}

            {s.mentions.length > 0 && (
              <section className="flex flex-wrap items-baseline gap-x-snug gap-y-1 border-t pt-base">
                <h2 className="text-muted-foreground text-base font-normal">Also mentioned in</h2>
                <ul className="flex flex-wrap gap-x-snug gap-y-1 text-base">
                  {s.mentions.map(m => (
                    <li key={`${m.materialId}:${m.sectionKey}`}>
                      <Link
                        to={readerPath(m.materialId, m.versionId, m.blockId)}
                        className="text-primary-text hover:underline"
                        title={m.materialTitle}
                      >
                        {m.heading || m.materialTitle}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <div className="bg-card flex flex-col items-start gap-snug rounded-lg border p-gutter shadow-raised">
              <h2 className="font-serif text-xl font-medium">
                {item.state === 'new' ? 'Ready to practise?' : 'Check it again'}
              </h2>
              <p className="text-muted-foreground max-w-prose text-base">
                {TOPIC_QUESTIONS} questions on this topic, ones you have not seen first, marked as you go. A miss brings
                the section back for review tomorrow.
              </p>
              {practiseButton()}
              {practice.error && <FieldError>{practice.error}</FieldError>}
            </div>

            <nav aria-label="Other topics" className="grid gap-snug sm:grid-cols-2">
              {previous ? <Neighbour item={previous} courseId={id} direction="previous" /> : <span />}
              {next && <Neighbour item={next} courseId={id} direction="next" />}
            </nav>
          </article>
        </div>
      )}
    </Page>
  );
}

function TopicLinks({ title, items, courseId }: { title: string; items: PlanTopic[]; courseId: string }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground">{title}</span>
      <ul className="flex flex-col gap-tight">
        {items.map(i => (
          <li key={i.topic.id} className="flex flex-col">
            <Link to={topicPath(courseId, i.topic.id)} className="text-primary-text hover:underline">
              {i.topic.title}
            </Link>
            <span className="text-muted-foreground text-sm">{STATE_LABEL[i.state]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Neighbour({
  item,
  courseId,
  direction,
}: {
  item: PlanTopic;
  courseId: string;
  direction: 'previous' | 'next';
}) {
  return (
    <Link
      to={topicPath(courseId, item.topic.id)}
      className={cn(
        'hover:bg-accent flex items-center gap-snug rounded-lg border px-4 py-3 transition-colors',
        direction === 'next' && 'flex-row-reverse sm:col-start-2 sm:text-right',
      )}
    >
      {direction === 'previous' ? (
        <ArrowLeftIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
      ) : (
        <ArrowRightIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-muted-foreground text-sm">
          {direction === 'previous' ? 'Previous' : 'Next'} · {STATE_LABEL[item.state]}
        </span>
        <span className="truncate font-medium">{item.topic.title}</span>
      </span>
    </Link>
  );
}

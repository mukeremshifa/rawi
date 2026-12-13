import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  FileTextIcon,
  FolderOpenIcon,
  HistoryIcon,
  LibraryIcon,
  ListChecksIcon,
  MessageCircleIcon,
  SearchIcon,
  TextQuoteIcon,
} from 'lucide-react';
import type { SearchResults } from '../../../server/api-types';

import { MarkAllRead, ReminderList } from '@/app/Reminders';
import { Page, PageHeader, Toolbar } from '@/components/layout';
import { ErrorState } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ListLoading } from '@/components/ui/list';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useApi } from '@/lib/data';

const KIND_ICON: Record<string, typeof SearchIcon> = {
  Course: LibraryIcon,
  Material: FileTextIcon,
  Topic: FolderOpenIcon,
  'Practice set': ListChecksIcon,
  'Tutor session': MessageCircleIcon,
  Attempt: HistoryIcon,
  Section: TextQuoteIcon,
};
const KIND_PLURAL: Record<string, string> = {
  Course: 'Courses',
  Material: 'Materials',
  Topic: 'Topics',
  'Practice set': 'Practice sets',
  'Tutor session': 'Tutor sessions',
  Attempt: 'Attempts',
  Section: 'In your materials',
};

/** The text with the searched words in bold. */
function Highlight({ text, query }: { text: string; query: string }) {
  const words = query
    .split(/\s+/)
    .filter(w => w.length >= 2)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return text;
  const parts = text.split(new RegExp(`(${words.join('|')})`, 'gi'));
  return parts.map((part, i) =>
    i % 2 ? (
      <strong key={i} className="font-semibold">
        {part}
      </strong>
    ) : (
      part
    ),
  );
}

/**
 * Search: titles across courses, materials, topics, sets, sessions and attempts, and the text of
 * current materials, one result per section with a snippet that opens the passage in the reader.
 */
export function Search() {
  const [params, setParams] = useSearchParams();
  const submitted = params.get('q') ?? '';
  const [query, setQuery] = useState(submitted);
  useEffect(() => {
    const t = setTimeout(() => {
      if (query.trim() !== submitted) setParams(query.trim() ? { q: query.trim() } : {}, { replace: true });
    }, 300);
    return () => clearTimeout(t);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps
  const data = useApi<SearchResults>(submitted.length >= 2 ? `/v1/search?q=${encodeURIComponent(submitted)}` : null);
  const groups = [...new Set(data.data?.results.map(r => r.category) ?? [])];
  return (
    <Page width="narrow">
      <PageHeader title="Search" />
      <div className="relative">
        <SearchIcon className="text-muted-foreground absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
        <Input
          aria-label="Search your workspace"
          autoFocus
          className="h-10 pl-9 text-md"
          maxLength={100}
          placeholder="Search titles and the text of your materials"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      </div>
      {submitted.length < 2 ? (
        <p className="text-muted-foreground">Type at least two letters.</p>
      ) : data.isPending ? (
        <ListLoading rows={4} label="Searching" />
      ) : data.error ? (
        <ErrorState error={data.error} onRetry={() => void data.refetch()} />
      ) : !data.data.results.length ? (
        <p className="text-muted-foreground">Nothing matches "{submitted}".</p>
      ) : (
        <div className="flex flex-col gap-gutter">
          <p className="text-muted-foreground text-sm">
            {data.data.results.length} {data.data.results.length === 1 ? 'result' : 'results'}
          </p>
          {groups.map(group => {
            const rows = data.data.results.filter(r => r.category === group);
            const Icon = KIND_ICON[group] ?? FileTextIcon;
            return (
              <section key={group} className="flex flex-col gap-tight">
                <h2 className="text-muted-foreground flex gap-tight px-tight text-sm font-medium">
                  {KIND_PLURAL[group] ?? group}
                  <span className="tabular">{rows.length}</span>
                </h2>
                <ul className="divide-y border-y">
                  {rows.map(r => (
                    <li key={r.to + r.title}>
                      <Link
                        to={r.to}
                        className="hover:bg-hover focus-visible:bg-hover flex items-center gap-snug px-tight py-2.5 text-base outline-none"
                      >
                        <Icon className="text-muted-foreground size-4 shrink-0" aria-hidden />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">
                            <Highlight text={r.title} query={submitted} />
                          </span>
                          {(r.material || r.course) && (
                            <span className="text-muted-foreground truncate text-sm">
                              {[r.material, r.course].filter(Boolean).join(' · ')}
                            </span>
                          )}
                          {r.snippet && (
                            <span className="text-muted-foreground mt-0.5 line-clamp-2 text-sm">
                              <Highlight text={r.snippet} query={submitted} />
                            </span>
                          )}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-sm">{group}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      {data.data && data.data.results.length > 0 && (
        <p className="text-muted-foreground text-sm">
          Up to {data.data.limitPerCategory} results per kind. Try a longer phrase to narrow it down.
        </p>
      )}
    </Page>
  );
}

/** Reminders: everything the header bell shows, in full. */
export function Notifications() {
  const [shown, setShown] = useState<'new' | 'dismissed'>('new');
  return (
    <Page width="narrow">
      <PageHeader
        title="Reminders"
        description="Shown in the app only. Nothing is sent by email."
        actions={
          <Button asChild variant="secondary">
            <Link to="/settings/study">Reminder settings</Link>
          </Button>
        }
      />
      <div className="flex flex-col gap-snug">
        <Toolbar actions={shown === 'new' ? <MarkAllRead /> : undefined}>
          <SegmentedControl
            aria-label="Which reminders"
            value={shown}
            onValueChange={setShown}
            options={[
              { value: 'new', label: 'Showing' },
              { value: 'dismissed', label: 'Dismissed' },
            ]}
          />
        </Toolbar>
        <ReminderList page dismissed={shown === 'dismissed'} />
      </div>
    </Page>
  );
}

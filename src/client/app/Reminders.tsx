import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BellIcon, CalendarIcon, CheckIcon, ClockIcon, RotateCwIcon, XIcon } from 'lucide-react';
import type { NotificationsView } from '../../server/api-types';

import { DueLabel } from '@/components/domain';
import { ErrorState, LoadingState } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Hint } from '@/components/ui/tooltip';
import { useApi, useSave } from '@/lib/data';
import { keys } from '@/lib/query';
import { cn } from '@/lib/utils';

// Reminders change slowly: every few minutes while the page is open, and when you come back to it.
const REMINDERS = { refetchInterval: 5 * 60_000, refetchOnWindowFocus: true };

const REMINDER_ICON: Record<string, typeof BellIcon> = {
  Assessment: CalendarIcon,
  'Planned study': ClockIcon,
  'Due review': RotateCwIcon,
};

export const REMINDER_CATEGORY: Record<string, string> = {
  Assessment: 'Assessment',
  'Planned study': 'Planned study',
  'Due review': 'Review due',
};

/** The reminder list, shared by the header popover and the full page. */
export function ReminderList({
  onNavigate,
  limit,
  page,
}: {
  onNavigate?: () => void;
  limit?: number;
  /** Rows under hairlines with Open, for the full page. */
  page?: boolean;
}) {
  const data = useApi<NotificationsView>('/v1/notifications', REMINDERS);
  const save = useSave();
  if (data.isPending) return <LoadingState lines={3} label="Loading reminders" />;
  if (data.error) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  const rows = data.data.reminders.slice(0, limit);
  const mark = (key: string, status: 'read' | 'dismissed') => {
    save.run<NotificationsView>(
      { path: '/v1/notifications', method: 'PATCH', body: { operationId: crypto.randomUUID(), key, status } },
      {
        id: `${key}:${status}`,
        onSuccess: value => {
          data.setData(value);
        },
        invalidate: [keys.notifications],
      },
    );
  };
  if (!rows.length) return <p className="text-muted-foreground px-1 py-2 text-base">Nothing needs your attention.</p>;
  return (
    <div className="flex flex-col gap-1">
      {save.error && (
        <p role="alert" className="text-danger-text text-sm">
          {save.error}{' '}
          <Button variant="link" size="sm" onClick={save.retry}>
            Retry
          </Button>
        </p>
      )}
      <ul className={cn('flex flex-col', page ? 'divide-y border-y' : '-mx-1')}>
        {rows.map(r => {
          const Icon = REMINDER_ICON[r.category] ?? BellIcon;
          return (
            <li
              key={r.key}
              className={cn(
                'group flex items-start gap-tight',
                page ? 'py-snug' : 'hover:bg-hover rounded-md px-1 py-tight',
              )}
            >
              <span
                className={cn(
                  'mt-2 size-1.5 shrink-0 rounded-full',
                  r.status === 'read' ? 'bg-transparent' : 'bg-primary',
                )}
                aria-hidden
              />
              <Icon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
              <Link to={r.to} onClick={onNavigate} className="min-w-0 flex-1">
                <span className="block truncate text-base font-medium">{r.title}</span>
                <span className="text-muted-foreground flex gap-1.5 text-sm">
                  {REMINDER_CATEGORY[r.category] ?? r.category}
                  <span aria-hidden>·</span>
                  <DueLabel date={r.date} />
                </span>
                {r.status !== 'read' && <span className="sr-only">Unread</span>}
              </Link>
              <span
                className={cn(
                  'flex shrink-0 items-center gap-0.5',
                  !page && 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100',
                )}
              >
                {page && (
                  <Button asChild variant="ghost" size="sm">
                    <Link to={r.to}>Open</Link>
                  </Button>
                )}
                {r.status !== 'read' && (
                  <Hint label="Mark read">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Mark ${r.title} read`}
                      disabled={save.busy}
                      onClick={() => mark(r.key, 'read')}
                    >
                      <CheckIcon />
                    </Button>
                  </Hint>
                )}
                <Hint label="Dismiss">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Dismiss ${r.title}`}
                    disabled={save.busy}
                    onClick={() => mark(r.key, 'dismissed')}
                  >
                    <XIcon />
                  </Button>
                </Hint>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The header bell. Shows a dot while anything is unread. */
export function RemindersButton() {
  const [open, setOpen] = useState(false);
  const data = useApi<NotificationsView>('/v1/notifications', REMINDERS);
  const unread = data.data?.reminders.filter(r => r.status !== 'read').length ?? 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label="Reminders">
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="relative"
            aria-label={unread ? `Reminders, ${unread} unread` : 'Reminders'}
          >
            <BellIcon />
            {unread > 0 && (
              <span
                className="bg-primary ring-background absolute top-1.5 right-1.5 size-2 rounded-full ring-2"
                aria-hidden
              />
            )}
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="end" className="w-96 p-0">
        <p className="border-b px-base py-snug text-base font-semibold">Reminders</p>
        <div className="max-h-96 overflow-y-auto px-tight py-1">
          <ReminderList onNavigate={() => setOpen(false)} limit={8} />
        </div>
        <Link
          to="/notifications"
          onClick={() => setOpen(false)}
          className="text-primary-text bg-surface hover:bg-hover block border-t px-base py-tight text-sm"
        >
          See all reminders
        </Link>
      </PopoverContent>
    </Popover>
  );
}

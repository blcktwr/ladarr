import type { LogEntry, LogsResponse } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Badge, Dropdown, EmptyState, List, Spinner, Text } from 'nebula';
import { useState } from 'react';
import { LoadFailed } from '../../components/index.ts';
import { t } from '../../i18n/index.ts';
import { LogRow } from '../../lib/log-row.tsx';

// The name that a person reads for each event. An event of an older version shows its own name.
const EVENTS: Record<string, string> = {
  added: 'Added',
  metadata: 'Metadata',
  search_started: 'Search started',
  search: 'Search result',
  release_rejected: 'Release rejected',
  release_chosen: 'Release selected',
  search_ended: 'Search ended',
  download_started: 'Download started',
  download_completed: 'Download complete',
  import_completed: 'Import complete',
  waiting: 'Waiting',
  retry: 'Retry',
  blocked: 'Stopped',
  user_action: 'User action',
  file_missing: 'File missing',
};

// The same step of several episodes shows as one row, when the lines come within this time of the first one.
const GROUP_MS = 60_000;

type Group = { key: string; entries: LogEntry[] };

const episodeOf = (entry: LogEntry) => {
  const found = /:(\d+)x(\d+)$/.exec(String(entry.itemId ?? ''));
  return found ? { season: Number(found[1]), number: Number(found[2]) } : null;
};

// The rows of a log, the oldest first. In the log of a series, the lines of one step of several episodes make one row.
// The key of a row stays the same when new lines arrive, also for two equal lines.
function groupsOf(entries: LogEntry[], itemId: string) {
  const groups: Group[] = [];
  const open = new Map<string, Group>();
  const equal = new Map<string, number>();
  for (const entry of entries) {
    const line = JSON.stringify([entry.time, entry.itemId, entry.event, entry.message]);
    const nth = equal.get(line) ?? 0;
    equal.set(line, nth + 1);
    const step = JSON.stringify([entry.event, entry.level, entry.message]);
    const episode = entry.itemId !== itemId && episodeOf(entry);
    const group = open.get(step);
    if (episode && group && Date.parse(entry.time) - Date.parse(group.entries[0]!.time) <= GROUP_MS && !group.entries.some((other) => other.itemId === entry.itemId)) {
      group.entries.push(entry);
      continue;
    }
    const next = { key: `${line}${nth}`, entries: [entry] };
    groups.push(next);
    if (episode) open.set(step, next);
  }
  return groups;
}

const pad = (value: number) => String(value).padStart(2, '0');

// The episodes of a row, such as "S01E01–E03" or "S01E02, S02E01". A row with no episode of the series has none.
function episodesOf(group: Group, itemId: string) {
  const points = group.entries
    .flatMap((entry) => (entry.itemId !== itemId ? (episodeOf(entry) ?? []) : []))
    .sort((a, b) => a.season - b.season || a.number - b.number);
  const runs: { season: number; from: number; to: number }[] = [];
  for (const { season, number } of points) {
    const last = runs.at(-1);
    if (last?.season === season && number === last.to + 1) last.to = number;
    else runs.push({ season, from: number, to: number });
  }
  return runs
    .map((run, index) => `${runs[index - 1]?.season === run.season ? '' : `S${pad(run.season)}`}E${pad(run.from)}${run.to > run.from ? `–E${pad(run.to)}` : ''}`)
    .join(', ');
}

// The time ranges of the logs of a target.
type LogPeriod = 'all' | 'hour' | 'day' | 'week';
const logPeriods: { value: LogPeriod; label: string; ms?: number }[] = [
  { value: 'all', label: 'All time' },
  { value: 'hour', label: 'Last hour', ms: 60 * 60_000 },
  { value: 'day', label: 'Last 24 hours', ms: 24 * 60 * 60_000 },
  { value: 'week', label: 'Last 7 days', ms: 7 * 24 * 60 * 60_000 },
];

const logKey = (entryId: string, itemType: string) => `/system/logs?limit=200&kind=logs&type=catalog&itemId=${entryId}&itemType=${itemType}`;

// The events of the entries, for the filter of the events.
const eventsOf = (entries: LogEntry[]) => [...new Set(entries.map((entry) => entry.event).filter((event): event is string => typeof event === 'string' && event !== ''))].sort();

const eventName = (event: string) => (Object.hasOwn(EVENTS, event) ? t(EVENTS[event]!) : event);

// The entries that fit the filters. A time range counts from the moment that the panel opens.
const shownLogs = (entries: LogEntry[], period: LogPeriod, event: string) => {
  const window = logPeriods.find((item) => item.value === period)?.ms;
  const since = window === undefined ? 0 : Date.now() - window;
  return entries.filter((entry) => (!window || Date.parse(entry.time) >= since) && (!event || entry.event === event));
};

function LogFilters({ period, onPeriod, event, onEvent, events }: { period: LogPeriod; onPeriod: (value: LogPeriod) => void; event: string; onEvent: (value: string) => void; events: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-4 w-full">
      <Dropdown label={t('Time')} value={period} options={logPeriods.map((item) => ({ value: item.value, label: t(item.label) }))} onValueChange={(value) => onPeriod((value ?? 'all') as LogPeriod)} />
      <Dropdown label={t('Event')} value={event} options={[{ value: '', label: t('All events') }, ...events.map((item) => ({ value: item, label: eventName(item) }))]} onValueChange={(value) => onEvent(value ?? '')} />
    </div>
  );
}

// The mark of a line that is not a normal step.
function LevelBadge({ level }: { level: string | undefined }) {
  if (level === 'warn') return <Badge tone="warning">{t('Warning')}</Badge>;
  if (level === 'error') return <Badge tone="danger">{t('Error')}</Badge>;
  return null;
}

// The entries of a log, the newest first.
function LogList({ entries, itemId }: { entries: LogEntry[]; itemId: string }) {
  // The newest entry comes first, as in Settings.
  const rows = groupsOf(entries, itemId).reverse();
  if (rows.length === 0) return <EmptyState>{t('No log entries.')}</EmptyState>;
  return (
    <List>
      {rows.map((group) => {
        const first = group.entries[0]!;
        const episodes = episodesOf(group, itemId);
        return (
          <LogRow
            key={group.key}
            entry={first}
            entries={group.entries}
            mark={
              <>
                <LevelBadge level={first.level} />
                {episodes && <Text variant="small">{episodes}</Text>}
              </>
            }
          />
        );
      })}
    </List>
  );
}

// The log of an item: the entries that the server wrote for it. The log of a series holds the entries of its episodes.
export function EntryLogs({ entryId, itemType }: { entryId: string; itemType: string }) {
  // The panel is open while this component is mounted, so the new entries arrive without a reload.
  const { data, error, refetch } = useQuery<LogsResponse>({ queryKey: [logKey(entryId, itemType)], refetchInterval: 2_000 });
  const [period, setPeriod] = useState<LogPeriod>('all');
  const [event, setEvent] = useState('');
  if (error && !data) return <LoadFailed onRetry={() => void refetch()} />;
  if (!data) return <Spinner label={t('Loading')} />;
  return (
    <div className="grid gap-5 w-full">
      <LogFilters period={period} onPeriod={setPeriod} event={event} onEvent={setEvent} events={eventsOf(data.entries)} />
      <LogList entries={shownLogs(data.entries, period, event)} itemId={entryId} />
    </div>
  );
}

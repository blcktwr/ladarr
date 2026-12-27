import type { RatioRuleView, RatioTrackerView, RatioView } from '@ladarr/shared/types';
import { BUFFER } from '@ladarr/shared/ratio';
import { Ban, Check, Gift, InfinityIcon, Pause, RadioTower, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { ActionMenu, Badge, Modal, Progress, SearchField, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { Empty } from './empty.tsx';
import { ratioText, sizeText, torrentsText } from './format.ts';
import { QuotaForm } from './quota-form.tsx';
import { DeleteRule, RuleModal } from './rule-form.tsx';

// The part of the download limit from which a tracker is near it.
const NEAR = 90;

// One row for each tracker.
type Item = { tracker: RatioTrackerView; rule?: RatioRuleView };

const itemsOf = ({ trackers, rules }: RatioView): Item[] =>
  trackers.map((tracker) => ({ tracker, rule: rules.find((rule) => rule.id === tracker.ruleId) })).sort((a, b) => a.tracker.domain.localeCompare(b.tracker.domain));

// The numbers of a row. A rule decides for all its domains, so its trackers show the numbers of the rule.
function numbers({ tracker, rule }: Item) {
  const { uploaded, downloaded } = rule ?? tracker;
  const freeleech = Boolean(tracker.freeleech && tracker.freeleech.until > Date.now());
  if (!rule) return { uploaded, downloaded, state: freeleech ? ('freeleech' as const) : undefined };
  const { holdBelow, releaseAbove } = rule.byBuffer ? BUFFER : rule;
  const held = rule.enabled && rule.state === 'held' && !freeleech;
  const limit = uploaded / holdBelow;
  const percent = held ? 100 : !downloaded ? 0 : limit > 0 ? (downloaded / limit) * 100 : 100;
  // What can download before a hold, or what must upload before a release.
  const buffer = Math.max(0, held ? releaseAbove * downloaded - uploaded : limit - downloaded);
  const state = freeleech ? ('freeleech' as const) : !rule.enabled ? ('paused' as const) : held ? ('held' as const) : percent >= NEAR ? ('near' as const) : ('ok' as const);
  return { uploaded, downloaded, limit, percent, buffer, state };
}

const badges = {
  ok: { tone: 'success', label: 'OK', icon: <Check /> },
  near: { tone: 'warning', label: 'Near the limit', icon: <TriangleAlert /> },
  held: { tone: 'danger', label: 'Held', icon: <Ban /> },
  paused: { tone: 'neutral', label: 'Paused', icon: <Pause /> },
  freeleech: { tone: 'accent', label: 'Freeleech', icon: <Gift /> },
} as const;

type TrackerListProps = {
  data?: RatioView;
  // Sends a change, and reads the data again.
  run: (path: string, method: string, body?: unknown) => Promise<void>;
  onSaved: () => void;
};

export function TrackerList({ data, run, onSaved }: TrackerListProps) {
  const [search, setSearch] = useState('');
  // The rule modal: the rule that changes, or the domain that a new rule starts with.
  const [form, setForm] = useState<{ rule?: RatioRuleView; domain?: string } | null>(null);
  const [quota, setQuota] = useState<string | null>(null);
  const [removing, setRemoving] = useState<RatioRuleView | null>(null);

  const items = data ? itemsOf(data) : [];
  const term = search.trim().toLowerCase();
  const answered = data?.clients.some((client) => client.readAt !== null);
  const editing = items.find((item) => item.tracker.domain === quota);

  const done = () => {
    setForm(null);
    setQuota(null);
    onSaved();
  };

  const rows = items
    .filter((item) => item.tracker.domain.includes(term))
    .map((item) => {
      const { rule, tracker } = item;
      const { domain } = tracker;
      const { uploaded, downloaded, limit, percent, buffer, state } = numbers(item);
      // A client that never answered and a tracker with no saved bytes give no ratio.
      const unknown = !answered && !uploaded && !downloaded;
      const badge = state && badges[state];
      const quotaItem = { label: t('Change quota'), onClick: () => setQuota(domain) };
      return {
        key: domain,
        cells: [
          <div className="grid gap-0.5">
            <div className="flex items-center gap-2.5">
              <span>{domain}</span>
              {badge && (
                <Badge tone={badge.tone}>
                  {badge.icon}
                  {t(badge.label)}
                </Badge>
              )}
            </div>
            <Text variant="small">{torrentsText(tracker.torrents)}</Text>
          </div>,
          unknown ? t('No data') : ratioText(uploaded, downloaded),
          unknown ? (
            ''
          ) : percent === undefined ? (
            sizeText(downloaded)
          ) : (
            <div className="grid gap-1 min-w-36">
              <span>
                {sizeText(downloaded)} / {sizeText(limit)}
              </span>
              <Progress value={percent} label={`${domain} ${t('Downloaded')}`} />
            </div>
          ),
          unknown ? '' : buffer === undefined ? <InfinityIcon className="size-4.5" role="img" aria-label={t('No limit')} /> : sizeText(buffer),
          <ActionMenu
            label={t('Actions for {name}', { name: domain })}
            items={
              rule
                ? [
                    { label: t('Edit rule'), onClick: () => setForm({ rule }) },
                    quotaItem,
                    { label: rule.enabled ? t('Pause rule') : t('Resume rule'), onClick: () => void run(`/ratio/rules/${rule.id}`, 'PATCH', { enabled: !rule.enabled }) },
                    { label: t('Delete rule'), danger: true, onClick: () => setRemoving(rule) },
                  ]
                : [{ label: t('Add rule'), onClick: () => setForm({ domain }) }, quotaItem]
            }
          />,
        ],
      };
    });

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      {items.length > 0 && <SearchField aria-label={t('Search trackers')} placeholder={t('Search trackers')} value={search} onChange={setSearch} />}
      {data && !items.length ? (
        <Empty icon={RadioTower} title={t('No trackers yet')} line={answered ? t('qBittorrent has no torrents') : t('They show up once qBittorrent connects')} />
      ) : data && !rows.length ? (
        <Empty icon={RadioTower} title={t('No matching trackers')} line={t('Try another name')} />
      ) : (
        <Table
          aria-label={t('Trackers')}
          loading={!data}
          minWidth="48rem"
          columns={[{ label: t('Tracker') }, { label: t('Ratio') }, { label: t('Downloaded') }, { label: t('Buffer') }, { label: t('Actions'), hideLabel: true, align: 'end' }]}
          rows={rows}
        />
      )}
      {form && data && <RuleModal rule={form.rule} domain={form.domain} rules={data.rules} trackers={data.trackers.map((tracker) => tracker.domain)} onClose={() => setForm(null)} onDone={done} />}
      {editing && (
        <Modal open onOpenChange={(next) => !next && setQuota(null)} title={t('Change quota')}>
          <QuotaForm
            domain={editing.tracker.domain}
            uploaded={(editing.rule ?? editing.tracker).uploaded}
            downloaded={(editing.rule ?? editing.tracker).downloaded}
            purchases={editing.tracker.purchases}
            freeleech={editing.tracker.freeleech}
            onDone={done}
          />
        </Modal>
      )}
      <DeleteRule rule={removing} run={run} onClose={() => setRemoving(null)} />
    </div>
  );
}

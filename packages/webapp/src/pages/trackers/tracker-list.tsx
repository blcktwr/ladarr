import type { RatioRuleView, RatioTrackerView, RatioView } from '@ladarr/shared/types';
import { BUFFER } from '@ladarr/shared/ratio';
import { Ban, Check, Gift, Pause, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { ActionMenu, Badge, Button, Confirm, Modal, Progress, SearchField, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { ratioText, sizeText, torrentsText } from './format.ts';
import { QuotaForm } from './quota-form.tsx';
import { RuleForm } from './rule-form.tsx';

// The part of the download limit from which a tracker is near it.
const NEAR = 90;

// One row for each tracker, and one for each rule that has no torrents.
type Item = { name: string; domain: string; tracker?: RatioTrackerView; rule?: RatioRuleView };

const itemsOf = ({ trackers, rules }: RatioView): Item[] =>
  [
    ...trackers.map((tracker) => ({ name: tracker.domain, domain: tracker.domain, tracker, rule: rules.find((rule) => rule.id === tracker.ruleId) })),
    ...rules.filter((rule) => !trackers.some((tracker) => tracker.ruleId === rule.id)).map((rule) => ({ name: rule.domains.join(', '), domain: rule.domains[0]!, rule })),
  ].sort((a, b) => a.name.localeCompare(b.name));

// The numbers of a row. A rule decides for all its domains, so its trackers show the numbers of the rule.
function numbers({ tracker, rule }: Item) {
  const { uploaded, downloaded } = (rule ?? tracker)!;
  const freeleech = Boolean(tracker?.freeleech && tracker.freeleech.until > Date.now());
  if (!rule) return { uploaded, downloaded, state: freeleech ? ('freeleech' as const) : ('none' as const) };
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
  none: { tone: 'neutral', label: 'No rule', icon: null },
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
  const editing = items.find((item) => item.domain === quota);

  const done = () => {
    setForm(null);
    setQuota(null);
    onSaved();
  };

  const rows = items
    .filter((item) => item.name.includes(term))
    .map((item) => {
      const { name, domain, rule, tracker } = item;
      const { uploaded, downloaded, limit, percent, buffer, state } = numbers(item);
      // A client that never answered and a tracker with no saved bytes give no ratio.
      const unknown = !answered && !uploaded && !downloaded;
      const badge = badges[state];
      const quotaItem = { label: t('Change quota'), onClick: () => setQuota(domain) };
      return {
        key: name,
        cells: [
          <div className="grid gap-0.5">
            <span>{name}</span>
            <Text variant="small">{torrentsText(tracker?.torrents ?? 0)}</Text>
          </div>,
          <Badge tone={badge.tone}>
            {badge.icon}
            {t(badge.label)}
          </Badge>,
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
              <Progress value={percent} label={`${name} ${t('Downloaded')}`} />
            </div>
          ),
          unknown || buffer === undefined ? '' : sizeText(buffer),
          <ActionMenu
            label={t('Actions for {name}', { name })}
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
      <SearchField aria-label={t('Search trackers')} placeholder={t('Search trackers')} value={search} onChange={setSearch} />
      <Table
        aria-label={t('Trackers')}
        loading={!data}
        minWidth="48rem"
        action={
          <Button disabled={!data} onClick={() => setForm({})}>
            <Plus />
            {t('Add rule')}
          </Button>
        }
        columns={[{ label: t('Tracker') }, { label: t('State') }, { label: t('Ratio') }, { label: t('Downloaded') }, { label: t('Buffer') }, { label: t('Actions'), hideLabel: true, align: 'end' }]}
        rows={rows}
      />
      {form && data && (
        <Modal open onOpenChange={(next) => !next && setForm(null)} title={form.rule ? t('Edit rule') : t('Add rule')}>
          <RuleForm rule={form.rule} domain={form.domain} rules={data.rules} onDone={done} />
        </Modal>
      )}
      {editing && (
        <Modal open onOpenChange={(next) => !next && setQuota(null)} title={t('Change quota')}>
          <QuotaForm
            domain={editing.domain}
            uploaded={(editing.rule ?? editing.tracker)!.uploaded}
            downloaded={(editing.rule ?? editing.tracker)!.downloaded}
            purchases={editing.tracker?.purchases ?? []}
            freeleech={editing.tracker?.freeleech ?? null}
            onDone={done}
          />
        </Modal>
      )}
      <Confirm
        open={Boolean(removing)}
        onOpenChange={(next) => !next && setRemoving(null)}
        title={t('Delete {name}?', { name: removing?.name ?? '' })}
        confirm={t('Delete')}
        onConfirm={() => {
          void run(`/ratio/rules/${removing!.id}`, 'DELETE');
          setRemoving(null);
        }}
      />
    </div>
  );
}

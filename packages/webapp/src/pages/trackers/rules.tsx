import type { RatioRuleView, RatioView } from '@ladarr/shared/types';
import { BUFFER } from '@ladarr/shared/ratio';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { ActionMenu, Button, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { Empty } from './empty.tsx';
import { DeleteRule, RuleModal } from './rule-form.tsx';

type RulesProps = {
  data?: RatioView;
  // Sends a change, and reads the data again.
  run: (path: string, method: string, body?: unknown) => Promise<void>;
  onSaved: () => void;
};

export function Rules({ data, run, onSaved }: RulesProps) {
  // The rule modal: the rule that changes, or none for a new one.
  const [form, setForm] = useState<{ rule?: RatioRuleView } | null>(null);
  const [removing, setRemoving] = useState<RatioRuleView | null>(null);

  const rules = (data?.rules ?? []).map((rule) => ({ ...rule, matches: rule.domains.join(', ') })).sort((a, b) => a.matches.localeCompare(b.matches));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      <div className="justify-self-end">
        <Button disabled={!data} onClick={() => setForm({})}>
          <Plus />
          {t('Add rule')}
        </Button>
      </div>
      {data && !rules.length ? (
        <Empty icon={SlidersHorizontal} title={t('No rules yet')} line={t("Add a rule to watch a tracker's ratio")} />
      ) : (
        <Table
          aria-label={t('Rules')}
          loading={!data}
          minWidth="48rem"
          columns={[{ label: t('Matches') }, { label: t('Hold below') }, { label: t('Release above') }, { label: t('When held') }, { label: t('Actions'), hideLabel: true, align: 'end' }]}
          rows={rules.map((rule) => {
            // A rule on the buffer does not use its own ratios.
            const { holdBelow, releaseAbove } = rule.byBuffer ? BUFFER : rule;
            return {
              key: rule.id,
              cells: [
                <div className="flex items-center gap-2.5">
                  <span>{rule.matches}</span>
                  {rule.byBuffer && <Text variant="small">{t('buffer')}</Text>}
                  {!rule.enabled && <Text variant="small">{t('paused')}</Text>}
                </div>,
                holdBelow.toFixed(2),
                releaseAbove.toFixed(2),
                rule.action === 'stop' ? t('Stop') : t('Throttle'),
                <ActionMenu
                  label={t('Actions for {name}', { name: rule.matches })}
                  items={[
                    { label: t('Edit rule'), onClick: () => setForm({ rule }) },
                    { label: t('Delete rule'), danger: true, onClick: () => setRemoving(rule) },
                  ]}
                />,
              ],
            };
          })}
        />
      )}
      {form && data && (
        <RuleModal
          rule={form.rule}
          rules={data.rules}
          trackers={data.trackers.map((tracker) => tracker.domain)}
          onClose={() => setForm(null)}
          onDone={() => {
            setForm(null);
            onSaved();
          }}
        />
      )}
      <DeleteRule rule={removing} run={run} onClose={() => setRemoving(null)} />
    </div>
  );
}

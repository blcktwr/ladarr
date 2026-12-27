import type { RatioRuleView, RatioView } from '@ladarr/shared/types';
import { BUFFER } from '@ladarr/shared/ratio';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { ActionMenu, Button, EmptyState, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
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

  const rules = [...(data?.rules ?? [])].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      <Table
        aria-label={t('Rules')}
        loading={!data}
        minWidth="48rem"
        action={
          <Button disabled={!data} onClick={() => setForm({})}>
            <Plus />
            {t('Add rule')}
          </Button>
        }
        columns={[{ label: t('Rule') }, { label: t('Matches') }, { label: t('Hold below') }, { label: t('Release above') }, { label: t('When held') }, { label: t('Actions'), hideLabel: true, align: 'end' }]}
        rows={rules.map((rule) => {
          // A rule on the buffer does not use its own ratios.
          const { holdBelow, releaseAbove } = rule.byBuffer ? BUFFER : rule;
          return {
            key: rule.id,
            cells: [
              <div className="flex items-center gap-2.5">
                <span>{rule.name}</span>
                {rule.byBuffer && <Text variant="small">{t('buffer')}</Text>}
                {!rule.enabled && <Text variant="small">{t('paused')}</Text>}
              </div>,
              rule.domains.join(', '),
              holdBelow.toFixed(2),
              releaseAbove.toFixed(2),
              rule.action === 'stop' ? t('Stop') : t('Throttle'),
              <ActionMenu
                label={t('Actions for {name}', { name: rule.name })}
                items={[
                  { label: t('Edit rule'), onClick: () => setForm({ rule }) },
                  { label: t('Delete rule'), danger: true, onClick: () => setRemoving(rule) },
                ]}
              />,
            ],
          };
        })}
      />
      {data && !rules.length && <EmptyState>{t('No rules yet')}</EmptyState>}
      {form && data && (
        <RuleModal
          rule={form.rule}
          rules={data.rules}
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

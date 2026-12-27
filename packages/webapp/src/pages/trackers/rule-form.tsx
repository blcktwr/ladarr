import type { RatioRuleView } from '@ladarr/shared/types';
import { BUFFER, overlaps, toDomain } from '@ladarr/shared/ratio';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Confirm, Dropdown, Field, Form, Modal, Switch, TagInput, Text } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { ModalActions } from '../../components/modal-actions.tsx';
import { api } from '../../lib/api.ts';
import { t } from '../../i18n/index.ts';
import { ratioText, torrentsText } from './format.ts';

type Preview = { torrents: number; uploaded: number; downloaded: number };

type RuleFormProps = {
  // The rule that changes, or none for a new one.
  rule?: RatioRuleView;
  // The domain that a new rule starts with.
  domain?: string;
  rules: RatioRuleView[];
  onDone: () => void;
};

export function RuleModal({ onClose, ...form }: RuleFormProps & { onClose: () => void }) {
  return (
    <Modal open onOpenChange={(next) => !next && onClose()} title={form.rule ? t('Edit rule') : t('Add rule')}>
      <RuleForm {...form} />
    </Modal>
  );
}

type DeleteRuleProps = {
  // The rule that the question is about, or none.
  rule: RatioRuleView | null;
  run: (path: string, method: string) => Promise<void>;
  onClose: () => void;
};

export function DeleteRule({ rule, run, onClose }: DeleteRuleProps) {
  return (
    <Confirm
      open={Boolean(rule)}
      onOpenChange={(next) => !next && onClose()}
      title={t('Delete {name}?', { name: rule?.name ?? '' })}
      confirm={t('Delete')}
      onConfirm={() => {
        void run(`/ratio/rules/${rule!.id}`, 'DELETE');
        onClose();
      }}
    />
  );
}

function RuleForm({ rule, domain, rules, onDone }: RuleFormProps) {
  const [name, setName] = useState(rule?.name ?? '');
  // A new rule starts at the ratios of the buffer.
  const [hold, setHold] = useState(String(rule?.holdBelow ?? BUFFER.holdBelow));
  const [release, setRelease] = useState(String(rule?.releaseAbove ?? BUFFER.releaseAbove));
  const [byBuffer, setByBuffer] = useState(rule?.byBuffer ?? false);
  const [domains, setDomains] = useState(rule?.domains ?? (domain ? [domain] : []));
  const [action, setAction] = useState(rule?.action ?? 'throttle');
  // The fields that the person left. Each one shows its error from then on.
  const [left, setLeft] = useState<string[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const shown = (field: string) => submitted || left.includes(field);
  const leave = (field: string) => () => setLeft((fields) => [...fields, field]);

  const valid = domains.length > 0 && domains.every((item) => toDomain(item));
  const others = rules.filter((other) => other.id !== rule?.id).flatMap((other) => other.domains);
  const nameError = name.trim() ? undefined : t('Enter a name.');
  const holdError = Number(hold) > 0 ? undefined : t('Enter a ratio more than 0.');
  const releaseError = Number(release) > Number(hold) ? undefined : t('Enter a ratio more than Hold below.');
  const domainsError = !domains.length
    ? t('Enter a domain.')
    : !valid
      ? t('Enter a domain or an announce address.')
      : domains.some((item) => others.some((other) => overlaps(item, other)))
        ? t('A different rule has this domain.')
        : undefined;

  const preview = useQuery<Preview>({
    queryKey: ['/ratio/rules/preview', domains],
    queryFn: () => api<Preview>('/ratio/rules/preview', { method: 'POST', body: { domains } }),
    enabled: valid,
  });

  async function save() {
    setSubmitted(true);
    if (nameError || domainsError || (!byBuffer && (holdError || releaseError))) return;
    // A rule on the buffer does not use its ratios, so wrong ones do not stop the save.
    const ratios = holdError || releaseError
      ? { holdBelow: rule?.holdBelow ?? BUFFER.holdBelow, releaseAbove: rule?.releaseAbove ?? BUFFER.releaseAbove }
      : { holdBelow: Number(hold), releaseAbove: Number(release) };
    setPending(true);
    setFailed(false);
    try {
      await api(rule ? `/ratio/rules/${rule.id}` : '/ratio/rules', {
        method: rule ? 'PATCH' : 'POST',
        body: { name: name.trim(), domains, ...ratios, byBuffer, action },
      });
      onDone();
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  return (
    <Form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {failed && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
      <Field label={t('Name')} width="full" aria-required="true" maxLength={100} value={name} onValueChange={setName} onBlur={leave('name')} error={shown('name') ? nameError : undefined} />
      <div className="grid grid-cols-[minmax(0,1fr)] sm:grid-cols-2 items-start gap-x-4 w-full">
        <Field label={t('Hold below')} width="full" type="number" step="any" deactivated={byBuffer} value={hold} onValueChange={setHold} onBlur={leave('hold')} error={!byBuffer && shown('hold') ? holdError : undefined} />
        <Field label={t('Release above')} width="full" type="number" step="any" deactivated={byBuffer} value={release} onValueChange={setRelease} onBlur={leave('release')} error={!byBuffer && shown('release') ? releaseError : undefined} />
      </div>
      <Switch label={t('Download based on buffer')} checked={byBuffer} onCheckedChange={setByBuffer} />
      <TagInput
        label={t('Domains')}
        width="full"
        value={domains}
        // A pasted announce address becomes its domain at once, so a passkey does not stay on the screen.
        onValueChange={(next) => setDomains([...new Set(next.map((item) => toDomain(item) ?? item))])}
        error={domains.length || submitted ? domainsError : undefined}
      />
      {valid && preview.data && (
        <Text variant="small">
          {torrentsText(preview.data.torrents)} · {t('Ratio')}: {ratioText(preview.data.uploaded, preview.data.downloaded)}
        </Text>
      )}
      <Dropdown
        label={t('Action')}
        value={action}
        options={[{ value: 'throttle', label: t('Throttle') }, { value: 'stop', label: t('Stop') }]}
        onValueChange={(value) => value && setAction(value as RatioRuleView['action'])}
      />
      <ModalActions>
        <Button type="submit" pending={pending}>
          {t('Save')}
        </Button>
      </ModalActions>
    </Form>
  );
}

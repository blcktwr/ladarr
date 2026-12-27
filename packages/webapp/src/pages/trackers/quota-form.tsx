import type { RatioPurchase, RatioTrackerView } from '@ladarr/shared/types';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button, Checkbox, Divider, Field, Form, NumberField, Section, Table, Text } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { ModalActions } from '../../components/modal-actions.tsx';
import { api } from '../../lib/api.ts';
import { getLanguage, t } from '../../i18n/index.ts';
import { GIB, ratioText, sizeText } from './format.ts';

const HOUR_MS = 3_600_000;
const MAX_HOURS = 720;

// crypto.randomUUID is only in a secure context, and ladarr can be on plain http.
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const bytesOf = (gib: string) => Math.round(Number(gib) * GIB) || 0;
const sum = (purchases: RatioPurchase[]) => purchases.reduce((total, purchase) => total + purchase.bytes, 0);

type QuotaFormProps = {
  domain: string;
  // The saved numbers of the row, which give its ratio.
  uploaded: number;
  downloaded: number;
  purchases: RatioPurchase[];
  freeleech: RatioTrackerView['freeleech'];
  onDone: () => void;
};

// Nothing changes before Save.
export function QuotaForm({ domain, uploaded, downloaded, purchases, freeleech, onDone }: QuotaFormProps) {
  const [added, setAdded] = useState<{ id: string; gib: string }[]>([]);
  const [deleted, setDeleted] = useState<string[]>([]);
  // The freeleech as the person changed it, or null when there is no change.
  const [free, setFree] = useState<{ on: boolean; hours: number | null } | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const active = Boolean(freeleech && freeleech.until > Date.now());
  const on = free?.on ?? active;
  const hours = free?.hours ?? (active ? Math.ceil((freeleech!.until - Date.now()) / HOUR_MS) : null);
  const hoursValid = hours !== null && Number.isInteger(hours) && hours >= 1 && hours <= MAX_HOURS;

  const kept = purchases.filter((purchase) => !deleted.includes(purchase.id));
  const bought = added.reduce((total, item) => total + bytesOf(item.gib), 0);
  const negative = sum(kept) + bought < 0;

  async function save() {
    setSubmitted(true);
    if (negative || added.some((item) => !bytesOf(item.gib)) || (free?.on && !hoursValid)) return;
    setPending(true);
    setFailed(false);
    try {
      await api(`/ratio/trackers/${domain}`, {
        method: 'PATCH',
        body: {
          addPurchases: added.map(({ id, gib }) => ({ id, bytes: bytesOf(gib) })),
          deletePurchases: deleted,
          ...(free && { freeleechHours: free.on ? free.hours : null }),
        },
      });
      onDone();
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  const remove = (onClick: () => void) => (
    <Button type="button" variant="ghost" iconOnly aria-label={t('Delete purchase')} onClick={onClick}>
      <Trash2 />
    </Button>
  );

  return (
    <Form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {failed && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
      <Section
        title={t('Purchases')}
        action={
          <Button type="button" onClick={() => setAdded([...added, { id: newId(), gib: '' }])}>
            <Plus />
            {t('Add')}
          </Button>
        }
      >
        {kept.length + added.length > 0 && (
          <Table
            aria-label={t('Purchases')}
            columns={[{ label: t('Upload') }, { label: t('Date') }, { label: t('Actions'), hideLabel: true, align: 'end' }]}
            rows={[
              ...kept.map((purchase) => ({
                key: purchase.id,
                cells: [
                  sizeText(purchase.bytes),
                  purchase.at ? new Date(purchase.at).toLocaleDateString(getLanguage()) : '',
                  remove(() => setDeleted([...deleted, purchase.id])),
                ],
              })),
              ...added.map((item) => ({
                key: item.id,
                cells: [
                  <div className="flex items-baseline gap-2 w-32">
                    <Field
                      size="sm"
                      width="full"
                      hideLabel
                      label={t('Upload (GiB)')}
                      type="number"
                      step="any"
                      value={item.gib}
                      onValueChange={(gib) => setAdded((items) => items.map((other) => (other.id === item.id ? { ...other, gib } : other)))}
                      error={submitted && !bytesOf(item.gib) ? t('Enter a number other than 0.') : undefined}
                    />
                    GiB
                  </div>,
                  '',
                  remove(() => setAdded(added.filter((other) => other.id !== item.id))),
                ],
              })),
            ]}
          />
        )}
        {negative && <Text variant="small">{t('The total of the purchases cannot be less than zero.')}</Text>}
      </Section>
      <Divider />
      {/* The initial state of the checkbox is no change. */}
      <Checkbox label={t('Freeleech')} checked={on} onCheckedChange={(next) => setFree(next === active ? null : { on: next, hours: null })} />
      {on && (
        <NumberField
          label={t('Hours')}
          decrementLabel={t('Decrease')}
          incrementLabel={t('Increase')}
          min={1}
          value={hours}
          onValueChange={(value) => setFree({ on: true, hours: value })}
          error={submitted && free?.on && !hoursValid ? t('Enter a number of hours from 1 to 720.') : undefined}
        />
      )}
      <ModalActions>
        {/* The ratio after Save: the saved ratio plus the difference of the changes. */}
        <div className="mr-auto">
          <Text>
            {t('Ratio')}: {ratioText(uploaded + sum(kept) - sum(purchases) + bought, downloaded)}
          </Text>
        </div>
        <Button type="submit" pending={pending} disabled={negative}>
          {t('Save')}
        </Button>
      </ModalActions>
    </Form>
  );
}

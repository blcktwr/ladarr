import type { RatioView } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Dropdown, Section } from 'nebula';
import { t } from '../../i18n/index.ts';

type HistoryProps = { data: RatioView; run: (path: string, method: string, body?: unknown) => Promise<void> };

// The totals of a deleted client stay and count. The person can move them to the client that has its torrents now.
export function History({ data, run }: HistoryProps) {
  const clients = useQuery<{ clients: { id: string; name: string }[] }>({ queryKey: ['/clients'] });
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const to = selected ?? data.clients[0]?.id ?? '';

  async function move() {
    setPending(true);
    for (const { clientId } of data.history) await run('/ratio/history/move', 'POST', { from: clientId, to });
    setPending(false);
  }

  return (
    <Section title={t('History of a deleted client')}>
      <div className="flex flex-wrap items-end justify-between gap-3 w-full">
        <Dropdown
          label={t('New client')}
          reserve={false}
          value={to}
          options={data.clients.map(({ id }) => ({ value: id, label: clients.data?.clients.find((client) => client.id === id)?.name ?? id }))}
          onValueChange={setSelected}
        />
        <div className="ml-auto">
          <Button disabled={!to} pending={pending} onClick={() => void move()}>
            {t('Move')}
          </Button>
        </div>
      </div>
    </Section>
  );
}

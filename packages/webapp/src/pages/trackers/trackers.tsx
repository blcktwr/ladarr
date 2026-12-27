import type { RatioView } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Pane, Switch, Tabs } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { pageWidth } from '../../components/page.ts';
import { api } from '../../lib/api.ts';
import { useLive } from '../../lib/live.ts';
import { t } from '../../i18n/index.ts';
import { History } from './history.tsx';
import { Rules } from './rules.tsx';
import { TrackerList } from './tracker-list.tsx';

export function Trackers() {
  const { data, error, refetch } = useQuery<RatioView>({ queryKey: ['/ratio'] });
  useLive('ratio.changed', () => void refetch());
  const [failed, setFailed] = useState(false);

  async function run(path: string, method: string, body?: unknown) {
    setFailed(false);
    try {
      await api(path, { method, body });
    } catch {
      setFailed(true);
    }
    await refetch();
  }

  if (error && !data) {
    return (
      <Pane className={pageWidth}>
        <LoadFailed onRetry={() => void refetch()} />
      </Pane>
    );
  }

  // Test mode applies to the two tabs, and the tabs are the top of the pane.
  const panel = (content: ReactNode) => (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      <div className="justify-self-end">
        <Switch label={t('Test mode')} disabled={!data} checked={data?.testMode ?? true} onCheckedChange={(testMode) => void run('/ratio', 'PATCH', { testMode })} />
      </div>
      {content}
    </div>
  );

  return (
    <div className={`${pageWidth} grid grid-cols-[minmax(0,1fr)] gap-6`}>
      {failed && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
      <Pane>
        <Tabs
          aria-label={t('Trackers')}
          flush
          items={[
            { value: 'trackers', label: t('Trackers'), content: panel(<TrackerList data={data} run={run} onSaved={() => void refetch()} />) },
            { value: 'rules', label: t('Rules'), content: panel(<Rules data={data} run={run} onSaved={() => void refetch()} />) },
          ]}
        />
      </Pane>
      {data && data.history.length > 0 && (
        <Pane>
          <History data={data} run={run} />
        </Pane>
      )}
    </div>
  );
}

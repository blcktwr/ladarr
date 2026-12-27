import type { RatioView } from '@ladarr/shared/types';
import { Ban, FlaskConical, RotateCcw, Unplug } from 'lucide-react';
import { Badge, Progress, Table, Text } from 'nebula';
import { getLanguage, t } from '../../i18n/index.ts';

// The torrents that a rule holds, or that test mode would hold.
export function Downloads({ data }: { data?: RatioView }) {
  // The clients that answered at least one time.
  const answered = new Set(data?.clients.filter((client) => client.readAt !== null).map((client) => client.id));
  return (
    <Table
      aria-label={t('Downloads')}
      loading={!data}
      minWidth="44rem"
      columns={[{ label: t('Name') }, { label: t('Tracker') }, { label: t('Progress') }, { label: t('Time') }, { label: t('State') }]}
      rows={data?.held.map(({ clientId, hash, ruleId, name, progress, at, recovered }) => ({
        key: `${clientId}:${hash}`,
        cells: [
          <span className="break-all">{name}</span>,
          data.rules.find((rule) => rule.id === ruleId)?.name ?? '',
          progress === null ? (
            ''
          ) : (
            <div className="grid gap-1 min-w-24">
              <Progress value={progress * 100} label={`${name} ${t('Progress')}`} />
              <Text variant="small">{Math.floor(progress * 100)}%</Text>
            </div>
          ),
          new Date(at).toLocaleString(getLanguage()),
          data.testMode ? (
            <Badge>
              <FlaskConical />
              {t('In test')}
            </Badge>
          ) : !answered.has(clientId) ? (
            <Badge tone="warning">
              <Unplug />
              {t('Client not available')}
            </Badge>
          ) : recovered ? (
            <Badge tone="warning">
              <RotateCcw />
              {t('Recovered')}
            </Badge>
          ) : (
            <Badge tone="danger">
              <Ban />
              {t('Held')}
            </Badge>
          ),
        ],
      }))}
    />
  );
}

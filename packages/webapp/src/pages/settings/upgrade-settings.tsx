import type { AutoUpgrade, SettingsResponse } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { Section, Switch, Text } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';

// The gains for which the RSS sync replaces a file of the library.
export function UpgradeSettings() {
  // Not WithSettings: it makes the content again after a save, and the switch loses the focus.
  const { data, error, refetch: reload } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const [message, setMessage] = useState('');
  const id = useId();
  // The warning of a title page links to this section, so the page brings it into view when it has its content.
  const { hash } = useLocation();
  const section = useRef<HTMLDivElement>(null);
  const loaded = data !== undefined;
  useEffect(() => {
    if (hash === '#upgrades' && loaded) section.current?.scrollIntoView({ block: 'center' });
  }, [hash, loaded]);

  if (error && !data) return <Section title={t('Upgrades')}><LoadFailed onRetry={reload} /></Section>;

  const options: { key: keyof AutoUpgrade; label: string; description: string }[] = [
    { key: 'quality', label: t('Better resolution or source'), description: t('For example, 1080p to 2160p.') },
    { key: 'audio', label: t('New audio language'), description: t('The new release adds an audio language.') },
    { key: 'repack', label: t('REPACK or PROPER'), description: t('A corrected version of the release.') },
    { key: 'hdr', label: t('HDR or Dolby Vision'), description: t('The new release adds HDR.') },
    { key: 'channels', label: t('More audio channels'), description: t('For example, stereo to 5.1.') },
    { key: 'pack', label: t('Season pack'), description: t('A season pack replaces single episodes.') },
  ];

  async function toggle(key: keyof AutoUpgrade, on: boolean) {
    setMessage('');
    try {
      await api('/settings', { method: 'PATCH', body: { autoUpgrade: { [key]: on } } });
      await reload();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  return (
    <div ref={section} className="w-full">
      <Section title={t('Upgrades')}>
        {message && <Alert tone="danger">{message}</Alert>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 w-full">
          {options.map(({ key, label, description }) => (
            <div key={key} className="flex items-center gap-3">
              <Switch aria-label={label} aria-describedby={`${id}-${key}`} checked={data?.settings.autoUpgrade[key] ?? false} disabled={!data} onCheckedChange={(on) => void toggle(key, on)} />
              <div className="grid min-w-0">
                <Text>{label}</Text>
                <div id={`${id}-${key}`}><Text variant="small">{description}</Text></div>
              </div>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

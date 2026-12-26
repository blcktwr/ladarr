import type { BackupsResponse, CacheKind, CacheSizes, SettingsResponse, UpdateCheck, VersionInfo } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api, apiUrl } from '../../lib/api.ts';
import { Actions, Badge, Button, Checkbox, Confirm, Details, Divider, EmptyState, List, Modal, Row, Section, Spinner, Text } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { formatBytes, describeError } from '../../lib/format.ts';
import { getLanguage, t } from '../../i18n/index.ts';
import { Migration } from './migration.tsx';
import { RestoreFile } from './restore.tsx';

export function SystemVersion({ children }: { children: ReactNode }) {
  const { data, error, isFetching: loading, refetch: reload } = useQuery<VersionInfo>({ queryKey: ['/system/version'] });
  const [result, setResult] = useState<UpdateCheck | null>(null);
  const [failed, setFailed] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState('');
  const [seconds, setSeconds] = useState(6);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const { data: saved, refetch: reloadSettings } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });

  // The page waits for the server, and a reload brings the page of the new version.
  useEffect(() => {
    if (!installed) return;
    let left = 6;
    setSeconds(left);
    const id = setInterval(() => {
      left -= 1;
      setSeconds(left);
      if (left <= 0) {
        clearInterval(id);
        location.reload();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [installed]);

  async function check() {
    setFailed(false);
    setResult(null);
    setPending(true);
    try {
      const found = await api<UpdateCheck>('/system/update');
      setResult(found);
      setUpdateOpen(found.available);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  async function setAutoUpdate(autoUpdate: boolean) {
    setFailed(false);
    try {
      await api('/settings', { method: 'PATCH', body: { autoUpdate } });
      await reloadSettings();
    } catch {
      setFailed(true);
    }
  }

  async function install() {
    setFailed(false);
    setInstalled('');
    setInstalling(true);
    try {
      const applied = await api<{ version: string }>('/system/update', { method: 'POST', body: {} });
      setInstalled(applied.version);
    } catch {
      setFailed(true);
    } finally {
      setInstalling(false);
    }
  }

  async function reset() {
    setResetting(true);
    setResetError('');
    try {
      await api('/system/reset', { method: 'POST', body: { confirm: true } });
      location.reload();
    } catch (error) {
      setResetError(describeError(error));
      setResetting(false);
      setResetOpen(false);
    }
  }

  return (
    <Section
      title={t('System')}
      action={
        <>
          {result && !result.available && <Text variant="body" className="text-success">{t('You have the latest version.')}</Text>}
          <Button pending={pending} disabled={!data} onClick={() => void check()}>
            {t('Check updates')}
          </Button>
        </>
      }
    >
      {error && !data ? (
        <LoadFailed onRetry={reload} />
      ) : loading && !data ? (
        <Spinner label={t('Loading')} />
      ) : (
        <Details items={[{ label: t('Installed version'), value: data?.version ?? '' }]} />
      )}
      <Checkbox label={t('Install updates automatically')} checked={saved?.settings.autoUpdate ?? false} disabled={!saved} onCheckedChange={(on) => void setAutoUpdate(on)} />
      {failed && !updateOpen && <Alert tone="danger">{t('The request did not complete.')}</Alert>}
      <Divider />
      {children}
      {/* Hidden for now.
      <Button variant="ghost-danger" disabled={installing || !!installed} onClick={() => setResetOpen(true)}>
        {t('Reset')}
      </Button>
      */}
      {resetError && <Alert tone="danger">{resetError}</Alert>}
      <Modal
        open={updateOpen}
        // An install that runs or ended keeps the modal, so its result stays on view.
        onOpenChange={(open) => {
          if (installing || installed) return;
          setUpdateOpen(open);
          setFailed(false);
        }}
        title={t('New version {version}', { version: result?.latest ?? '' })}
        width="lg"
        actions={!installing && !installed && <Button onClick={() => void install()}>{t('Install update')}</Button>}
      >
        {installing ? (
          <div className="grid w-full justify-items-center">
            <Spinner label={t('Installing update')} />
          </div>
        ) : installed ? (
          <Text variant="body" className="w-full text-center text-success">{t('Version {version} installed, the server will restart in {seconds}s...', { version: installed, seconds })}</Text>
        ) : (
          <>
            {result?.needsCommand && <Text variant="body">{t('After you install this version, run "update" in the terminal of the container.')}</Text>}
            {result?.notes && <pre className="w-full whitespace-pre-wrap wrap-break-word">{result.notes}</pre>}
          </>
        )}
        {failed && (
          <div role="alert">
            <Text>{t('The request did not complete.')}</Text>
          </div>
        )}
      </Modal>
      <Confirm
        open={resetOpen}
        onOpenChange={(open) => !resetting && setResetOpen(open)}
        title={t('Reset Ladarr?')}
        confirm={t('Reset')}
        onConfirm={() => void reset()}
        pending={resetting}
      >
        <p>{t('Ladarr deletes the catalog, its files, linked downloads that Ladarr owns, local backups, logs, settings, and your account. You cannot undo this action.')}</p>
      </Confirm>
    </Section>
  );
}

// An empty size is a size that still loads. A cache with no known setting waits for the settings.
function CacheRow({ kind, label, enabled, size, reloadSettings, reloadSizes }: {
  kind: CacheKind;
  label: string;
  enabled?: boolean;
  size: string;
  reloadSettings: () => Promise<unknown>;
  reloadSizes: () => Promise<unknown>;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    }
  }

  async function toggle(on: boolean) {
    await run(async () => {
      await api('/settings', { method: 'PATCH', body: { cache: { [kind]: on } } });
      await reloadSettings();
    });
  }

  async function clear() {
    setPending(true);
    await run(async () => {
      await api(`/cache/${kind}`, { method: 'DELETE' });
      await reloadSizes();
    });
    setPending(false);
  }

  return (
    <Row
      actions={
        <>
          {size && <Text variant="small">{size}</Text>}
          <Button pending={pending} onClick={() => void clear()}>{t('Clear')}</Button>
        </>
      }
    >
      <Checkbox label={label} checked={enabled ?? false} disabled={enabled === undefined} onCheckedChange={(on) => void toggle(on)} />
      {failed && <Alert tone="danger">{t('The request did not complete.')}</Alert>}
    </Row>
  );
}

export function CacheSettings() {
  // Not WithSettings: it makes the rows again after a save, and the checkbox loses the focus.
  const { data: saved, refetch: reloadSettings } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const { data: sizes, error, isPending, refetch: reloadSizes } = useQuery<CacheSizes>({ queryKey: ['/cache'] });
  const rows = [{ kind: 'images', label: t('Images') }, { kind: 'data', label: t('Movies / TVs') }] as const;

  return (
    <Section title={t('Cache')}>
      <List>
        {rows.map(({ kind, label }) => (
          <CacheRow
            key={kind}
            kind={kind}
            label={label}
            enabled={saved?.settings.cache[kind]}
            size={isPending ? '' : formatBytes(error ? null : (sizes?.[kind] ?? null))}
            reloadSettings={reloadSettings}
            reloadSizes={reloadSizes}
          />
        ))}
      </List>
    </Section>
  );
}

export function Backups() {
  const { data, error, isFetching: loading, refetch: reload } = useQuery<BackupsResponse>({ queryKey: ['/backups'] });
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setMessage('');
    try {
      await action();
      reload();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  return (
    <div className="grid w-full justify-items-start gap-5">
      <div className="justify-self-end">
        <Actions>
          <Modal
            trigger={<Button variant="ghost">{t('Import from Sonarr / Radarr')}</Button>}
            open={importOpen}
            onOpenChange={setImportOpen}
            title={t('Import from Sonarr or Radarr')}
          >
            <Migration embedded onClose={() => setImportOpen(false)} />
          </Modal>
          <RestoreFile />
          <Button
            pending={pending}
            onClick={async () => {
              setPending(true);
              await run(() => api('/backups', { method: 'POST', body: {} }));
              setPending(false);
            }}
          >
            {t('Back up now')}
          </Button>
        </Actions>
      </div>
      {error && !data ? <LoadFailed onRetry={reload} /> : loading && !data ? <Spinner label={t('Loading')} /> : null}
      {message && <Alert tone="danger">{message}</Alert>}
      {data?.backups.length === 0 && <EmptyState>{t('No backups.')}</EmptyState>}
      <List>
        {data?.backups.map((backup) => (
          <Row
            key={backup.name}
            actions={
              <>
                <Button variant="ghost" iconOnly aria-label={t('Download')} onClick={() => location.assign(new URL(apiUrl(`/backups/${backup.name}/download`), document.baseURI))}>
                  <Download aria-hidden="true" />
                </Button>
                <Button variant="ghost-danger" onClick={() => void run(() => api(`/backups/${backup.name}`, { method: 'DELETE' }))}>
                  {t('Delete')}
                </Button>
              </>
            }
          >
            <span>{new Date(backup.createdAt).toLocaleString(getLanguage())}</span>
            <Badge>{formatBytes(backup.bytes)}</Badge>
          </Row>
        ))}
      </List>
    </div>
  );
}

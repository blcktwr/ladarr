import type { LanguageName, SettingsResponse } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button, List, Modal, Row, SearchableDropdown, Section, Spinner } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';

// The original languages whose movies do not show in search, in discovery, or in the Seerr bridge.
export function BannedSettings() {
  // Not WithSettings: it makes the content again after a save, and the button loses the focus.
  const { data, error, refetch: reload } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const languages = useQuery<LanguageName[]>({ queryKey: ['/settings/languages'] });
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');

  if (error && !data) return <Section title={t('Banned languages')}><LoadFailed onRetry={reload} /></Section>;
  if (!data) return <Section title={t('Banned languages')}><Spinner label={t('Loading')} /></Section>;

  const banned = data.settings.bannedLanguages;
  const nameOf = (code: string) => languages.data?.find((item) => item.code === code)?.name ?? code;

  // Each save sends the whole list, so the controls wait until the page has the saved one.
  async function save(bannedLanguages: string[]) {
    setMessage('');
    setPending(true);
    try {
      await api('/settings', { method: 'PATCH', body: { bannedLanguages } });
      await reload();
      setOpen(false);
    } catch (err) {
      setMessage(describeError(err));
    } finally {
      setPending(false);
    }
  }

  const add = (
    <Modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setLanguage('');
        setMessage('');
      }}
      title={t('Select language')}
      trigger={
        <Button disabled={pending}>
          <Plus />
          {t('Add')}
        </Button>
      }
      actions={
        <Button disabled={!language} pending={pending} onClick={() => void save([...banned, language])}>
          {t('Apply')}
        </Button>
      }
    >
      {message && <Alert tone="danger">{message}</Alert>}
      {languages.error && !languages.data ? (
        <LoadFailed onRetry={() => void languages.refetch()} />
      ) : (
        <SearchableDropdown
          width="full"
          label={t('Language')}
          emptyText={t('No options.')}
          value={language}
          options={(languages.data ?? []).filter(({ code }) => !banned.includes(code)).map(({ code, name }) => ({ value: code, label: name }))}
          onValueChange={setLanguage}
        />
      )}
    </Modal>
  );

  return (
    <Section title={t('Banned languages')} description={t('Content in these languages does not show.')} action={add}>
      {message && !open && <Alert tone="danger">{message}</Alert>}
      {banned.length > 0 && (
        <List>
          {banned.map((code) => (
            <Row
              key={code}
              actions={
                <Button variant="ghost" iconOnly aria-label={`${t('Remove')}: ${nameOf(code)}`} disabled={pending} onClick={() => void save(banned.filter((item) => item !== code))}>
                  <Trash2 />
                </Button>
              }
            >
              {nameOf(code)}
            </Row>
          ))}
        </List>
      )}
    </Section>
  );
}

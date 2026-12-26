import type { LanguageName, LanguageProfile, ProviderKind, ProviderView, SettingsResponse, SubtitleSettings, SubtitlesResponse } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ActionMenu, Badge, Branches, Button, Checkbox, Confirm, Dropdown, EmptyState, Field, Form, Modal, SearchableDropdown, Section, Spinner, Table, TagInput } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { ModalActions } from '../../components/modal-actions.tsx';
import { getLanguage, t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';
import { languageFlag, languageName } from '../../lib/languages.ts';

const useSubtitles = () => useQuery<SubtitlesResponse>({ queryKey: ['/subtitles'] });

// The form of a language profile, in a modal.
function ProfileForm({ profile, defaults, onDone }: { profile?: LanguageProfile; defaults?: SubtitleSettings['defaultProfiles']; onDone: () => void }) {
  const languages = useQuery<LanguageName[]>({ queryKey: ['/settings/languages'] });
  const [name, setName] = useState(profile?.name ?? '');
  const [codes, setCodes] = useState(profile?.languages ?? []);
  // A new profile gets its id from the first save. A second save, after an error, must not add another profile.
  const [id, setId] = useState(profile?.id);
  const [was] = useState({ movie: Boolean(profile && defaults?.movie === profile.id), tv: Boolean(profile && defaults?.tv === profile.id) });
  const [movie, setMovie] = useState(was.movie);
  const [tv, setTv] = useState(was.tv);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  // TMDB lists some codes that are not a language of ISO 639-1. A subtitle cannot have them.
  const known = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });
  // The selected codes are options too, so their tags have a name before the list loads.
  const options = [...new Set([...codes, ...(languages.data ?? []).map(({ code }) => code)])]
    .filter((code) => /^[a-z]{2}$/.test(code) && known.of(code))
    .map((code) => ({ value: code, label: languageName(code) }))
    .sort((a, b) => a.label.localeCompare(b.label, getLanguage()));

  async function save() {
    if (!name.trim()) return setMessage(t('Enter a name.'));
    if (!codes.length) return setMessage(t('Add at least one language.'));
    setPending(true);
    setMessage('');
    try {
      const saved = await api<{ profile: LanguageProfile }>(id ? `/subtitles/profiles/${id}` : '/subtitles/profiles', { method: id ? 'PUT' : 'POST', body: { name, languages: codes } });
      setId(saved.profile.id);
      // Only a box that changed goes to the settings, so the default of another profile stays.
      const changed = {
        ...(movie !== was.movie && { movie: movie ? saved.profile.id : null }),
        ...(tv !== was.tv && { tv: tv ? saved.profile.id : null }),
      };
      if (Object.keys(changed).length) await api('/settings', { method: 'PATCH', body: { subtitles: { defaultProfiles: changed } } });
      onDone();
    } catch (err) {
      setMessage(describeError(err));
    } finally {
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
      {message && <Alert tone="danger">{message}</Alert>}
      <Field width="full" label={t('Name')} aria-required="true" value={name} onValueChange={setName} />
      {languages.error && !languages.data ? (
        <LoadFailed onRetry={() => void languages.refetch()} />
      ) : (
        <TagInput width="full" label={t('Languages')} emptyText={t('No options.')} allowCustom={false} value={codes} onValueChange={setCodes} options={options} />
      )}
      <Checkbox label={t('Default for movies')} checked={movie} onCheckedChange={setMovie} />
      <Checkbox label={t('Default for series')} checked={tv} onCheckedChange={setTv} />
      <ModalActions>
        <Button type="submit" pending={pending}>
          {profile ? t('Save') : t('Add')}
        </Button>
      </ModalActions>
    </Form>
  );
}

export function LanguageProfiles() {
  const { data, error, refetch: reload } = useSubtitles();
  const settings = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<LanguageProfile | null>(null);
  const [removing, setRemoving] = useState<LanguageProfile | null>(null);
  const [message, setMessage] = useState('');
  const defaults = settings.data?.settings.subtitles.defaultProfiles;

  const done = () => {
    setOpen(false);
    setEditing(null);
    void reload();
    void settings.refetch();
  };

  async function run(action: () => Promise<unknown>) {
    setMessage('');
    try {
      await action();
      await Promise.all([reload(), settings.refetch()]);
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  if (error && !data)
    return (
      <Section title={t('Language profiles')}>
        <LoadFailed onRetry={reload} />
      </Section>
    );

  const add = (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title={t('Add a language profile')}
      trigger={
        <Button disabled={!data}>
          <Plus />
          {t('Add profile')}
        </Button>
      }
    >
      <ProfileForm defaults={defaults} onDone={done} />
    </Modal>
  );

  // One badge for both defaults of a profile.
  function defaultBadge(id: string) {
    const movie = defaults?.movie === id;
    const tv = defaults?.tv === id;
    return (movie || tv) && <Badge>{t(movie && tv ? 'Default' : movie ? 'Movies' : 'Series')}</Badge>;
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      {message && <Alert tone="danger">{message}</Alert>}
      {data?.profiles.length === 0 ? (
        <Section title={t('Language profiles')} action={add}>
          <EmptyState>{t('No language profile is set.')}</EmptyState>
        </Section>
      ) : (
        <Table
          title={t('Language profiles')}
          action={add}
          loading={!data}
          columns={[{ label: t('Name'), width: '30%' }, { label: t('Languages') }, { label: t('Actions'), align: 'end', width: '7rem' }]}
          rows={data?.profiles.map((profile) => ({
            key: profile.id,
            cells: [
              <div className="flex flex-wrap items-center gap-3">
                <strong>{profile.name}</strong>
                {defaultBadge(profile.id)}
              </div>,
              profile.languages.map((code) => [languageFlag(code), languageName(code)].filter(Boolean).join('\u00a0')).join(', '),
              <ActionMenu
                label={t('Actions for {name}', { name: profile.name })}
                items={[
                  { label: t('Edit'), onClick: () => setEditing(profile) },
                  { label: t('Delete'), danger: true, onClick: () => setRemoving(profile) },
                ]}
              />,
            ],
          }))}
        />
      )}
      {editing && (
        <Modal open onOpenChange={(next) => !next && setEditing(null)} title={t('Edit profile')}>
          <ProfileForm key={editing.id} profile={editing} defaults={defaults} onDone={done} />
        </Modal>
      )}
      <Confirm
        open={Boolean(removing)}
        onOpenChange={(next) => !next && setRemoving(null)}
        title={t('Delete {name}?', { name: removing?.name ?? '' })}
        confirm={t('Delete')}
        onConfirm={() => {
          const { id } = removing!;
          setRemoving(null);
          void run(() => api(`/subtitles/profiles/${id}`, { method: 'DELETE' }));
        }}
      />
    </div>
  );
}

// A number of a sync tool. It saves when the person leaves the field or presses Enter.
function NumberSetting({ label, description, suffix, value, valid, error, onSave }: { label: string; description: string; suffix?: string; value: number; valid: (next: number) => boolean; error: string; onSave: (next: number) => void }) {
  const [text, setText] = useState(String(value));
  const [wrong, setWrong] = useState(false);

  function commit() {
    const next = Number(text);
    const bad = !text.trim() || !Number.isFinite(next) || !valid(next);
    setWrong(bad);
    if (!bad && next !== value) onSave(next);
  }

  return <Field width="full" type="number" step="any" label={label} description={description} suffix={suffix} error={wrong ? error : undefined} value={text} onValueChange={setText} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />;
}

export function SubtitleSync() {
  const { data, error, refetch: reload } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);

  // `lock` turns the checkboxes off while the save runs. A number saves on blur, so it must not turn off the checkbox that gets the click.
  async function save(changes: Record<string, unknown>, lock = true) {
    setMessage('');
    if (lock) setPending(true);
    try {
      await api('/settings', { method: 'PATCH', body: { subtitles: changes } });
      await reload();
    } catch (err) {
      setMessage(describeError(err));
    } finally {
      if (lock) setPending(false);
    }
  }

  if (error && !data) return <Section title={t('Synchronization')}><LoadFailed onRetry={reload} /></Section>;
  if (!data) return <Section title={t('Synchronization')}><Spinner label={t('Loading')} /></Section>;

  const { sync, utf8, alass, ffsubsync, lapse } = data.settings.subtitles;
  return (
    <Section title={t('Synchronization')} description={t('The sync tool moves the lines of each downloaded subtitle to match the speech in the video.')}>
      {message && <Alert tone="danger">{message}</Alert>}
      <div className="w-full max-w-4xl">
        <Branches
          source={
            <Dropdown
              width="full"
              label={t('Sync tool')}
              value={sync}
              options={[
                { value: 'alass', label: 'alass' },
                { value: 'ffsubsync', label: 'ffsubsync' },
                { value: 'lapse', label: 'lapse' },
                { value: 'none', label: t('None') },
              ]}
              onValueChange={(value) => value && void save({ sync: value as SubtitleSettings['sync'] })}
            />
          }
          below={
            <Checkbox
              label={t('Encode subtitles to UTF-8')}
              description={t('Save each subtitle as UTF-8, not in its original encoding.')}
              checked={utf8}
              disabled={pending}
              onCheckedChange={(next) => void save({ utf8: next })}
            />
          }
        >
          {sync === 'alass' && [
            <NumberSetting key="alass" label={t('Split penalty')} description={t('A higher value gives fewer splits in the timing. At 1000, all lines move by the same time.')} value={alass.splitPenalty} valid={(next) => next >= 0 && next <= 1000} error={t('Enter a number from 0 to 1000.')} onSave={(splitPenalty) => void save({ alass: { splitPenalty } }, false)} />,
            <Checkbox key="noSplit" label={t('Shift only, no splits')} description={t('Move all lines by the same time. This is faster than a sync with splits.')} checked={alass.noSplit} disabled={pending} onCheckedChange={(noSplit) => void save({ alass: { noSplit } })} />,
            <Checkbox key="fixFramerate" label={t('Fix the frame rate')} description={t('Correct the timing when the subtitle and the video have different frame rates.')} checked={alass.fixFramerate} disabled={pending} onCheckedChange={(fixFramerate) => void save({ alass: { fixFramerate } })} />,
          ]}
          {sync === 'ffsubsync' && [
            <NumberSetting key="ffsubsync" label={t('Maximum offset')} description={t('The longest time that the tool can move a line.')} suffix={t('sec')} value={ffsubsync.maxOffsetSeconds} valid={(next) => next > 0} error={t('Enter a number greater than 0.')} onSave={(maxOffsetSeconds) => void save({ ffsubsync: { maxOffsetSeconds } }, false)} />,
            <Checkbox key="fixFramerate" label={t('Fix the frame rate')} description={t('Correct the timing when the subtitle and the video have different frame rates.')} checked={ffsubsync.fixFramerate} disabled={pending} onCheckedChange={(fixFramerate) => void save({ ffsubsync: { fixFramerate } })} />,
            <Checkbox key="gss" label={t('Golden-section search')} description={t('Use a golden-section search to find the frame rate ratio between the video and the subtitle.')} checked={ffsubsync.gss} disabled={pending} onCheckedChange={(gss) => void save({ ffsubsync: { gss } })} />,
          ]}
          {sync === 'lapse' && [
            <NumberSetting key="confidence" label={t('Minimum confidence')} description={t('A result with a lower confidence does not change the timing. The confidence is in sigma.')} value={lapse.confidence} valid={(next) => next > 0} error={t('Enter a number greater than 0.')} onSave={(confidence) => void save({ lapse: { confidence } }, false)} />,
            <NumberSetting key="shift" label={t('Minimum shift')} description={t('If no line moves by this time or more, the subtitle does not change.')} suffix="ms" value={lapse.minShiftMs} valid={(next) => next >= 0} error={t('Enter a number of 0 or more.')} onSave={(minShiftMs) => void save({ lapse: { minShiftMs } }, false)} />,
            <Checkbox key="snap" label={t('Snap to scene cuts')} description={t('Move the start and end of a line to a scene cut that is 120 ms away or less.')} checked={lapse.snap} disabled={pending} onCheckedChange={(snap) => void save({ lapse: { snap } })} />,
          ]}
        </Branches>
      </div>
    </Section>
  );
}

const FIELD_LABELS: Record<string, string> = {
  api_key: 'API key',
  apikey: 'API key',
  username: 'Username',
  password: 'Password',
  cookies: 'Cookies',
  user_agent: 'User-Agent',
  vip: 'VIP',
  use_hash: 'Hash search',
  include_ai_translated: 'AI translations',
  include_machine_translated: 'Machine translations',
  verify_ssl: 'Verify SSL',
};

const FIELD_DESCRIPTIONS: Record<string, string> = {
  vip: 'Use the limit of a VIP account: 80 downloads each day, not 40.',
  use_hash: 'Send the hash of the video file to find a subtitle that matches the file.',
  include_ai_translated: 'Include the subtitles that an AI translated.',
  include_machine_translated: 'Include the subtitles that a machine translated.',
  verify_ssl: 'Accept only a valid certificate from the site.',
};

// The form of a provider, in a modal. The server keeps the secret of a provider that exists. A secret that the person
// leaves empty stays as it is.
function ProviderForm({ kinds, provider, added, onDone }: { kinds: ProviderKind[]; provider?: ProviderView; added: string[]; onDone: () => void }) {
  const [id, setId] = useState(provider?.id ?? '');
  const [values, setValues] = useState<Record<string, string | boolean>>(provider?.values ?? {});
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const kind = kinds.find((item) => item.id === id);
  const saved = useQuery<Record<string, string>>({ queryKey: [`/subtitles/providers/${provider?.id}/secrets`], enabled: Boolean(provider), gcTime: 0 });
  // A value that the person typed before the answer stays.
  useEffect(() => {
    if (saved.data) setValues((current) => ({ ...saved.data, ...current }));
  }, [saved.data]);

  async function save() {
    if (!kind) return;
    setPending(true);
    setMessage('');
    try {
      const body = Object.fromEntries(kind.fields.map((field) => [field.key, values[field.key] ?? (field.type === 'switch' ? Boolean(field.default) : '')]));
      await api(`/subtitles/providers/${kind.id}`, { method: 'PUT', body });
      onDone();
    } catch (err) {
      setMessage(describeError(err));
    } finally {
      setPending(false);
    }
  }

  // The password goes in the row of the username.
  const password = kind?.fields.some((field) => field.key === 'username') ? kind.fields.find((field) => field.key === 'password') : undefined;
  const input = (field: ProviderKind['fields'][number]) =>
    field.type === 'switch' ? (
      <Checkbox
        key={field.key}
        label={t(FIELD_LABELS[field.key] ?? field.key)}
        description={FIELD_DESCRIPTIONS[field.key] && t(FIELD_DESCRIPTIONS[field.key]!)}
        checked={Boolean(values[field.key] ?? field.default)}
        onCheckedChange={(next) => setValues({ ...values, [field.key]: next })}
      />
    ) : (
      <Field
        key={field.key}
        width="full"
        label={t(FIELD_LABELS[field.key] ?? field.key)}
        type={field.secret ? 'password' : 'text'}
        revealLabel={field.secret ? `${t('Show')}: ${t(FIELD_LABELS[field.key] ?? field.key)}` : undefined}
        value={String(values[field.key] ?? '')}
        onValueChange={(next) => setValues({ ...values, [field.key]: next })}
      />
    );

  return (
    <Form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {message && <Alert tone="danger">{message}</Alert>}
      {!provider && (
        <SearchableDropdown
          width="full"
          label={t('Provider')}
          emptyText={t('No options.')}
          value={id}
          options={kinds.filter((item) => !added.includes(item.id)).map((item) => ({ value: item.id, label: item.name }))}
          onValueChange={(value) => {
            setId(value);
            setValues({});
          }}
        />
      )}
      {kind?.fields.map((field) =>
        field === password ? null : field.key === 'username' && password ? (
          <div key={field.key} className="grid grid-cols-1 sm:grid-cols-2 gap-5 w-full">
            {input(field)}
            {input(password)}
          </div>
        ) : (
          input(field)
        ),
      )}
      <ModalActions>
        <Button type="submit" disabled={!kind} pending={pending}>
          {provider ? t('Save') : t('Add')}
        </Button>
      </ModalActions>
    </Form>
  );
}

export function SubtitleProviders() {
  const { data, error, refetch: reload } = useSubtitles();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ProviderView | null>(null);
  const [removing, setRemoving] = useState<ProviderView | null>(null);
  const [message, setMessage] = useState('');
  const added = data?.providers.map((provider) => provider.id) ?? [];
  const nameOf = (id: string) => data?.kinds.find((kind) => kind.id === id)?.name ?? id;

  const done = () => {
    setOpen(false);
    setEditing(null);
    void reload();
  };

  async function remove(id: string) {
    setMessage('');
    try {
      await api(`/subtitles/providers/${id}`, { method: 'DELETE' });
      await reload();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  if (error && !data)
    return (
      <Section title={t('Providers')}>
        <LoadFailed onRetry={reload} />
      </Section>
    );

  const add = (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title={t('Add a provider')}
      trigger={
        <Button disabled={!data}>
          <Plus />
          {t('Add provider')}
        </Button>
      }
    >
      <ProviderForm kinds={data?.kinds ?? []} added={added} onDone={done} />
    </Modal>
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 w-full">
      {message && <Alert tone="danger">{message}</Alert>}
      {data?.providers.length === 0 ? (
        <Section title={t('Providers')} action={add}>
          <EmptyState>{t('No provider is set.')}</EmptyState>
        </Section>
      ) : (
        <Table
          title={t('Providers')}
          action={add}
          loading={!data}
          columns={[{ label: t('Name') }, { label: t('Actions'), align: 'end' }]}
          rows={data?.providers.map((provider) => ({
            key: provider.id,
            cells: [
              nameOf(provider.id),
              <ActionMenu
                label={t('Actions for {name}', { name: nameOf(provider.id) })}
                items={[
                  { label: t('Edit'), onClick: () => setEditing(provider) },
                  { label: t('Delete'), danger: true, onClick: () => setRemoving(provider) },
                ]}
              />,
            ],
          }))}
        />
      )}
      {editing && (
        <Modal open onOpenChange={(next) => !next && setEditing(null)} title={t('Edit the provider')}>
          <ProviderForm key={editing.id} kinds={data?.kinds ?? []} provider={editing} added={added} onDone={done} />
        </Modal>
      )}
      <Confirm
        open={Boolean(removing)}
        onOpenChange={(next) => !next && setRemoving(null)}
        title={t('Delete {name}?', { name: removing ? nameOf(removing.id) : '' })}
        confirm={t('Delete')}
        onConfirm={() => {
          const { id } = removing!;
          setRemoving(null);
          void remove(id);
        }}
      />
    </div>
  );
}

import { COUNTRIES } from '@ladarr/shared/countries';
import type { LanguageName, SettingsResponse } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { Button, Modal, SearchableDropdown, Section, Spinner, Table } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { getLanguage, t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';

// An emoji flag is the two letters of the country code as regional indicator symbols.
const flagOf = (code: string) => String.fromCodePoint(...[...code].map((letter) => 127397 + letter.charCodeAt(0)));

// The original languages whose movies and series do not show anywhere.
export function BannedSettings() {
  // Not WithSettings: it makes the content again after a save, and the button loses the focus.
  const { data, error, refetch: reload } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const languages = useQuery<LanguageName[]>({ queryKey: ['/settings/languages'] });
  const [open, setOpen] = useState(false);
  const [country, setCountry] = useState('');
  const [language, setLanguage] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const detailId = useId();

  if (error && !data) return <Section title={t('Banned languages / countries')}><LoadFailed onRetry={reload} /></Section>;
  if (!data) return <Section title={t('Banned languages / countries')}><Spinner label={t('Loading')} /></Section>;

  const { bannedLanguages: banned, languageCountries: added } = data.settings;
  const nameOf = (code: string) => languages.data?.find((item) => item.code === code)?.name ?? code;
  const regions = new Intl.DisplayNames(getLanguage(), { type: 'region' });
  const countryName = (code: string) => regions.of(code) ?? code;
  const countryLabel = (code: string) => `${flagOf(code)} ${countryName(code)}`;

  // Each save sends whole lists, so the controls wait until the page has the saved ones.
  async function save(changes: { bannedLanguages: string[]; languageCountries?: string[] }) {
    setMessage('');
    setPending(true);
    try {
      await api('/settings', { method: 'PATCH', body: changes });
      await reload();
      setOpen(false);
    } catch (err) {
      setMessage(describeError(err));
    } finally {
      setPending(false);
    }
  }

  function apply() {
    if (!country) return void save({ bannedLanguages: [...banned, language] });
    // A new row is closed, also for a country that was open before it left the table.
    setExpanded(expanded.filter((code) => code !== country));
    void save({ bannedLanguages: [...new Set([...banned, ...COUNTRIES[country]!])], languageCountries: [...added, country] });
  }

  // A language stays banned if a different country in the table has it.
  function removeCountry(removed: string) {
    const others = added.filter((code) => code !== removed);
    const kept = new Set(others.flatMap((code) => COUNTRIES[code] ?? []));
    void save({ bannedLanguages: banned.filter((code) => kept.has(code) || !COUNTRIES[removed]?.includes(code)), languageCountries: others });
  }

  const add = (
    <Modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setCountry('');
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
        <Button disabled={!country && !language} pending={pending} onClick={apply}>
          {t('Apply')}
        </Button>
      }
    >
      {message && <Alert tone="danger">{message}</Alert>}
      <SearchableDropdown
        width="full"
        label={t('Country')}
        emptyText={t('No options.')}
        value={country}
        options={Object.keys(COUNTRIES)
          .filter((code) => !added.includes(code))
          .sort((a, b) => countryName(a).localeCompare(countryName(b), getLanguage()))
          .map((code) => ({ value: code, label: countryLabel(code) }))}
        onValueChange={(value) => {
          setCountry(value);
          if (value) setLanguage('');
        }}
      />
      {languages.error && !languages.data ? (
        <LoadFailed onRetry={() => void languages.refetch()} />
      ) : (
        <SearchableDropdown
          width="full"
          label={t('Language')}
          emptyText={t('No options.')}
          value={language}
          options={(languages.data ?? []).filter(({ code }) => !banned.includes(code)).map(({ code, name }) => ({ value: code, label: name }))}
          onValueChange={(value) => {
            setLanguage(value);
            if (value) setCountry('');
          }}
        />
      )}
    </Modal>
  );

  // The names say what the column holds for a screen reader. They do not show.
  const columns = [{ label: t('Name'), hideLabel: true }, { label: t('Actions'), hideLabel: true, align: 'end' as const }];
  const removeButton = (name: string, onClick: () => void) => (
    <Button variant="ghost" iconOnly aria-label={`${t('Remove')}: ${name}`} disabled={pending} onClick={onClick}>
      <Trash2 />
    </Button>
  );
  const languageRow = (code: string) => ({
    key: code,
    cells: [nameOf(code), removeButton(nameOf(code), () => void save({ bannedLanguages: banned.filter((item) => item !== code) }))],
  });
  // A banned language of a country in the table shows below the country, not in a row of its own.
  const grouped = new Set(added.flatMap((code) => COUNTRIES[code] ?? []));
  const rows = [
    ...added.map((code) => {
      const isOpen = expanded.includes(code);
      const id = `${detailId}-${code}`;
      const toggle = () => setExpanded(isOpen ? expanded.filter((item) => item !== code) : [...expanded, code]);
      return {
        key: code,
        onClick: toggle,
        cells: [
          <Button variant="plain" aria-expanded={isOpen} aria-controls={isOpen ? id : undefined} onClick={toggle}>
            {isOpen ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
            {countryLabel(code)}
          </Button>,
          removeButton(countryName(code), () => removeCountry(code)),
        ],
        detail: isOpen && (
          <div id={id}>
            <Table aria-label={countryName(code)} columns={columns} rows={(COUNTRIES[code] ?? []).filter((item) => banned.includes(item)).map(languageRow)} />
          </div>
        ),
      };
    }),
    ...banned.filter((code) => !grouped.has(code)).map(languageRow),
  ];

  return (
    <Section title={t('Banned languages / countries')} description={t('Content in these languages or countries does not show.')} action={add}>
      {message && !open && <Alert tone="danger">{message}</Alert>}
      {rows.length > 0 && <Table aria-label={t('Banned languages / countries')} columns={columns} detailTone="open" rows={rows} />}
    </Section>
  );
}

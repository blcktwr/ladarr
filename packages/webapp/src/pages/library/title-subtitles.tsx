import type { LanguageProfile, SubtitlesResponse, TitleDetail, TitleSubtitles } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Captions } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, Dropdown, Modal, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';
import { languageFlag, languageName } from '../../lib/languages.ts';

// The tag of a track is as the video has it, so it can be `und`, or not a language.
function nameOf(code: string) {
  if (code === 'und') return '';
  try {
    return languageName(code);
  } catch {
    return code;
  }
}

const flaggedName = (code: string) => [languageFlag(code), nameOf(code)].filter(Boolean).join(' ');

export function SubtitleTable({ rows: unsorted }: { rows: { language: string; source: string }[] }) {
  const { data } = useQuery<SubtitlesResponse>({ queryKey: ['/subtitles'] });
  const sourceOf = (source: string) => (source === 'embedded' ? t('In the video') : (data?.kinds.find((kind) => kind.id === source)?.name ?? source));
  const rows = [...unsorted].sort((a, b) => nameOf(a.language).localeCompare(nameOf(b.language)));

  return (
    <Table
      aria-label={t('Subtitles')}
      columns={[{ label: t('Language') }, { label: t('Source') }]}
      rows={rows.map((row, index) => ({ key: String(index), cells: [flaggedName(row.language), sourceOf(row.source)] }))}
    />
  );
}

// The languages of the subtitles that the title has.
export function SubtitleBadge({ subtitles, onClick }: { subtitles: TitleSubtitles; onClick?: () => void }) {
  const found = subtitles.rows.filter((row) => row.source !== null).map((row) => nameOf(row.language));
  const names = [...new Set(found.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (!names.length) return null;
  return (
    <Badge onClick={onClick}>
      <Captions aria-hidden="true" />
      {names.join(', ')}
    </Badge>
  );
}

export function LanguageProfileDialog({ title, profiles, onSaved, onClose }: { title: TitleDetail; profiles: LanguageProfile[]; onSaved: () => Promise<unknown>; onClose: () => void }) {
  const [message, setMessage] = useState('');

  async function save(languageProfile: string | null) {
    setMessage('');
    try {
      await api(`/library/${title.key}`, { method: 'PATCH', body: { languageProfile } });
      await onSaved();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('Subtitles')}
      actions={
        <Button variant="ghost" onClick={onClose}>
          {t('Close')}
        </Button>
      }
    >
      <Dropdown
        label={t('Language profile')}
        value={title.languageProfile ?? ''}
        options={[{ value: '', label: t('Default') }, ...profiles.map(({ id, name }) => ({ value: id, label: name }))]}
        onValueChange={(value) => void save(value || null)}
      />
      {/* An alert toast hides while a dialog is open, so the error shows here. */}
      <div role="alert">{message && <Text>{message}</Text>}</div>
    </Modal>
  );
}

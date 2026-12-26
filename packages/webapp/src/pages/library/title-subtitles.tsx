import type { FileSubtitleRow, LanguageProfile, SubtitlesResponse, TimingSync, TitleDetail, TitleSubtitles } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { Captions } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, Dropdown, Modal, Table, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { describeError } from '../../lib/format.ts';
import { languageFlag, languageName } from '../../lib/languages.ts';

const SYNC_LABELS: Record<TimingSync, string> = { match: 'Hash match', synced: 'Synced', none: 'Not synced' };

const episodeOf = (season: number, number: number) => `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}`;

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

// The episode is for a series. A file has one episode, so its table has no episode.
export function SubtitleTable({ rows: unsorted, series }: { rows: (FileSubtitleRow & { season?: number | null; number?: number | null })[]; series: boolean }) {
  const { data } = useQuery<SubtitlesResponse>({ queryKey: ['/subtitles'] });
  const sourceOf = (source: string | null) => {
    if (source === null) return t('Missing');
    if (source === 'embedded') return t('In the video');
    if (source === 'file') return t('File');
    return data?.kinds.find((kind) => kind.id === source)?.name ?? source;
  };
  const rows = [...unsorted].sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.number ?? 0) - (b.number ?? 0) || nameOf(a.language).localeCompare(nameOf(b.language)));

  return (
    <Table
      aria-label={t('Subtitles')}
      columns={[...(series ? [{ label: t('Episode') }] : []), { label: t('Language') }, { label: t('Source') }, { label: t('Sync') }]}
      rows={rows.map((row, index) => ({
        key: String(index),
        cells: [
          ...(series ? [typeof row.season !== 'number' || typeof row.number !== 'number' ? '' : episodeOf(row.season, row.number)] : []),
          flaggedName(row.language),
          sourceOf(row.source),
          row.sync ? t(SYNC_LABELS[row.sync]) : '',
        ],
      }))}
    />
  );
}

// The languages that the profile of the title asks for. A click shows where each subtitle comes from.
export function SubtitleBadge({ subtitles, series }: { subtitles: TitleSubtitles; series: boolean }) {
  const [open, setOpen] = useState(false);
  const missing = subtitles.rows.some((row) => row.source === null);
  return (
    // The row keeps the badge at its own width.
    <div className="flex">
      <Badge tone={missing ? 'warning' : 'neutral'} label={t('Show the subtitles')} onClick={() => setOpen(true)}>
        <Captions aria-hidden="true" />
        {subtitles.languages.map(languageName).join(', ')}
      </Badge>
      <Modal open={open} onOpenChange={setOpen} title={t('Subtitles')} width="lg">
        <SubtitleTable rows={subtitles.rows} series={series} />
      </Modal>
    </div>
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

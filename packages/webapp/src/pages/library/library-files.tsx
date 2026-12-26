import { SUBTITLE_FILE } from '@ladarr/shared/subtitles';
import type { EpisodeRef, FileDetails, FileRow, PlanRequest } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Badge, Button, Details as Fields, Divider, Dropdown, EmptyState, List, Modal, Row, Section, Spinner } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/index.ts';
import { formatBytes, formatDuration } from '../../lib/format.ts';
import { languageFlag } from '../../lib/languages.ts';
import { t } from '../../i18n/index.ts';
import { TorrentInfo, useTorrent } from '../activity/activity.tsx';
import { episodeLabel, PlanDialog } from './library-bulk.tsx';
import { SubtitleTable } from './title-subtitles.tsx';

const stateText: Record<Exclude<FileDetails['state'], 'ok'>, string> = {
  missing: 'The file is not on the disk.',
  unreadable: 'ffprobe cannot read the file.',
  no_video: 'The file has no video stream.',
  root_unavailable: 'The library folder is missing, or its disk is not mounted.',
  ffprobe_missing: 'ffprobe is not installed.',
};

const bitrate = (bitsPerSecond: number) => `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbit/s`;
const fileName = (path: string) => path.split('/').at(-1) ?? path;

type Field = { label: string; value: string };

// The file as fields, in the groups of its data: the format, the video, and the audio.
// ffprobe reads the file when this component shows, and not before.
function FileInfo({ titleKey, fileId }: { titleKey: string; fileId: string }) {
  const { data, error, isFetching: loading, refetch: reload } = useQuery<{ file: FileRow; details: FileDetails }>({ queryKey: [`/library/${titleKey}/files/${fileId}`] });
  if (loading && !data) return <Spinner label={t('Reading the file')} />;
  if (!data) {
    return error?.message === 'busy' ? (
      <Alert tone="warning">{t('ffprobe reads other files now. Try again in a moment.')}</Alert>
    ) : (
      <LoadFailed onRetry={reload} />
    );
  }
  const { file, details } = data;
  if (details.state !== 'ok') return <p>{t(stateText[details.state])}</p>;
  const { video } = details;
  const general: Field[] = [
    { label: t('Format'), value: details.container },
    ...(details.bitrate !== null ? [{ label: t('Bit rate'), value: bitrate(details.bitrate) }] : []),
    { label: t('Size'), value: formatBytes(file.sizeBytes) },
    ...(details.durationSeconds !== null ? [{ label: t('Duration'), value: formatDuration(details.durationSeconds) }] : []),
  ];
  const videoInfo: Field[] = video
    ? [
        { label: t('Codec'), value: video.codec },
        ...(video.width && video.height ? [{ label: t('Resolution'), value: `${video.width} × ${video.height}` }] : []),
        ...(video.aspectRatio ? [{ label: t('Aspect ratio'), value: video.aspectRatio }] : []),
        ...(video.frameRate ? [{ label: t('Frame rate'), value: `${video.frameRate} fps` }] : []),
        { label: t('Dolby Vision'), value: video.dolbyVision ? t('Yes') : t('No') },
      ]
    : [];
  const audio: Field[] = details.audio.length
    ? details.audio.map((track, index) => ({
        label: t('Audio {n}', { n: index + 1 }),
        value: `${[languageFlag(track.language), track.language].filter(Boolean).join(' ')} · ${track.codec}${track.channels ? ` · ${track.channels} ch` : ''}`,
      }))
    : [{ label: t('Audio'), value: t('None') }];
  return (
    <div className="grid gap-8 w-full">
      <Section title={t('General')}>
        <Fields items={general} />
      </Section>
      {videoInfo.length > 0 && (
        <>
          <Divider />
          <Section title={t('Video')}>
            <Fields items={videoInfo} />
          </Section>
        </>
      )}
      <Divider />
      <Section title={t('Audio')}>
        <Fields items={audio} />
      </Section>
    </div>
  );
}

// The two-letter code of the tag of a track, such as `en` for `eng`.
function shortCode(tag: string) {
  try {
    return new Intl.Locale(tag).language;
  } catch {
    return tag;
  }
}

// Each subtitle of the download: the rows of the language profile, the tracks of the video, the files next to it, and
// the files of its torrent.
function FileSubtitles({ titleKey, file }: { titleKey: string; file: FileRow }) {
  const info = useQuery<{ file: FileRow; details: FileDetails }>({ queryKey: [`/library/${titleKey}/files/${file.id}`] });
  const torrent = useTorrent(`/library/${titleKey}/files/${file.id}/torrent`, file.torrent !== null);
  if ((info.isFetching && !info.data) || torrent.isLoading) return <Spinner label={t('Reading the file')} />;
  if (!info.data) {
    return info.error?.message === 'busy' ? (
      <Alert tone="warning">{t('ffprobe reads other files now. Try again in a moment.')}</Alert>
    ) : (
      <LoadFailed onRetry={() => void info.refetch()} />
    );
  }
  const profile = file.subtitles ?? [];
  const inVideo = info.data.details.state === 'ok' ? info.data.details.subtitles : [];
  const found = inVideo
    .filter((item) => item.file !== undefined || !profile.some((row) => row.source === 'embedded' && row.language === shortCode(item.language)))
    .map((item) => ({ language: item.language, source: item.file ?? 'embedded', sync: null }));
  const folder = `${torrent.data?.name}/`;
  const inTorrent = (torrent.data?.files ?? [])
    .filter(({ path }) => SUBTITLE_FILE.test(path))
    .map(({ path }) => ({ language: 'und', source: path.startsWith(folder) ? path.slice(folder.length) : path, sync: null }));
  const rows = [...profile, ...found, ...inTorrent];
  return (
    <>
      {torrent.error && <p role="alert">{t('The file list of the torrent is not available.')}</p>}
      {rows.length > 0 ? <SubtitleTable rows={rows} series={false} /> : <EmptyState>{t('No subtitle was read for this file.')}</EmptyState>}
    </>
  );
}

// The user can select a file when the dialog covers more than one file.
export function FileInfoDialog({ titleKey, subject, fileIds, onClose }: { titleKey: string; subject: string; fileIds: string[]; onClose: () => void }) {
  const { data, error, refetch } = useQuery<{ files: FileRow[] }>({ queryKey: [`/library/${titleKey}/files`] });
  const [chosen, setChosen] = useState<string | null>(null);
  const files = (data?.files ?? []).filter((file) => !file.missing && fileIds.includes(file.id));
  const current = files.find((file) => file.id === chosen) ?? files[0];
  const status = error && !data ? (
    <LoadFailed onRetry={() => void refetch()} />
  ) : !data ? (
    <Spinner label={t('Loading')} />
  ) : (
    <EmptyState>{t('No file is recorded.')}</EmptyState>
  );
  const picker = current && files.length > 1 && (
    <Dropdown label={t('File')} value={current.id} options={files.map((file) => ({ value: file.id, label: file.episodes.length > 0 ? episodeLabel(file.episodes) : fileName(file.path) }))} onValueChange={(value) => setChosen(value)} />
  );
  const torrent = current?.torrent;
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${t('Downloaded file')} ${subject}`}
      hideTitle
      width="lg"
      tabs={[
        {
          value: 'file',
          label: t('File'),
          content: current ? (
            <div className="grid gap-5">
              {picker}
              <FileInfo titleKey={titleKey} fileId={current.id} />
            </div>
          ) : status,
        },
        {
          value: 'torrent',
          label: t('Torrent'),
          content: current ? (
            <div className="grid gap-5">
              {picker}
              {torrent ? (
                <>
                  <Fields items={[
                    ...(torrent.name ? [{ label: t('Name'), value: torrent.name, wide: true }] : []),
                    { label: t('Hash'), value: torrent.hash, wide: true },
                    ...(torrent.file ? [{ label: t('Original file'), value: torrent.file, wide: true }] : []),
                  ]} />
                  <TorrentInfo path={`/library/${titleKey}/files/${current.id}/torrent`} />
                </>
              ) : (
                <EmptyState>{t('No torrent for this file.')}</EmptyState>
              )}
            </div>
          ) : status,
        },
        {
          value: 'subtitles',
          label: t('Subtitles'),
          content: current ? (
            <div className="grid gap-5">
              {picker}
              <FileSubtitles key={current.id} titleKey={titleKey} file={current} />
            </div>
          ) : status,
        },
      ]}
      actions={
        <Button variant="ghost" onClick={onClose}>
          {t('Close')}
        </Button>
      }
    />
  );
}

function FileItem({ titleKey, file, onDelete }: { titleKey: string; file: FileRow; onDelete: () => void }) {
  const [shown, setShown] = useState(false);
  return (
    <Row
      actions={
        <>
          <Button variant="ghost" onClick={() => setShown(!shown)}>
            {shown ? t('Hide details') : t('Show details')}
          </Button>
          <Button variant="danger" onClick={onDelete}>
            {t('Delete file')}
          </Button>
        </>
      }
    >
      <span>{file.path}</span>
      <span>
        {formatBytes(file.sizeBytes)}
        {file.episodes.length > 0 ? `, ${episodeLabel(file.episodes)}` : ''}
      </span>
      {file.missing && <Badge tone="warning">{t('Not on the disk at the last scan')}</Badge>}
      {shown && (
        <div className="w-full">
          <FileInfo titleKey={titleKey} fileId={file.id} />
        </div>
      )}
    </Row>
  );
}

// The files of a title, or the file of one episode. It shows in the page where the dialog was.
export function FilesDialog({ titleKey, episode, onClose }: { titleKey: string; episode?: EpisodeRef; onClose: () => void }) {
  const query = episode ? `?season=${episode.season}&number=${episode.number}` : '';
  const { data, error, isFetching: loading, refetch: reload } = useQuery<{ files: FileRow[] }>({ queryKey: [`/library/${titleKey}/files${query}`] });
  const [plan, setPlan] = useState<PlanRequest | null>(null);

  return (
    <Section
      title={episode ? t('File of {episode}', { episode: episodeLabel([episode]) }) : t('Files')}
      actions={
        <Button variant="ghost" autoFocus onClick={onClose}>
          {t('Close')}
        </Button>
      }
    >
      {error && !data ? <LoadFailed onRetry={reload} /> : loading && !data ? <Spinner label={t('Loading')} /> : null}
      {data?.files.length === 0 && <EmptyState>{t('No file is recorded.')}</EmptyState>}
      {data && data.files.length > 0 && (
        <List>
          {data.files.map((file) => (
            <FileItem key={file.id} titleKey={titleKey} file={file} onDelete={() => setPlan({ action: 'delete_files', keys: [titleKey], fileIds: [file.id] })} />
          ))}
        </List>
      )}
      <PlanDialog request={plan} onClose={() => setPlan(null)} onDone={() => void reload()} />
    </Section>
  );
}

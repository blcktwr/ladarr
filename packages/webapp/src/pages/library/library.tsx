import { normalizeNumbering, releasePoint } from '@ladarr/shared/numbering';
import type { CastMember, DownloadedQuality, EpisodeRow, EpisodeSummary, FileRow, PersonCredits, PlanRequest, RatingsResponse, RottenTomatoesRatings, SearchPlan, SearchResult, SeasonRow, SeasonSummary, SeriesEpisodes, SettingsResponse, SubtitlesResponse, TitleDetail, TitlePreview, TitleSubtitles, TorrentUploadPreview } from '@ladarr/shared/types';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, Ban, BellOff, BellRing, ChevronDown, ChevronUp, Download, Info, Magnet, Plus, Trash2, Volume2 } from 'lucide-react';
import { Link as RouterLink, Route, Routes, useLocation, useNavigate, useParams } from 'react-router';
import { api, ApiError, upload } from '../../lib/api.ts';
import { ResultItem } from '../search/result-item.tsx';
import { Actions, ActionMenu, alert, Backdrop, Badge, Button, Checkbox, DropFileField, Dropdown, EmptyState, Gallery, Modal, MultiSelect, Pane, Score, Section, Spinner, Table, Text, Textarea, Thumbnail, Tree, type ThumbnailState } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { Link, LoadFailed, LoadingGallery, pageWidth, pageWidthContent } from '../../components/index.ts';
import { ModalActions } from '../../components/modal-actions.tsx';
import { availabilityLabel, contentType, formatBytes, posterUrl, describeError, posterState, statusLabel } from '../../lib/format.ts';
import { t, getLanguage } from '../../i18n/index.ts';
import { useLive } from '../../lib/live.ts';
import { StatusText } from '../../lib/status.tsx';
import { useQueueNotice } from '../../lib/queue-notice.ts';
import { askNotifications } from '../../lib/push.ts';
import { torrentTree } from '../../lib/torrent-tree.tsx';
import imdbLogo from '../../assets/imdb-logo.svg';
import popcornmeterCertified from '../../assets/popcornmeter-certified.svg';
import popcornmeterEmpty from '../../assets/popcornmeter-empty.svg';
import popcornmeterNegative from '../../assets/popcornmeter-negative.svg';
import popcornmeterPositive from '../../assets/popcornmeter-positive.svg';
import tmdbLogo from '../../assets/tmdb-logo.svg';
import tomatometerCertified from '../../assets/tomatometer-certified.svg';
import tomatometerEmpty from '../../assets/tomatometer-empty.svg';
import tomatometerNegative from '../../assets/tomatometer-negative.svg';
import tomatometerPositive from '../../assets/tomatometer-positive.svg';
import { episodeLabel, PlanDialog } from './library-bulk.tsx';
import { FileInfoDialog } from './library-files.tsx';
import { UntitledFolders } from './library-folders.tsx';
import { AttachDownloadDialog } from './title-files.tsx';
import { LanguageProfileDialog, SubtitleBadge } from './title-subtitles.tsx';

type Target = { titleKey: string; season?: number; number?: number; numberingRevision?: number };

// The title page keeps the margins of the app. The thumbnails lie on the page with no pane.
const column = `grid gap-8 ${pageWidth}`;

// Puts the target in the queue and starts the search. Activity shows the work.
async function search(body: Target) {
  const { started } = await api<{ started: string[] }>('/queue/search', { method: 'POST', body });
  if (!started.length) throw new ApiError(409, 'nothing_to_search');
  return started.length;
}


type EpisodeItem = EpisodeSummary & { hasFile?: boolean; queue?: string | null; monitored?: boolean };

const seasonName = (seasonNumber: number) => (seasonNumber === 0 ? t('Specials') : t('Season {n}', { n: seasonNumber }));

// The specials come after the seasons, not before them.
const seasonOrder = <T extends { seasonNumber: number }>(seasons: T[]) =>
  [...seasons].sort((a, b) => (a.seasonNumber === 0 ? Infinity : a.seasonNumber) - (b.seasonNumber === 0 ? Infinity : b.seasonNumber));

function EpisodeStatus({ episode }: { episode: EpisodeItem }) {
  if (episode.hasFile) return <StatusText small status={statusLabel('available')} icon="available" />;
  if (episode.queue === 'available') return <StatusText small status={t('Missing association')} icon="stuck" help={t('The import is complete, but no library file is associated with this episode.')} />;
  if (episode.queue) {
    return <StatusText small status={statusLabel(episode.queue)} icon={episode.queue} />;
  }
  if (episode.monitored === false) return <Text variant="small">{t('N/A')}</Text>;
  return <StatusText small status={statusLabel('queued')} icon="queued" />;
}

// The table of the episodes of a season. A series in the library shows the status of each episode. A series that is not in it shows the facts only.
function EpisodeTable({ rows, loading = false, library = false, detail }: { rows?: EpisodeItem[]; loading?: boolean; library?: boolean; detail?: (row: EpisodeItem) => ReactNode }) {
  const airDate = (date: string) => {
    const [year, month, day] = date.split('-');
    return `${day}/${month}/${year}`;
  };
  return (
    <Table
      aria-label={t('Episodes')}
      loading={loading}
      columns={[
        { label: '#', width: '5rem' },
        { label: t('Title'), width: '24rem' },
        { label: t('Air date'), width: '8rem' },
        ...(library ? [{ label: t('Status'), width: '9rem' }] : []),
      ]}
      rows={rows?.map((row, index) => ({
        key: `${row.season}x${row.number}`,
        cells: [
          row.number === index + 1 ? row.number : `${row.number}\u00a0(${index + 1})`,
          row.name,
          row.airDate ? airDate(row.airDate) : t('Unknown'),
          ...(library ? [<div key="status" className="flex items-center gap-2"><EpisodeStatus episode={row} />{detail?.(row)}</div>] : []),
        ],
      }))}
    />
  );
}

// What a dialog of downloaded files shows: its files, and the name that tells them from the others.
type Downloaded = { subject: string; fileIds: string[]; defaultTab?: string };

// A button that opens the dialog of the files of a season or of an episode.
function DetailButton({ downloaded, onDetail }: { downloaded: Downloaded; onDetail: (downloaded: Downloaded) => void }) {
  return (
    <Button iconOnly variant="plain" aria-label={t('Show details of {name}', { name: downloaded.subject })} onClick={() => onDetail(downloaded)}>
      <Info />
    </Button>
  );
}

// The one torrent that gave all these files, or null.
const torrentOf = (files: FileRow[]) => (files.every((file) => file.torrent?.hash === files[0]!.torrent?.hash) ? (files[0]?.torrent?.hash ?? null) : null);

// The files of each season, by episode number. A season is a pack when one torrent gave a file to each of its episodes.
// The series is a pack when one torrent gave every file, and each season that aired is a pack. Specials do not count.
function packsOf(title: TitleDetail, files: FileRow[]) {
  const numbering = normalizeNumbering(title.numbering);
  const seasons = new Map<number, Map<number, FileRow[]>>();
  for (const file of files) {
    for (const ref of file.episodes) {
      const { season, number } = releasePoint(numbering, ref) ?? ref;
      const episodes = seasons.get(season) ?? new Map<number, FileRow[]>();
      episodes.set(number, [...(episodes.get(number) ?? []), file]);
      seasons.set(season, episodes);
    }
  }
  const packed = new Set(title.seasons.filter(({ seasonNumber, counts }) => {
    const episodes = seasons.get(seasonNumber);
    return episodes !== undefined && episodes.size === counts.total && torrentOf([...episodes.values()].flat()) !== null;
  }).map((season) => season.seasonNumber));
  const today = new Date().toISOString().slice(0, 10);
  // A season that the mapping made has no air date, so its eligible episodes tell that it aired.
  const aired = ({ counts, airDate }: SeasonRow) => counts.total > 0 && (counts.eligible > 0 || (airDate !== null && airDate <= today));
  const series = packed.size > 0 && torrentOf(files) !== null && title.seasons.every((season) => season.seasonNumber === 0 || packed.has(season.seasonNumber) || !aired(season));
  return { series, seasons, packed };
}

// The table of the episodes of a season of a series in the library.
function LibrarySeason({ titleKey, season, files, onDetail }: { titleKey: string; season: number; files?: Map<number, FileRow[]>; onDetail: (downloaded: Downloaded) => void }) {
  const { data, error, refetch: reload } = useQuery<{ episodes: EpisodeRow[] }>({ queryKey: [`/library/${titleKey}/episodes?season=${season}`] });
  useLive('library.changed', () => void reload());
  useLive('queue.changed', () => void reload());

  if (error && !data) return <LoadFailed onRetry={reload} />;
  if (data && data.episodes.length === 0) return <EmptyState>{t('No episodes.')}</EmptyState>;
  const detail = (row: EpisodeItem) => {
    const own = files?.get(row.number);
    return own && <DetailButton downloaded={{ subject: episodeLabel([row]), fileIds: own.map((file) => file.id) }} onDetail={onDetail} />;
  };
  return <EpisodeTable rows={data?.episodes} loading={!data} library detail={detail} />;
}

// A season of the series in its own container. A click on the container opens and closes the table of episodes. The
// chevron at the left does the same for the keyboard, and it is not on a phone. The button at the right adds the season
// before the series is in the library. A click inside the table does not close it.
function SeasonPane({ season, mapped, expanded, onToggle, add, children }: { season: SeasonSummary; mapped?: boolean; expanded: boolean; onToggle: () => void; add?: ReactNode; children?: ReactNode }) {
  const name = seasonName(season.seasonNumber);
  const title = season.names?.[getLanguage()] ?? season.names?.en ?? name;
  const click = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest('table, button')) return;
    onToggle();
  };
  return (
    <div className="cursor-pointer" onClick={click}>
      <Pane>
        <section aria-label={name} className="grid w-full grid-cols-[minmax(0,1fr)] gap-5">
          <div className="flex items-center gap-4">
            {/* On a phone a tap on the container does the work of the chevron. */}
            <div className="max-sm:hidden">
              <Button iconOnly variant="plain" aria-expanded={expanded} aria-label={expanded ? t('Hide episodes of {name}', { name }) : t('Show episodes of {name}', { name })} onClick={onToggle}>
                {expanded ? <ChevronUp /> : <ChevronDown />}
              </Button>
            </div>
            {!expanded && (
              <div className="shrink-0">
                <Thumbnail size="2xs" image={posterUrl(season.posterPath ?? null) ?? ''} title="" noCaption />
              </div>
            )}
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Text variant="heading">
                  {expanded ? name : title}{!expanded && season.airDate && ` (${season.airDate.slice(0, 4)})`}
                </Text>
                {!expanded && season.rating != null && <Badge>{season.rating.toFixed(1)}</Badge>}
              </div>
              {!expanded && (
                <Text variant="small">{season.episodeCount === 1 ? t('1 episode') : t('{count} episodes', { count: season.episodeCount })}</Text>
              )}
              {!expanded && mapped && <Text variant="small">{t('Manual mapping')}</Text>}
            </div>
            <Actions>{add}</Actions>
          </div>
          {children && <div className="w-full cursor-default">{children}</div>}
        </section>
      </Pane>
    </div>
  );
}

// A season is selected for download when it has at least one monitored episode.
const seasonSelected = (season: SeasonRow) => season.counts.eligible + season.counts.upcoming > 0;

// Each season is a container that opens and closes. All of them start closed. The button on a container opens the
// table of its episodes. A season that is not selected has a + that selects it, and a selected season has a trash that
// removes it.
function Seasons({ title, packs, onDetail, onAddSeason, onRemoveSeason }: { title: TitleDetail; packs: ReturnType<typeof packsOf>; onDetail: (downloaded: Downloaded) => void; onAddSeason: (season: SeasonRow) => void; onRemoveSeason: (season: SeasonRow) => void }) {
  const [open, setOpen] = useState<Set<number> | null>(null);
  if (title.episodesLoadedAt === null) {
    return (
      <Pane className="w-full">
        <Spinner label={t('Loading episodes')} />
      </Pane>
    );
  }
  const seasons = seasonOrder(title.seasons.filter((season) => season.counts.total > 0));
  if (seasons.length === 0) {
    return (
      <Pane className="w-full">
        <EmptyState>{t('No episodes.')}</EmptyState>
      </Pane>
    );
  }
  const shown = open ?? new Set<number>();
  const toggle = (season: number) =>
    setOpen((current) => {
      const next = new Set(current ?? []);
      if (next.has(season)) next.delete(season);
      else next.add(season);
      return next;
    });
  return seasons.map((season) => {
    const expanded = shown.has(season.seasonNumber);
    // The manual mapping made the season when it gave every episode that the season holds.
    const moved = title.numbering.ranges.reduce((total, range) =>
      total + (range.releaseSeason === season.seasonNumber && range.season !== range.releaseSeason ? range.to - range.from + 1 : 0), 0);
    // The badge of the header covers a series that is a pack. A season pack has one button, and else each episode has its own.
    const files = packs.series ? undefined : packs.seasons.get(season.seasonNumber);
    const pack = files && packs.packed.has(season.seasonNumber);
    return (
      <SeasonPane
        key={season.seasonNumber}
        season={season}
        mapped={moved > 0 && moved === season.episodeCount}
        expanded={expanded}
        onToggle={() => toggle(season.seasonNumber)}
        add={
          <>
            {pack && <DetailButton downloaded={{ subject: seasonName(season.seasonNumber), fileIds: [...new Set([...files.values()].flat().map((file) => file.id))] }} onDetail={onDetail} />}
            {seasonSelected(season) ? (
              <Button iconOnly variant="danger" aria-label={t('Delete {season}', { season: seasonName(season.seasonNumber) })} onClick={() => onRemoveSeason(season)}>
                <Trash2 />
              </Button>
            ) : (
              <Button iconOnly variant="ghost" aria-label={t('Add {season}', { season: seasonName(season.seasonNumber) })} onClick={() => onAddSeason(season)}>
                <Plus />
              </Button>
            )}
          </>
        }
      >
        {expanded && <LibrarySeason titleKey={title.key} season={season.seasonNumber} files={pack ? undefined : files} onDetail={onDetail} />}
      </SeasonPane>
    );
  });
}

// The seasons of a series that is not in the library come from TMDB. They show when the user opens the page, before any search.
function PreviewSeasons({ tmdbId, onAddSeason, pending }: { tmdbId: number; onAddSeason: (season: number) => void; pending: { season: number | null } | null }) {
  const { data, error, refetch: reload } = useQuery<SeriesEpisodes>({ queryKey: [`/search/tv/${tmdbId}/seasons`] });
  const [open, setOpen] = useState<Set<number> | null>(null);
  const seasons = seasonOrder((data?.seasons ?? []).filter((season) => season.episodes.length > 0));
  if (error && !data) {
    return (
      <Pane className="w-full">
        <LoadFailed onRetry={reload} />
      </Pane>
    );
  }
  if (!data) {
    return (
      <Pane className="w-full">
        <Spinner label={t('Loading episodes')} />
      </Pane>
    );
  }
  if (seasons.length === 0) {
    return (
      <Pane className="w-full">
        <EmptyState>{t('No episodes.')}</EmptyState>
      </Pane>
    );
  }
  const shown = open ?? new Set<number>();
  const toggle = (season: number) =>
    setOpen((current) => {
      const next = new Set(current ?? []);
      if (next.has(season)) next.delete(season);
      else next.add(season);
      return next;
    });
  return seasons.map((season) => {
    const expanded = shown.has(season.seasonNumber);
    return (
      <SeasonPane
        key={season.seasonNumber}
        season={season}
        expanded={expanded}
        onToggle={() => toggle(season.seasonNumber)}
        add={
          pending && pending.season === season.seasonNumber ? (
            <Button iconOnly variant="ghost" disabled aria-label={t('Loading episodes')}>
              <Spinner size="sm" label={t('Loading episodes')} />
            </Button>
          ) : (
            <Button iconOnly variant="ghost" disabled={Boolean(pending)} aria-label={t('Add {season}', { season: seasonName(season.seasonNumber) })} onClick={() => onAddSeason(season.seasonNumber)}>
              <Plus />
            </Button>
          )
        }
      >
        {expanded && <EpisodeTable rows={season.episodes} />}
      </SeasonPane>
    );
  });
}

// A badge of the header: the files of one version of a movie, or of one quality of a series.
type Download = DownloadedQuality & { key: string; fileIds: string[] };

// The facts that the header of a title shows. A title in the library and a title that is not in it both have them.
type Header = { title: string; year: number | null; overview: string; posterPath: string | null; backdropPath: string | null; rating: number | null; runtime: number | null; genres: string[]; certification: string | null; originalLanguage: string; imdbId: string | null; tvdbId: number | null; date: string | null };

// The row over the backdrop: the back button, and at the right the button that adds the title or the buttons of its actions.
// On a phone the actions are not in this row, so it has only Back and the menu. The header shows them under the scores.
function Controls({ actions, children }: { actions?: ReactNode; children?: ReactNode }) {
  const navigate = useNavigate();
  // A page that the user opens first has no page before it in the app, so Back opens the catalog.
  const first = useLocation().key === 'default';
  return (
    <div className="flex items-center justify-between gap-4">
      <Button iconOnly aria-label={t('Back')} onClick={() => (first ? void navigate('/catalog') : void navigate(-1))}>
        <ArrowLeft />
      </Button>
      {(actions || children) && (
        <Actions>
          <div className="contents max-sm:hidden">{actions}</div>
          {children}
        </Actions>
      )}
    </div>
  );
}

// A TMDB date is a day with no time zone. UTC keeps the browser from moving it to the day before.
const formatDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(getLanguage(), { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

// The original language of a title. A click on the badge asks and bans it. A click on a banned language removes the ban.
function LanguageBadge({ code }: { code: string }) {
  const { data, refetch: reload } = useQuery<SettingsResponse>({ queryKey: ['/settings'] });
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState('');
  if (!data) return null;
  const banned = data.settings.bannedLanguages;
  const isBanned = banned.includes(code);
  const name = new Intl.DisplayNames(getLanguage(), { type: 'language' }).of(code) ?? code;

  async function save(bannedLanguages: string[]) {
    setAsking(false);
    setMessage('');
    try {
      await api('/settings', { method: 'PATCH', body: { bannedLanguages } });
      await reload();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  return (
    // The row keeps the badge at its own width.
    <div className="flex">
      <Badge
        tone={isBanned ? 'danger' : 'neutral'}
        label={isBanned ? `${t('Remove')}: ${name}` : t('Ban {name}', { name })}
        onClick={() => (isBanned ? void save(banned.filter((item) => item !== code)) : setAsking(true))}
      >
        {isBanned && <Ban aria-hidden="true" />}
        <Volume2 aria-hidden="true" />
        {name}
      </Badge>
      <Modal
        open={asking}
        onOpenChange={setAsking}
        title={t('Ban {name}?', { name })}
        actions={
          <>
            <Button variant="ghost" onClick={() => setAsking(false)}>{t('Cancel')}</Button>
            <Button onClick={() => void save([...banned, code])}>{t('Ban')}</Button>
          </>
        }
      >
        <Text>{t('Content in these languages does not show.')}</Text>
      </Modal>
      {message && <Alert tone="danger">{message}</Alert>}
    </div>
  );
}

// The facts under the title: the certification, the runtime of a movie, and the genres. The runtime of a series is the
// one of its episodes, so the title does not show it.
const factsOf = (header: Header, mediaType?: string) =>
  [
    header.certification ?? '',
    mediaType === 'movie' && header.runtime ? t('{minutes} min', { minutes: header.runtime }) : '',
    header.genres.join(', '),
  ].filter(Boolean);

const tomatometer = { 'Certified Fresh': tomatometerCertified, Fresh: tomatometerPositive, Rotten: tomatometerNegative };

// The search gives no certification for the audience, so a high score stands for it.
const popcornmeter = (score: number) => (score >= 90 ? popcornmeterCertified : score >= 60 ? popcornmeterPositive : popcornmeterNegative);

const percent = (score?: number) => (score === undefined ? '--' : `${score}%`);

// A score that Rotten Tomatoes does not give, or that did not arrive, shows the empty icon.
function RottenTomatoesScores({ mediaType, tmdbId }: { mediaType: string; tmdbId: number }) {
  const { data } = useQuery<RatingsResponse>({ queryKey: [`/search/${mediaType}/${tmdbId}/ratings`] });
  const { criticsRating, criticsScore, audienceScore }: Partial<RottenTomatoesRatings> = data?.ratings ?? {};
  return (
    <>
      <Score image={criticsRating ? tomatometer[criticsRating] : tomatometerEmpty} label={t('Rotten Tomatoes critics')} size="lg">{percent(criticsScore)}</Score>
      <Score image={audienceScore === undefined ? popcornmeterEmpty : popcornmeter(audienceScore)} label={t('Rotten Tomatoes audience')} size="lg">{percent(audienceScore)}</Score>
    </>
  );
}

// The row of the poster and the texts of a title. On a narrow screen the poster is a miniature beside the title.
const heroRow = 'flex flex-wrap items-end gap-6 max-sm:grid max-sm:grid-cols-[auto_minmax(0,1fr)] max-sm:items-center max-sm:gap-x-4 max-sm:gap-y-3';

// The hero of a title has one shape for a movie and for a series. The parts below it are the ones that differ.
// The children are the extra facts of a person. A photo of a person is not a poster, so it has its own size.
function TitleHeader({ header, posterSize = 'w342', mediaType, tmdbId, subtitles, onSubtitles, downloads, onDownload, type, state, stateLabel, actions, controls, children }: { header: Header; posterSize?: 'w342' | 'h632'; mediaType?: string; tmdbId?: number; subtitles?: TitleSubtitles | null; onSubtitles?: () => void; downloads?: Download[]; onDownload?: (downloaded: Downloaded) => void; type?: string; state?: ThumbnailState; stateLabel?: string; actions?: ReactNode; controls?: ReactNode; children?: ReactNode }) {
  const facts = factsOf(header, mediaType);
  return (
    <Backdrop image={posterUrl(header.backdropPath, 'w1280') ?? ''} className="mb-8">
      {/* The image spans the window, and the controls lie over it at the top. The content keeps the width of the page. */}
      <div className={`${pageWidthContent} grid gap-4 max-sm:w-full`}>
        <Controls actions={actions}>{controls}</Controls>
        <div className={heroRow}>
          {/* The header has the title and the year, so the poster has no title and no year. */}
          <div className="max-sm:w-20">
            <Thumbnail size="lg" image={posterUrl(header.posterPath, posterSize) ?? ''} title="" noCaption type={type} state={state} stateLabel={stateLabel} />
          </div>
          {/* On a narrow screen the texts join the grid of the row: the title and the facts go beside the poster, and the rest goes under both. */}
          <div className="grid gap-3 grow basis-64 min-w-0 self-center max-sm:contents max-sm:[&>*:not(:first-child)]:col-span-2">
            <div className="grid gap-3">
              {header.date && <Text>{formatDate(header.date)}</Text>}
              <div className="flex flex-wrap items-center gap-2">
                <Text variant="title">{`${header.title}${header.year ? ` (${header.year})` : ''}`}</Text>
                {mediaType !== undefined && header.imdbId !== null && <Score image={imdbLogo} label="IMDb" href={`https://www.imdb.com/title/${header.imdbId}/`} />}
              </div>
              {(facts.length > 0 || header.originalLanguage || subtitles) && (
                <div className="flex flex-wrap items-center gap-2">
                  {facts.length > 0 && <Text>{facts.join(' | ')}</Text>}
                  {header.originalLanguage && <LanguageBadge code={header.originalLanguage} />}
                  {subtitles && <SubtitleBadge subtitles={subtitles} onClick={onSubtitles} />}
                </div>
              )}
            </div>
            {header.overview && <Text>{header.overview}</Text>}
            {mediaType !== undefined && tmdbId !== undefined && (
              <div className="flex flex-wrap items-center gap-6 max-sm:gap-4">
                <Score image={tmdbLogo} label="TMDB" href={`https://www.themoviedb.org/${mediaType === 'tv' ? 'tv' : 'movie'}/${tmdbId}`}>{header.rating?.toFixed(1)}</Score>
                <RottenTomatoesScores mediaType={mediaType} tmdbId={tmdbId} />
              </div>
            )}
            {/* On a phone the actions fill the row under the scores. On a larger screen they are in the top row. */}
            {actions && <div className="flex gap-3 sm:hidden [&>*]:grow">{actions}</div>}
            {downloads && downloads.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                {downloads.map((download) => (
                  <Badge key={download.key} onClick={onDownload ? () => onDownload({ subject: `${download.resolution}p`, fileIds: download.fileIds }) : undefined} label={onDownload ? t('Show details of {quality}', { quality: download.label }) : undefined}>
                    <Download aria-hidden="true" />
                    {`${download.label} (${formatBytes(download.sizeBytes)})`}
                  </Badge>
                ))}
              </div>
            )}
            {children && <Actions>{children}</Actions>}
          </div>
        </div>
      </div>
    </Backdrop>
  );
}

function TitleHeaderLoading() {
  return (
    <Backdrop loading className="mb-8">
      <div className={`${pageWidthContent} grid gap-4 max-sm:w-full`}>
        <Controls />
        <div className={heroRow}>
          <div className="max-sm:w-20">
            <Thumbnail size="lg" loading />
          </div>
          <div className="grid gap-3 grow basis-64 min-w-0 self-center">
            <Text variant="title" loading />
            <Text loading />
          </div>
        </div>
      </div>
    </Backdrop>
  );
}

// The cast and the recommendations come from TMDB. A section shows only when TMDB sends something for it.
function TitleExtras({ mediaType, tmdbId }: { mediaType: string; tmdbId: string }) {
  const cast = useQuery<{ cast: CastMember[] }>({ queryKey: [`/search/${mediaType}/${tmdbId}/cast`] });
  const recommendations = useQuery<{ results: SearchResult[] }>({ queryKey: [`/search/${mediaType}/${tmdbId}/recommendations`] });
  return (
    <div className={column}>
      {cast.isPending && (
        <Section title={t('Cast')}>
          <LoadingGallery size="sm" count={6} />
        </Section>
      )}
      {cast.data && cast.data.cast.length > 0 && (
        <Section title={t('Cast')}>
          <Gallery>
            {cast.data.cast.map((person) => (
              <RouterLink key={person.id} to={`/catalog/person/${person.id}`}>
                <Thumbnail size="sm" image={posterUrl(person.profilePath) ?? ''} title={person.name} year={person.character} />
              </RouterLink>
            ))}
          </Gallery>
        </Section>
      )}
      {recommendations.isPending && (
        <Section title={t('Recommendations')}>
          <LoadingGallery size="sm" count={6} />
        </Section>
      )}
      {recommendations.data && recommendations.data.results.length > 0 && (
        <Section title={t('Recommendations')}>
          <Gallery>
            {recommendations.data.results.map((result) => (
              <ResultItem key={result.tmdbId} result={result} size="sm" />
            ))}
          </Gallery>
        </Section>
      )}
    </div>
  );
}

type TorrentMethod = 'default' | 'folders';
type TorrentSelection = { titleKey: string; method: TorrentMethod; file?: File; magnet?: string; preview?: TorrentUploadPreview; path?: string; message?: string };

// A title in the library and a title that is not in it have one tree. When the user adds the title, the page changes in place and does not mount again.
function TitleView({ header, title, reload }: { header: TitleDetail | TitlePreview; title?: TitleDetail; reload: () => Promise<unknown> }) {
  const [message, setMessage] = useState('');
  const [plan, setPlan] = useState<{ request: PlanRequest; subject: string | null } | null>(null);
  const [info, setInfo] = useState<Downloaded | null>(null);
  const [adding, setAdding] = useState<{ season: number | null } | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [torrent, setTorrent] = useState<TorrentSelection | null>(null);
  const previewQueue = useRef(Promise.resolve());
  const selection = useRef<TorrentSelection | null>(null);
  const [applying, setApplying] = useState(false);
  // The title that the user added stays on the page while the job brings its facts. Its own control shows the wait.
  const [pendingAdd, setPendingAdd] = useState<{ kind: 'series'; season: number | null } | { kind: 'movie' } | null>(null);
  const queueNotice = useQueueNotice();
  const navigate = useNavigate();

  // The upgrade takes the gains that the settings have on. With none, the warning leads to them.
  async function upgrade() {
    setMessage('');
    try {
      const plan = await api<SearchPlan>('/library/search/preview', { method: 'POST', body: { kind: 'upgrades', keys: [titleKey] } });
      if (!plan.planId) throw new ApiError(409, 'nothing_to_search');
      await api('/library/search', { method: 'POST', body: { planId: plan.planId } });
      queueNotice(plan.targets);
    } catch (err) {
      if (!(err instanceof ApiError && err.message === 'upgrades_not_set_up')) return setMessage(describeError(err));
      const id = 'upgrades-not-set-up';
      alert.warn(t('Upgrades are not set up.'), undefined, {
        id, timeout: 0, action: { label: t('Open settings'), onClick: () => { alert.close(id); void navigate('/settings#upgrades'); } },
      });
    }
  }

  async function searchSubtitles() {
    setMessage('');
    try {
      await api(`/library/${titleKey}/subtitles`, { method: 'POST' });
      alert.success(t('Added to the queue'));
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  async function run(action: () => Promise<number>) {
    setMessage('');
    try {
      queueNotice(await action());
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  async function setNotify(key: string, notify: boolean) {
    setMessage('');
    try {
      await api(`/library/${key}`, { method: 'PATCH', body: { notify } });
      await reload();
    } catch (err) {
      setMessage(describeError(err));
    }
  }

  const torrentRoute = (key: string) => `/library/${key}/torrent`;
  const sendTorrent = <T,>(path: string, file: File) => upload<T>(path, file, undefined, 'application/x-bittorrent');
  const sendMagnet = <T,>(path: string, magnet: string) => api<T>(path, { method: 'POST', body: { magnet } });
  function selectTorrent(titleKey: string, method: TorrentMethod, file?: File, magnet?: string) {
    const request = { titleKey, file, magnet, method };
    selection.current = request;
    setTorrent(request);
    if (!series || (!file && !magnet)) return;
    // The server replaces the previous preview for this torrent. Send these requests in order.
    previewQueue.current = previewQueue.current.then(async () => {
      if (selection.current !== request) return;
      try {
        const path = `${torrentRoute(titleKey)}${method === 'folders' ? '?method=folders' : ''}`;
        const preview = file ? await sendTorrent<TorrentUploadPreview>(path, file) : await sendMagnet<TorrentUploadPreview>(path, magnet!);
        setTorrent((current) => current === request ? { ...request, preview } : current);
      } catch (error) {
        setTorrent((current) => current === request ? { ...request, message: torrentError(error) } : current);
      }
    });
  }

  function closeTorrent() {
    selection.current = null;
    setTorrent(null);
  }

  async function applyTorrent(review: TorrentSelection) {
    const { titleKey, file, magnet, preview, path } = review;
    if ((!file && !magnet) || (series && !preview) || (!series && preview && !path)) return;
    const request = { ...review, message: undefined };
    setApplying(true);
    selection.current = request;
    setTorrent(request);
    try {
      const files = series ? preview?.files : [{ path: path!, episodes: [] }];
      const result = preview
        ? await api<{ targets: number }>(`${torrentRoute(titleKey)}/apply`, { method: 'POST', body: { hash: preview.hash, version: preview.version, files } })
        : file ? await sendTorrent<{ targets: number } | TorrentUploadPreview>(torrentRoute(titleKey), file) : await sendMagnet<{ targets: number } | TorrentUploadPreview>(torrentRoute(titleKey), magnet!);
      if ('version' in result) return setTorrent((current) => current === request ? { ...request, preview: result } : current);
      if (selection.current === request) closeTorrent();
      if (!title) void reload();
      queueNotice(result.targets);
    } catch (error) {
      // A movie goes back to the first stage, where the input shows the error.
      const back = series ? request : { ...request, preview: undefined, path: undefined };
      setTorrent((current) => current === request ? { ...back, message: torrentError(error) } : current);
    } finally {
      setApplying(false);
    }
  }

  // The modal closes after the page shows the title in the library.
  async function added() {
    await reload();
    setAdding(null);
  }

  // A series asks which seasons to download first, so it adds with a modal. The notice waits for the alerts of the
  // app to come back when the modal closes.
  async function addedSeries(season: number | null) {
    queueNotice(1);
    setPendingAdd({ kind: 'series', season });
    await added();
  }

  // A series with one season has nothing to choose, so it adds at once.
  async function addOneSeason(season: number) {
    askNotifications();
    setMessage('');
    setPendingAdd({ kind: 'series', season });
    try {
      await api('/library', { method: 'POST', body: seriesBody(header, [season]) });
      await addedSeries(season);
    } catch (err) {
      setPendingAdd(null);
      setMessage(describeError(err));
    }
  }

  function startAdd(season: number | null) {
    if (oneSeason === null) setAdding({ season });
    else void addOneSeason(oneSeason);
  }

  // A movie adds without the modal, and its Add waits for the facts that the queue job brings.
  async function addedMovie() {
    setPendingAdd({ kind: 'movie' });
    await added();
  }

  // A season that is not selected is added from the page of the series. Its override makes it monitored, and its
  // search starts at once, like the search of a season in the queue.
  async function addSeason(titleKey: string, { seasonNumber: season, numberingRevision }: SeasonRow) {
    await api(`/library/${titleKey}/seasons/${season}`, { method: 'PATCH', body: { override: 'monitored', numberingRevision } });
    return search({ titleKey, season, numberingRevision });
  }

  const series = header.mediaType === 'tv';
  const titleKey = title?.key ?? `${header.mediaType}:${header.tmdbId}`;
  const fileList = useQuery<{ files: FileRow[] }>({ queryKey: [`/library/${titleKey}/files`], enabled: title !== undefined });
  useLive('library.changed', () => { if (title) void fileList.refetch(); });
  const files = (fileList.data?.files ?? []).filter((file) => !file.missing);
  const packs = title && series ? packsOf(title, files) : undefined;
  // A movie has one badge for each version. A series has a badge for each quality only when it is a pack.
  const downloads: Download[] = !title ? [] : !packs
    ? files.flatMap((file) => (file.quality === null ? [] : [{ key: file.id, label: file.quality, resolution: file.resolution!, sizeBytes: file.sizeBytes, fileIds: [file.id] }])).sort((a, b) => b.resolution - a.resolution)
    : !packs.series ? [] : title.downloadedQualities.map((quality) => ({ ...quality, key: quality.label, fileIds: files.filter((file) => file.quality === quality.label).map((file) => file.id) }));
  // The bookmark of the poster names the type of the title and its state, as the poster of the catalog does.
  const state = posterState(title ?? header);
  // The seasons of a series that is not in the library decide whether the Add needs the modal.
  const seasons = useQuery<SeriesEpisodes>({ queryKey: [`/search/tv/${header.tmdbId}/seasons`], enabled: series && !title });
  const seasonList = seasonOrder((seasons.data?.seasons ?? []).filter((season) => season.episodes.length > 0));
  // A series with one season has nothing to choose, so the Add adds it at once.
  const oneSeason = !title && seasonList.length === 1 ? seasonList[0]!.seasonNumber : null;
  // Search looks for what is missing, and Upgrade replaces a file that the library has. A series that lacks some episodes can need both.
  const hasFile = title ? (series ? (title.counts?.available ?? 0) > 0 : title.availability === 'available') : false;
  const profiles = useQuery<SubtitlesResponse>({ queryKey: ['/subtitles'], enabled: title !== undefined }).data?.profiles;
  const defaultProfiles = useQuery<SettingsResponse>({ queryKey: ['/settings'] }).data?.settings.subtitles.defaultProfiles;
  const hasProfile = !!(title && (title.languageProfile ?? defaultProfiles?.[title.mediaType]));
  // A title that was searched has a target in the queue, so it has no Search of its own.
  const searched = title !== undefined && title.queueStatus !== null && title.queueStatus !== 'available';
  // The facts of a title that was just added arrive after the add. The page keeps its content, and the control that
  // started the add shows the wait.
  const addLoading = pendingAdd !== null && (title === undefined || (pendingAdd.kind === 'movie' ? title.metaLoadedAt === null : title.episodesLoadedAt === null));
  // The wait ends when the facts arrive. The state goes so a later removal does not show it again.
  useEffect(() => {
    if (!addLoading) setPendingAdd(null);
  }, [addLoading]);
  useEffect(() => () => { selection.current = null; }, []);

  return (
    <>
      <TitleHeader
        header={header}
        mediaType={header.mediaType}
        tmdbId={header.tmdbId}
        type={contentType(header.mediaType, header.seriesType)}
        state={state?.state}
        stateLabel={state?.label}
        subtitles={title?.subtitles}
        onSubtitles={files.length ? () => setInfo({ subject: header.title, fileIds: files.map((file) => file.id), defaultTab: 'subtitles' }) : undefined}
        downloads={downloads}
        onDownload={title ? setInfo : undefined}
        actions={
          pendingAdd && addLoading && (pendingAdd.kind === 'movie' || pendingAdd.season === null || oneSeason !== null) ? (
            <Button pending>{t('Add')}</Button>
          ) : title ? (
            <>
              {title.availability !== 'available' && !searched && (
                <div className="grid" title={title.availability === 'waiting' ? (series ? t('Not aired') : availabilityLabel.waiting) : undefined}>
                  <Button disabled={title.availability === 'waiting'} onClick={() => void run(() => search({ titleKey: title.key }))}>
                    {t('Search')}
                  </Button>
                </div>
              )}
              <Button iconOnly aria-label={t('Notify')} aria-pressed={title.notify} onClick={() => void setNotify(title.key, !title.notify)}>
                {title.notify ? <BellRing /> : <BellOff />}
              </Button>
              <Button variant="danger" onClick={() => setPlan({ request: { action: 'remove', keys: [title.key] }, subject: title.title })}>
                {t('Delete')}
              </Button>
            </>
          ) : series ? (
            <Button onClick={() => startAdd(null)}>{t('Add')}</Button>
          ) : (
            <AddMovie result={header} onAdded={addedMovie} />
          )
        }
        controls={
          <ActionMenu label={t('More actions')} items={[
            { label: t('Upgrade'), disabled: !hasFile, onClick: () => void upgrade() },
            { label: t('Search subtitle'), disabled: !hasFile || !hasProfile, onClick: () => void searchSubtitles() },
            { label: t('Upload torrent'), onClick: () => { setMessage(''); selectTorrent(titleKey, 'default'); } },
            { label: t('Attach download'), onClick: () => setAttaching(true) },
            ...(title && profiles?.length ? [{ label: t('Subtitles'), onClick: () => setChoosing(true) }] : []),
          ]} />
        }
      />
      {choosing && title && profiles?.length ? <LanguageProfileDialog title={title} profiles={profiles} onSaved={reload} onClose={() => setChoosing(false)} /> : null}
      {message && <Alert tone="danger">{message}</Alert>}
      {torrent && titleKey === torrent.titleKey && (
        <TorrentDialog
          series={series} file={torrent.file} magnet={torrent.magnet} method={torrent.method} preview={torrent.preview} path={torrent.path} applying={applying} message={torrent.message}
          onFile={(file) => selectTorrent(torrent.titleKey, torrent.method, file)}
          onMagnet={(magnet) => selectTorrent(torrent.titleKey, torrent.method, undefined, magnet)}
          onMethod={(method) => selectTorrent(torrent.titleKey, method, torrent.file, torrent.magnet)}
          onClose={closeTorrent}
          onChange={(preview) => setTorrent({ ...torrent, preview })}
          onPath={(path) => setTorrent({ ...torrent, path })}
          onApply={() => void applyTorrent(torrent)}
        />
      )}
      <PlanDialog request={plan?.request ?? null} subject={plan?.subject} onClose={() => setPlan(null)} onDone={() => void reload()} />
      {title && info !== null && <FileInfoDialog titleKey={title.key} {...info} onClose={() => setInfo(null)} />}
      <AttachDownloadDialog titleKey={titleKey} label={header.title} canAttachFolder={!!title} isOpen={attaching} onClose={() => setAttaching(false)} onAttached={() => { if (!title) void reload(); }} />
      {series && (
        <>
          <div className={`${pageWidth} grid gap-6`}>
            {title && !addLoading ? <Seasons title={title} packs={packs!} onDetail={setInfo} onAddSeason={(season) => void run(() => addSeason(title.key, season))} onRemoveSeason={({ seasonNumber: season, numberingRevision }) => setPlan({ request: { action: 'remove', keys: [title.key], season, numberingRevision }, subject: seasonName(season) })} /> : <PreviewSeasons tmdbId={header.tmdbId} onAddSeason={startAdd} pending={addLoading && pendingAdd?.kind === 'series' ? pendingAdd : null} />}
          </div>
        </>
      )}
      {!title && series && adding && <AddSeries result={header} season={adding.season} onClose={() => setAdding(null)} onAdded={() => addedSeries(adding.season)} />}
      <TitleExtras mediaType={header.mediaType} tmdbId={String(header.tmdbId)} />
    </>
  );
}

function torrentError(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.message) {
      case 'invalid_torrent': return t('Select a valid torrent file.');
      case 'invalid_magnet': return t('Paste a valid magnet link.');
      case 'magnet_unavailable': return t('The download client cannot read the magnet link.');
      case 'nothing_to_import': return t('The torrent has no file that Ladarr can import for this title.');
      case 'preview_changed': return t('Open the torrent file again.');
      case 'torrent_in_use': return t('A download already uses this torrent or target.');
      case 'client_missing': return t('No download client configured');
      case 'client_unreachable': return t('The download client does not answer.');
      case 'client_rejected': return t('The download client rejects the login.');
    }
  }
  return describeError(error);
}

function TorrentDialog({ series, file, magnet, method, preview, path, applying, message, onFile, onMagnet, onMethod, onClose, onChange, onPath, onApply }: {
  series: boolean; file?: File; magnet?: string; method: TorrentMethod; preview?: TorrentUploadPreview; path?: string; applying: boolean; message?: string;
  onFile: (file: File) => void; onMagnet: (magnet: string) => void; onMethod: (method: TorrentMethod) => void; onClose: () => void;
  onChange: (preview: TorrentUploadPreview) => void; onPath: (path: string) => void; onApply: () => void;
}) {
  const keyOf = ({ season, number }: { season: number; number: number }) => `${season}:${number}`;
  const options = (preview?.catalog ?? []).map((episode) => ({
    value: keyOf(episode),
    label: `S${String(episode.season).padStart(2, '0')}E${String(episode.number).padStart(2, '0')}${episode.name ? ` · ${episode.name}` : ''}`,
  }));
  const byKey = new Map(options.map(({ value, label }) => [value, label]));
  const assigned = preview?.files.flatMap(({ episodes }) => episodes.map(keyOf)) ?? [];
  // A movie with several videos shows the files of the torrent, and the user chooses the file of the movie.
  const choosing = !series && preview;
  const contents = preview?.contents ?? [];
  const root = contents[0]?.path.split('/')[0];
  const name = root && contents.every(({ path }) => path.startsWith(`${root}/`)) ? root : '';
  return (
    <Modal open title={choosing ? t('Choose the file') : t('Upload torrent')} width={series ? 'lg' : 'md'} onOpenChange={(open) => { if (!open && !applying) onClose(); }} startActions={
      !choosing && magnet === undefined && <Button variant="link" disabled={applying} onClick={() => onMagnet('')}><Magnet />{t('Magnet')}</Button>
    } actions={
      <>
        <Button variant="ghost" disabled={applying} onClick={onClose}>{t('Cancel')}</Button>
        <Button pending={applying} disabled={series ? !preview || !assigned.length || new Set(assigned).size !== assigned.length : choosing ? !path : !file && !magnet} onClick={onApply}>
          {series || choosing ? t('Import') : t('Continue')}
        </Button>
      </>
    }>
      {!choosing && (magnet === undefined
        ? <DropFileField label={t('Torrent file')} placeholder={t('Drop or choose a file')} accept=".torrent,application/x-bittorrent" value={file?.name} disabled={applying} error={message} width="full" onFile={onFile} />
        : <Textarea label={t('Magnet link')} value={magnet} disabled={applying} error={message} width="full" onValueChange={(value) => onMagnet(value)} />)}
      {choosing && <Tree aria-label={t('Files in the torrent')} items={torrentTree(name, contents, preview.files.map((file) => file.path))} selected={path} onSelect={(key) => { if (!applying) onPath(key); }} />}
      {series && <Dropdown label={t('Mapping method')} value={method} disabled={applying} options={[
        { value: 'default', label: t('Default') },
        { value: 'folders', label: t('Numeric bulk mapping by folder') },
      ]} onValueChange={(value) => { if ((value === 'default' || value === 'folders') && value !== method) onMethod(value); }} />}
      {series && preview ? <div className="grid gap-2">
        {preview.files.map((file) => {
          const selected = file.episodes.map(keyOf);
          return <MultiSelect key={file.path} label={file.path} value={selected} options={options} disabled={applying} width="full"
            valueText={() => selected.map((id) => byKey.get(id)).join(', ') || t('Unassigned')}
            onValueChange={(next) => {
              const episodes = next.map((value) => {
                const [season, number] = value.split(':').map(Number);
                return { season: season!, number: number! };
              });
              onChange({ ...preview, files: preview.files.map((other) => other === file ? { ...file, episodes } : other) });
            }}
          />;
        })}
      </div> : series && (file || magnet) && !message && <Spinner label={t('Loading')} />}
    </Modal>
  );
}

// The seasons of a series that is not in the library, with a checkbox for each one. The checkbox of the first column
// selects all of them.
function SeasonChoice({ tmdbId, chosen, onChange }: { tmdbId: number; chosen: Set<number>; onChange: (next: Set<number>) => void }) {
  const { data, error, refetch: reload } = useQuery<SeriesEpisodes>({ queryKey: [`/search/tv/${tmdbId}/seasons`] });
  if (error && !data) return <LoadFailed onRetry={reload} />;
  if (!data) return <Spinner label={t('Loading episodes')} />;
  const seasons = seasonOrder(data.seasons.filter((season) => season.episodes.length > 0));
  if (seasons.length === 0) return <EmptyState>{t('No episodes.')}</EmptyState>;
  const all = seasons.every((season) => chosen.has(season.seasonNumber));
  const chooseAll = (
    <Checkbox
      label={t('All seasons')}
      checked={all}
      onCheckedChange={(on) => onChange(on ? new Set(seasons.map((season) => season.seasonNumber)) : new Set())}
    />
  );
  const choose = (season: number, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(season);
    else next.delete(season);
    onChange(next);
  };
  return (
    <Table
      aria-label={t('Seasons')}
      columns={[{ label: chooseAll }, { label: t('# of episodes') }]}
      rows={seasons.map((season) => ({
        key: String(season.seasonNumber),
        cells: [
          <Checkbox
            label={seasonName(season.seasonNumber)}
            checked={chosen.has(season.seasonNumber)}
            onCheckedChange={(on) => choose(season.seasonNumber, on)}
          />,
          season.episodes.length,
        ],
      }))}
    />
  );
}

// The title of the add modal says the type of title that the user adds.
const addTitle = (result: Pick<TitlePreview, 'mediaType' | 'seriesType'>) =>
  result.mediaType === 'movie' ? t('Add new movie') : result.seriesType === 'anime' ? t('Add new anime') : t('Add new series');

// Add on a movie that is not in the library adds it with the defaults of Settings, and the search starts at once.
function AddMovie({ result, onAdded }: { result: Pick<TitlePreview, 'mediaType' | 'tmdbId' | 'title' | 'year' | 'posterPath'>; onAdded: () => Promise<unknown> }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const queueNotice = useQueueNotice();

  async function add() {
    setPending(true);
    setError('');
    try {
      const summary = { title: result.title, year: result.year, posterPath: result.posterPath };
      await api('/library', { method: 'POST', body: { mediaType: result.mediaType, tmdbId: result.tmdbId, add: 'all', summary } });
      queueNotice(1);
      await onAdded();
    } catch (err) {
      setError(describeError(err));
      setPending(false);
    }
  }

  return (
    <>
      {error && <Alert tone="danger">{error}</Alert>}
      <Button pending={pending} onClick={() => void add()}>
        {t('Add')}
      </Button>
    </>
  );
}

// The body of the add of a series: each season that the user chose is monitored, and the ones that air later follow the setting.
const seriesBody = (result: Pick<TitlePreview, 'mediaType' | 'tmdbId' | 'title' | 'year' | 'posterPath'>, seasons: number[]) => ({
  mediaType: result.mediaType,
  tmdbId: result.tmdbId,
  add: 'future',
  summary: { title: result.title, year: result.year, posterPath: result.posterPath },
  ...(seasons.length ? { seasonOverrides: Object.fromEntries(seasons.map((choice) => [choice, 'monitored'])) } : {}),
});

// Add on a series asks which seasons to download first; with no season, the ones that air later are monitored. The
// season that a season pane started stays chosen.
function AddSeries({ result, season, onClose, onAdded }: { result: Pick<TitlePreview, 'mediaType' | 'tmdbId' | 'seriesType' | 'title' | 'year' | 'posterPath'>; season: number | null; onClose: () => void; onAdded: () => Promise<unknown> }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [chosen, setChosen] = useState<Set<number>>(() => new Set(season === null ? [] : [season]));

  async function add() {
    askNotifications();
    setPending(true);
    setError('');
    try {
      await api('/library', { method: 'POST', body: seriesBody(result, [...chosen]) });
      await onAdded();
    } catch (err) {
      setError(describeError(err));
      setPending(false);
    }
  }

  function close() {
    // The add in flight must end first.
    if (!pending) onClose();
  }

  return (
    <Modal open onOpenChange={(next) => !next && close()} title={addTitle(result)}>
      <SeasonChoice tmdbId={result.tmdbId} chosen={chosen} onChange={setChosen} />
      {error && <Alert tone="danger">{error}</Alert>}
      <ModalActions>
        <Button variant="ghost" autoFocus onClick={close}>
          {t('Cancel')}
        </Button>
        <Button pending={pending} onClick={() => void add()}>
          {t('Add')}
        </Button>
      </ModalActions>
    </Modal>
  );
}

// One page for every title. A title that is not in the library shows the same header and the same extras, and a button that adds it.
function TitlePage() {
  const { mediaType = '', tmdbId = '' } = useParams();
  const library = useQuery<{ title: TitleDetail }>({ queryKey: [`/library/${mediaType}:${tmdbId}`] });
  const missing = library.error?.message === 'not_found';
  const preview = useQuery<{ title: TitlePreview }>({ queryKey: [`/search/${mediaType}/${tmdbId}`], enabled: missing });
  useLive('library.changed', () => void library.refetch());
  useLive('queue.changed', () => void library.refetch());

  // After a removal the read of the title fails, and the old data stays. The page then shows the title that is not in the catalog.
  const title = library.data && !missing ? library.data.title : undefined;
  // A title that entered the queue first has a summary. The preview holds the full facts, and the add keeps it cached.
  const header = (title && title.metaLoadedAt !== null ? title : undefined) ?? preview.data?.title ?? title;
  if (header) return <TitleView key={`${mediaType}:${tmdbId}`} header={header} title={title} reload={() => library.refetch()} />;
  const failed = missing ? preview.error : library.error;
  if (failed) {
    return (
      <Pane className={pageWidth}>
        {failed.message === 'not_found' ? <EmptyState>{t('No title matches.')}</EmptyState> : <LoadFailed onRetry={() => void (missing ? preview.refetch() : library.refetch())} />}
      </Pane>
    );
  }
  return <TitleHeaderLoading />;
}

// The movies and the series of an actor. Each one opens its page, in the catalog or not.
function PersonPage() {
  const { personId } = useParams();
  const { data, error, refetch } = useQuery<PersonCredits>({ queryKey: [`/search/person/${personId}`] });

  if (error && !data) {
    return (
      <Pane className={pageWidth}>
        {error.message === 'not_found' ? <EmptyState>{t('No person matches.')}</EmptyState> : <LoadFailed onRetry={() => void refetch()} />}
      </Pane>
    );
  }
  return (
    <>
      {data ? (
        <TitleHeader
          header={{ title: data.person.name, year: null, overview: data.person.alsoKnownAs.length > 0 ? t('Also known as: {names}', { names: data.person.alsoKnownAs.join(', ') }) : '', posterPath: data.person.profilePath, backdropPath: null, rating: null, runtime: null, genres: [], certification: null, originalLanguage: '', imdbId: null, tvdbId: null, date: null }}
          posterSize="h632"
        >
          {data.person.popularity !== null && <Badge>{t('Popularity {value}', { value: data.person.popularity.toFixed(1) })}</Badge>}
        </TitleHeader>
      ) : (
        <TitleHeaderLoading />
      )}
      <div className={column}>
        {!data ? (
          <div className="grid min-h-96 place-items-center">
            <Spinner size="lg" label={t('Loading')} />
          </div>
        ) : data.credits.length === 0 ? (
          <EmptyState>{t('No movies or series.')}</EmptyState>
        ) : (
          <Gallery>
            {data.credits.map((result) => (
              <ResultItem key={`${result.mediaType}:${result.tmdbId}`} result={result} size="sm" />
            ))}
          </Gallery>
        )}
      </div>
    </>
  );
}

export function Library() {
  return (
    <Routes>
      <Route path="folders" element={<UntitledFolders />} />
      <Route path="person/:personId" element={<PersonPage />} />
      <Route path=":mediaType/:tmdbId" element={<TitlePage />} />
    </Routes>
  );
}

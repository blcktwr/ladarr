import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';
import { episode, movie, title } from './test-fixtures.ts';
import { MIB, startPipeline, until, type FakeItem } from './test-pipeline.ts';
import type { MediaFile, ProbeRaw, Title } from '../../src/types.ts';

// One audio language of a release or of a file: the name in MediaInfo, and the code and the track title in ffprobe.
const LANGUAGES = {
  en: { mediainfo: 'English', code: 'eng', title: 'English' },
  es: { mediainfo: 'Spanish', code: 'spa', title: 'Spanish' },
  'es-419': { mediainfo: 'Spanish (Latin America)', code: 'spa', title: 'Latino' },
  'es-es': { mediainfo: 'Spanish (ES)', code: 'spa', title: 'Castellano' },
  ja: { mediainfo: 'Japanese', code: 'jpn', title: 'Japanese' },
  fr: { mediainfo: 'French (FR)', code: 'fre', title: 'French' },
};
export type Info = { audio?: (keyof typeof LANGUAGES)[]; channels?: number; hdr?: boolean };

const line = (name: string, value: string) => `${name.padEnd(41)}: ${value}`;

// The Torznab description of the indexer: the genres, and then the MediaInfo text of the release.
export const description = ({ audio = ['en'], channels = 6, hdr = false }: Info = {}) => [
  'Action, Drama',
  'General', line('Format', 'Matroska'), '',
  'Video', line('Format', 'HEVC'),
  ...(hdr ? [line('HDR format', 'Dolby Vision, Version 1.0, Profile 8.1, dvhe.08.06, BL+RPU, HDR10 compatible')] : []),
  line('Transfer characteristics', hdr ? 'PQ' : 'BT.709'), '',
  ...audio.flatMap((language, index) => [`Audio #${index + 1}`, line('Format', 'E-AC-3'), line('Channel(s)', `${channels} channels`), line('Language', LANGUAGES[language].mediainfo), '']),
].join('\n');

// What ffprobe prints for a file.
export const probeData = ({ audio = ['en'], channels = 6, hdr = false }: Info = {}): ProbeRaw => ({
  format: { duration: '2700.0', format_name: 'matroska,webm' },
  streams: [
    { codec_type: 'video', codec_name: 'hevc', color_transfer: hdr ? 'smpte2084' : 'bt709' },
    ...audio.map((language) => ({ codec_type: 'audio', codec_name: 'eac3', channels, tags: { language: LANGUAGES[language].code, title: LANGUAGES[language].title } })),
  ],
}) as ProbeRaw;

export const ALL_OFF = { quality: false, audio: false, repack: false, hdr: false, channels: false, pack: false };
export const ALL_ON = { quality: true, audio: true, repack: true, hdr: true, channels: true, pack: true };
export type AutoUpgrade = typeof ALL_OFF;

// A pipeline whose finder reads the library files from `probes`, keyed by absolute path.
export async function startLibrary(settings: Partial<AutoUpgrade> = {}, options: Parameters<typeof startPipeline>[0] = {}) {
  const probes = new Map<string, ProbeRaw | 'unreadable' | 'skipped'>();
  const probed: string[] = [];
  const pipe = await startPipeline({
    ...options,
    fileProbe: async (path) => {
      probed.push(path);
      const found = probes.get(path) ?? 'unreadable';
      return typeof found === 'string' ? { error: found } : { data: found };
    },
  });
  const autoUpgrade: AutoUpgrade = { ...ALL_OFF, ...settings };
  Object.assign(pipe.db.data.settings, { autoUpgrade });
  return { pipe, probes, probed, autoUpgrade };
}
export type Library = Awaited<ReturnType<typeof startLibrary>>;

export type FileSpec = {
  media?: Info;
  source?: MediaFile['source'];
  resolution?: number;
  // The name of the release that gave the file. `null` is a file that no download gave.
  release?: string | null;
  path?: string;
};

function addFile(library: Library, owner: Title, id: string, spec: FileSpec, fallback: { path: string; release: string; hash: string; episodes: MediaFile['episodes'] }) {
  const path = spec.path ?? fallback.path;
  const name = spec.release === undefined ? fallback.release : spec.release;
  const absolute = join(owner.mediaType === 'movie' ? library.pipe.folders.movies : library.pipe.folders.tv, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `old-${id}`);
  const file: MediaFile = {
    id, titleKey: owner.key, path, sizeBytes: `old-${id}`.length, mtimeMs: 1, episodes: fallback.episodes, missing: false, addedAt: 1,
    source: spec.source ?? 'webdl', resolution: spec.resolution ?? 1080,
    download: name === null ? null : { clientId: 'client-1', hash: fallback.hash, name, external: false },
  };
  library.pipe.db.data.files[id] = file;
  library.probes.set(absolute, probeData(spec.media));
  return { file, absolute };
}

// A movie with a library file.
export function addMovie(library: Library, spec: FileSpec = {}, extra: Partial<Title> = {}) {
  const item = movie({ rootId: 'movie', fileId: 'f-movie', ...extra });
  library.pipe.db.data.titles[item.key] = item;
  const added = addFile(library, item, item.fileId!, spec, {
    path: `${item.meta.title} (${item.meta.year})/${item.meta.title} (${item.meta.year}).mkv`,
    release: 'Movie.Name.2019.1080p.WEB-DL.x264-OLD',
    hash: 'a'.repeat(40),
    episodes: [],
  });
  return { title: item, ...added };
}

export const PACK_NAME = 'Show.Name.S01.1080p.WEB-DL-OLDPACK';

// A series with one library file for each episode. A `single` file came from a torrent of that episode only. A `pack`
// file came from the season pack of the library. A `manual` file has no download record.
export function addSeries(library: Library, specs: (FileSpec & { from?: 'single' | 'pack' | 'manual' })[] = [{}]) {
  const series = title({ rootId: 'tv', episodes: specs.map((_, index) => episode(1, index + 1, `2020-01-0${index + 1}`, { fileId: `f-e${index + 1}` })) });
  library.pipe.db.data.titles[series.key] = series;
  const files = specs.map(({ from = 'single', ...spec }, index) => {
    const number = index + 1;
    return addFile(library, series, `f-e${number}`, from === 'manual' ? { ...spec, release: null } : spec, {
      path: `Show Name (2020)/Season 01/Show Name - S01E0${number}.mkv`,
      release: from === 'pack' ? PACK_NAME : `Show.Name.S01E0${number}.1080p.WEB-DL-OLD`,
      hash: from === 'pack' ? 'b'.repeat(40) : String(number).repeat(40),
      episodes: [{ season: 1, number }],
    });
  });
  return { title: series, files };
}

// A release of the feed, with a size that fits its kind.
export function offer(name: string, media: Info = {}, extra: Partial<FakeItem> = {}): FakeItem {
  const pack = /\.S01\./.test(name);
  const size = pack ? 3 * 60 * 45 * MIB : /\.S01E\d\d/.test(name) ? 60 * 45 * MIB : 100 * 120 * MIB;
  return { title: name, size, description: description(media), ...(pack ? { files: [1, 2, 3].map((number) => `Show.Name.S01E0${number}.mkv`) } : {}), ...extra };
}

// The pipeline has handlers for these jobs. The other jobs of an import stay waiting.
const RUNNABLE = new Set(['queue.search', 'queue.send', 'queue.grab', 'queue.retry', 'import.run']);

export const jobsIdle = async (library: Pick<Library, 'pipe'>) => {
  let quiet = 0;
  await until(() => {
    const busy = Object.values(library.pipe.db.data.jobs).some((job) => RUNNABLE.has(job.type) && (job.state === 'running' || (job.state === 'waiting' && job.runAt <= Date.now())));
    quiet = busy ? 0 : quiet + 1;
    return quiet >= 5;
  });
};

// One RSS sync with these releases in the feed, and the work that it starts.
export async function sync(library: Library, ...items: FakeItem[]) {
  library.pipe.tracker.state.items = items;
  // The RSS interval of each indexer passed since the sync before.
  for (const indexer of Object.values(library.pipe.db.data.indexers)) delete indexer.rssAt;
  await library.pipe.finder.rss(AbortSignal.timeout(5_000));
  await jobsIdle(library);
}

// The titles of the torrent files that ladarr fetched.
export const fetched = (library: Library) => library.pipe.tracker.state.downloads;

// The sync of `items` fetches `winner` only, and gives it to the client.
export async function takes(library: Library, winner: FakeItem, ...others: FakeItem[]) {
  await sync(library, ...others, winner);
  expect(fetched(library)).toEqual([winner.title]);
  expect(library.pipe.qbit.torrents.size).toBe(1);
}

// The sync takes nothing from `loser`. The control release then shows that the library and the settings work.
export async function refuses(library: Library, loser: FakeItem, control: FakeItem) {
  await sync(library, loser);
  expect(fetched(library)).toEqual([]);
  await takes(library, control);
}

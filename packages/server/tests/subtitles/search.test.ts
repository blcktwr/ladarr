import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { closeLog, logToFile } from '../../src/core/log.ts';
import { subtitlesSearchHandler, subtitlesSearchJob } from '../../src/jobs/subtitles-search.ts';
import { QuotaError } from '../../src/subtitles/providers/index.ts';
import type { Db, Handler, MediaFile } from '../../src/types.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { addSyncTools, fakeProvider, fakeTools, osHash, RELEASE, srt, tree, videoBytes, type FakeProvider } from '../helpers/test-subtitles.ts';

// The fake timers do not reach node:timers/promises, so the interval test gives its `sleep` the fake clock.
vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

const MOVIE = 'Movie Name (2019)/Movie Name (2019).mkv';
const SUB = 'Movie Name (2019)/Movie Name (2019).es.srt';
const EPISODE = 'Show Name (2020)/Season 01/Show Name - S01E02 - Episode 2.mkv';
const EPISODE_SUB = 'Show Name (2020)/Season 01/Show Name - S01E02 - Episode 2.es.srt';
const PACK = 'Show.Name.S01.1080p.WEB-DL.DDP5.1-GRP';
// The same video as RELEASE from another release group, so it ranks after it.
const OTHER = 'Movie.Name.2019.1080p.BluRay.x264-OTHER';

const VIDEO = { codec_type: 'video', codec_name: 'h264' };
const AUDIO = { codec_type: 'audio', tags: { language: 'eng' } };
const subtitleTrack = (language: string, forced = 0) => ({ codec_type: 'subtitle', codec_name: 'subrip', tags: { language }, disposition: { forced } });

let dir: string;
let movies: string;
let series: string;
let tools: ReturnType<typeof fakeTools>;
let db: Db;
let events: ReturnType<typeof createEvents>;

const setStreams = (streams: unknown[]) => writeFileSync(join(tools.dir, 'streams.json'), JSON.stringify({ streams, format: { duration: '6000', format_name: 'matroska' } }));

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-subtitles-')));
  movies = join(dir, 'movies');
  series = join(dir, 'tv');
  mkdirSync(movies);
  mkdirSync(series);
  tools = fakeTools();
  tools.add('ffprobe', `cat '${join(tools.dir, 'streams.json')}'`);
  addSyncTools(tools);
  setStreams([VIDEO, AUDIO]);
  db = await open('unused.json');
  db.data.roots = {
    movie: { id: 'movie', path: movies, mediaType: 'movie', dev: statSync(movies).dev },
    tv: { id: 'tv', path: series, mediaType: 'tv', dev: statSync(series).dev },
  };
  db.data.languageProfiles = {
    es: { id: 'es', name: 'Spanish', languages: ['es'] },
    both: { id: 'both', name: 'Spanish and English', languages: ['es', 'en'] },
    fr: { id: 'fr', name: 'French', languages: ['fr'] },
    ru: { id: 'ru', name: 'Russian', languages: ['ru'] },
  };
  Object.assign(db.data.settings.subtitles, { sync: 'alass', utf8: true, defaultProfiles: { movie: 'es', tv: 'es' } });
  events = createEvents();
  vi.spyOn(events, 'publish');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await closeLog();
  tools.remove();
  rmSync(dir, { recursive: true, force: true });
});

function addFile(root: string, record: Omit<MediaFile, 'sizeBytes' | 'mtimeMs'>, bytes: Buffer) {
  const video = join(root, record.path);
  mkdirSync(dirname(video), { recursive: true });
  writeFileSync(video, bytes);
  const { size, mtimeMs } = statSync(video);
  db.data.files[record.id] = { ...record, sizeBytes: size, mtimeMs };
  return db.data.files[record.id]!;
}

function addMovie(extra: Partial<MediaFile> = {}, bytes = videoBytes()) {
  db.data.titles['movie:2'] = movie({ rootId: 'movie', folder: 'Movie Name (2019)', fileId: 'film', meta: { ...movie().meta, imdbId: 'tt0000002' } });
  const download = { clientId: 'c', hash: 'h', external: false, name: RELEASE, file: `${RELEASE}.mkv` };
  return addFile(movies, { id: 'film', titleKey: 'movie:2', path: MOVIE, episodes: [], missing: false, addedAt: 0, subtitlesPending: true, download, ...extra }, bytes);
}

function addEpisode() {
  db.data.titles['tv:1'] = title({ rootId: 'tv', folder: 'Show Name (2020)', episodes: [episode(1, 2, '2020-01-02', { fileId: 'ep' })] });
  const download = { clientId: 'c', hash: 'h', external: false, name: PACK, file: 'Show.Name.S01E02.mkv' };
  return addFile(series, { id: 'ep', titleKey: 'tv:1', path: EPISODE, episodes: [{ season: 1, number: 2 }], missing: false, addedAt: 0, subtitlesPending: true, download }, videoBytes());
}

// Makes the search handler with these providers, in this order.
function use(...providers: FakeProvider[]) {
  db.data.subtitleProviders = Object.fromEntries(providers.map((provider) => [provider.id, {}]));
  return subtitlesSearchHandler({ events, providers });
}

async function search(handler: Handler, fileId = 'film') {
  const job = enqueue(subtitlesSearchJob(fileId));
  await handler.run(structuredClone(job), { signal: new AbortController().signal });
  delete db.data.jobs[job.id];
}

const read = (path: string, root = movies) => readFileSync(join(root, path), 'utf8');
const record = (id = 'film') => db.data.files[id]!;
const synced = () => ['alass', 'ffs', 'lapse'].flatMap((name) => tools.calls(name));

describe('the search job', () => {
  it('runs one at a time and takes no slot from other jobs', () => {
    const handler = use();
    expect(handler.concurrency).toBe(1);
    expect(handler.separate).toBe(true);
  });

  it('is one job for one file', () => {
    expect(subtitlesSearchJob('film')).toEqual({ type: 'subtitles.search', payload: { fileId: 'film' }, dedupeKey: 'subtitles:film' });
  });

  it('writes a hash match next to the video, records it, and runs no sync tool', async () => {
    addMovie();
    const provider = fakeProvider('a', [{ release: OTHER, content: srt('not this one') }, { hashMatch: true, content: srt('hola') }]);
    await search(use(provider));
    expect(read(SUB)).toBe(srt('hola'));
    expect(tree(movies)).toEqual([SUB, MOVIE].sort());
    expect(record().subtitles).toEqual([{ language: 'es', source: 'a', path: SUB, sync: 'match' }]);
    expect(record().subtitlesPending).toBeFalsy();
    expect(provider.downloads).toEqual([RELEASE]);
    expect(synced()).toEqual([]);
    expect(events.publish).toHaveBeenCalledWith('library.changed', { key: 'movie:2' });
  });

  it('gives the provider what it needs to find the subtitles of a movie', async () => {
    const bytes = videoBytes();
    addMovie({}, bytes);
    const provider = fakeProvider('a');
    const handler = use(provider);
    db.data.subtitleProviders.a = { api_key: 'key' };
    await search(handler);
    const [{ query, context }] = provider.searches as [FakeProvider['searches'][number]];
    expect(query).toEqual({
      media: 'movie',
      title: 'Movie Name',
      year: 2019,
      imdbId: 'tt0000002',
      tmdbId: 2,
      season: null,
      episode: null,
      languages: ['es'],
      fileName: RELEASE,
      hash: osHash(bytes),
      size: bytes.length,
    });
    expect(context.settings).toMatchObject({ api_key: 'key' });
    expect(context.fetch).toBeTypeOf('function');
  });

  it('gives no hash for a very small file, and the name of the video when ladarr did not download it', async () => {
    addMovie({ download: null }, Buffer.alloc(1000, 1));
    const provider = fakeProvider('a');
    await search(use(provider));
    expect(provider.searches[0]!.query).toMatchObject({ hash: null, size: 1000, fileName: 'Movie Name (2019)' });
  });

  it('takes the right episode, also from a season pack', async () => {
    addEpisode();
    const pack = zipSync({ 'Show.Name.S01E01.srt': strToU8(srt('one')), 'Show.Name.S01E02.srt': strToU8(srt('two')) });
    const provider = fakeProvider('a', [
      { release: 'Show.Name.S01E03.1080p.WEB-DL-GRP', hashMatch: true, content: srt('episode three') },
      { release: 'Show.Name.S01E02.english', language: 'en', hashMatch: true, content: srt('english') },
      { release: PACK, season: 1, episode: null, content: pack },
    ]);
    await search(use(provider), 'ep');
    expect(provider.searches[0]!.query).toMatchObject({ media: 'tv', title: 'Show Name', year: 2020, tmdbId: 1, season: 1, episode: 2 });
    expect(provider.downloads).toEqual([PACK]);
    expect(read(EPISODE_SUB, series)).toContain('two');
    expect(read(EPISODE_SUB, series)).not.toContain('one');
    expect(record('ep').subtitles).toEqual([expect.objectContaining({ language: 'es', source: 'a', path: EPISODE_SUB })]);
  });

  it('takes the release group of the download over the order of the providers', async () => {
    addMovie();
    const first = fakeProvider('a', [{ release: OTHER, content: srt('other') }]);
    const second = fakeProvider('b', [{ release: RELEASE, content: srt('same group') }]);
    await search(use(first, second));
    expect(read(SUB)).toContain('same group');
    expect(first.downloads).toEqual([]);
    expect(record().subtitles).toEqual([expect.objectContaining({ source: 'b' })]);
  });

  it('takes the first provider in the order of the user, when the results are equal', async () => {
    addMovie();
    const a = fakeProvider('a', [{ hashMatch: true }]);
    const b = fakeProvider('b', [{ hashMatch: true }]);
    const handler = use(a, b);
    db.data.subtitleProviders = { b: {}, a: {} };
    await search(handler);
    expect(read(SUB)).toBe(srt('from b'));
    expect(a.downloads).toEqual([]);
  });

  it('asks only the providers that the user added and that have the media type', async () => {
    addMovie();
    const series_ = fakeProvider('series', [{ hashMatch: true }], { media: ['tv'] });
    const notAdded = fakeProvider('not-added', [{ hashMatch: true }]);
    const added = fakeProvider('added');
    const handler = use(series_, notAdded, added);
    delete db.data.subtitleProviders['not-added'];
    await search(handler);
    expect(series_.searches).toEqual([]);
    expect(notAdded.searches).toEqual([]);
    expect(added.searches).toHaveLength(1);
  });

  it('replaces the address of OpenSubtitles.com only', async () => {
    addMovie();
    const opensubtitles = fakeProvider('opensubtitlescom');
    const other = fakeProvider('b');
    db.data.subtitleProviders = { opensubtitlescom: {}, b: {} };
    await search(subtitlesSearchHandler({ events, providers: [opensubtitles, other], opensubtitlesUrl: 'http://127.0.0.1:1/api/v1' }));
    expect(opensubtitles.searches[0]!.context.baseUrl).toBe('http://127.0.0.1:1/api/v1');
    expect(other.searches[0]!.context.baseUrl).toBeUndefined();
  });
});

describe('the sync', () => {
  it.each([['alass', 'alass'], ['ffsubsync', 'ffs'], ['lapse', 'lapse']] as const)('syncs a result that is not a hash match with %s', async (tool, program) => {
    db.data.settings.subtitles.sync = tool;
    addMovie();
    await search(use(fakeProvider('a', [{ content: srt('hola') }])));
    expect(tools.calls(program)).toHaveLength(1);
    expect(tools.calls(program)[0]![0]).toBe(join(movies, MOVIE));
    expect(synced()).toHaveLength(1);
    expect(read(SUB)).toContain('hola');
    expect(read(SUB)).toContain(`synced by ${program}`);
    expect(tree(movies)).toEqual([SUB, MOVIE].sort());
    expect(record().subtitles).toEqual([{ language: 'es', source: 'a', path: SUB, sync: 'synced' }]);
    expect(record().subtitlesPending).toBeFalsy();
  });

  it('runs the sync tool with the saved parameters', async () => {
    db.data.settings.subtitles.alass.splitPenalty = 10;
    addMovie();
    await search(use(fakeProvider('a', [{}])));
    expect(tools.calls('alass')[0]).toEqual(expect.arrayContaining(['--split-penalty', '10']));
  });

  it('tries the next result when LAPSE is not sure', async () => {
    db.data.settings.subtitles.sync = 'lapse';
    addMovie();
    const provider = fakeProvider('a', [{ content: srt('UNSURE first') }, { release: OTHER, content: srt('second') }]);
    await search(use(provider));
    expect(provider.downloads).toEqual([RELEASE, OTHER]);
    expect(read(SUB)).toContain('second');
    expect(read(SUB)).toContain('synced by lapse');
    expect(read(SUB)).not.toContain('UNSURE');
    expect(record().subtitles).toEqual([expect.objectContaining({ sync: 'synced' })]);
  });

  it('keeps the best result with no sync when LAPSE is not sure about 3 results', async () => {
    db.data.settings.subtitles.sync = 'lapse';
    addMovie();
    const items = [RELEASE, ...['A', 'B', 'C', 'D'].map((group) => `Movie.Name.2019.1080p.BluRay.x264-${group}`)].map((release, i) => ({ release, content: srt(`UNSURE ${i}`) }));
    const provider = fakeProvider('a', items);
    await search(use(provider));
    expect(provider.downloads).toHaveLength(3);
    expect(read(SUB)).toBe(srt('UNSURE 0'));
    expect(tree(movies)).toEqual([SUB, MOVIE].sort());
    expect(record().subtitles).toEqual([{ language: 'es', source: 'a', path: SUB, sync: 'none' }]);
  });

  it('keeps the file as it is and logs a warning when the tool fails', async () => {
    const logs = join(dir, 'logs', 'ladarr.log');
    logToFile(logs);
    tools.add('alass', 'exit 1');
    addMovie();
    const provider = fakeProvider('a', [{ content: srt('hola') }, { release: OTHER }]);
    await search(use(provider));
    await closeLog();
    expect(read(SUB)).toBe(srt('hola'));
    expect(provider.downloads).toEqual([RELEASE]);
    expect(record().subtitles).toEqual([{ language: 'es', source: 'a', path: SUB, sync: 'none' }]);
    expect(readFileSync(logs, 'utf8')).toContain('"level":"warn"');
  });

  it('takes only a hash match when there is no sync tool', async () => {
    db.data.settings.subtitles.sync = 'none';
    addMovie();
    const notMatch = fakeProvider('a', [{}]);
    await search(use(notMatch));
    expect(notMatch.downloads).toEqual([]);
    expect(tree(movies)).toEqual([MOVIE]);
    expect(record().subtitlesPending).toBe(true);

    await search(use(fakeProvider('b', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from b'));
    expect(record().subtitles).toEqual([{ language: 'es', source: 'b', path: SUB, sync: 'match' }]);
    expect(synced()).toEqual([]);
  });
});

describe('the content of a result', () => {
  const page = '<html><body>Not found</body></html>';

  it('tries the next result when the content is not a subtitle', async () => {
    addMovie();
    const provider = fakeProvider('a', [{ hashMatch: true, content: page }, { release: OTHER, content: srt('good') }]);
    await search(use(provider));
    expect(read(SUB)).toContain('good');
    expect(tree(movies)).toEqual([SUB, MOVIE].sort());
  });

  it('gives up after 3 results', async () => {
    addMovie();
    const items = ['A', 'B', 'C'].map((group) => ({ release: `Movie.Name.2019.1080p.BluRay.x264-${group}`, content: page }));
    const provider = fakeProvider('a', [...items.map((item) => ({ ...item, hashMatch: true })), { release: OTHER, content: srt('fourth') }]);
    await search(use(provider));
    expect(provider.downloads).toHaveLength(3);
    expect(tree(movies)).toEqual([MOVIE]);
    expect(record().subtitlesPending).toBe(true);
  });
});

describe('the encoding', () => {
  // An SRT file in a Windows code page. 0xF1 is a letter of Spanish in windows-1252.
  const latin = (text: string) => Buffer.from(srt(text), 'latin1');
  // "Privet" in Russian letters, in windows-1251.
  const cyrillic = Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n'), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a])]);

  it('writes UTF-8 when the option is on', async () => {
    addMovie();
    await search(use(fakeProvider('a', [{ hashMatch: true, content: latin('Año') }])));
    expect(readFileSync(join(movies, SUB))).toEqual(Buffer.from(srt('Año')));
  });

  it('reads the code page of the language', async () => {
    db.data.settings.subtitles.defaultProfiles.movie = 'ru';
    addMovie();
    await search(use(fakeProvider('a', [{ language: 'ru', hashMatch: true, content: cyrillic }])));
    expect(read('Movie Name (2019)/Movie Name (2019).ru.srt')).toBe(srt('Привет'));
  });

  it('keeps the bytes of the source when the option is off', async () => {
    db.data.settings.subtitles.utf8 = false;
    addMovie();
    await search(use(fakeProvider('a', [{ hashMatch: true, content: latin('Año') }])));
    expect(readFileSync(join(movies, SUB))).toEqual(latin('Año'));
  });

  it.each([
    ['on', true, Buffer.from(srt('Año sincronizado'))],
    ['off', false, Buffer.from(srt('Año sincronizado'), 'latin1')],
  ] as const)('has the right encoding after the sync, with the option %s', async (_name, utf8, expected) => {
    db.data.settings.subtitles.utf8 = utf8;
    // A sync tool that writes UTF-8, whatever it read.
    writeFileSync(join(tools.dir, 'synced.srt'), srt('Año sincronizado'));
    tools.add('alass', `cat '${join(tools.dir, 'synced.srt')}' > "$3"`);
    addMovie();
    await search(use(fakeProvider('a', [{ content: latin('Año') }])));
    expect(readFileSync(join(movies, SUB))).toEqual(expected);
  });
});

describe('the languages that the file has', () => {
  it('counts a track of the video, also with a 3-letter code', async () => {
    setStreams([VIDEO, AUDIO, subtitleTrack('spa')]);
    addMovie();
    const provider = fakeProvider('a', [{ hashMatch: true }]);
    await search(use(provider));
    expect(provider.downloads).toEqual([]);
    expect(tree(movies)).toEqual([MOVIE]);
    expect(record().subtitles).toContainEqual({ language: 'es', source: 'embedded' });
    expect(record().subtitlesPending).toBeFalsy();
  });

  it('does not count a forced track', async () => {
    setStreams([VIDEO, AUDIO, subtitleTrack('spa', 1)]);
    addMovie();
    await search(use(fakeProvider('a', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from a'));
  });

  it('counts a file of the user next to the video, and leaves it', async () => {
    addMovie();
    const own = 'Movie Name (2019)/Movie Name (2019).spa.srt';
    writeFileSync(join(movies, own), 'mine');
    const provider = fakeProvider('a', [{ hashMatch: true }]);
    await search(use(provider));
    expect(provider.downloads).toEqual([]);
    expect(tree(movies)).toEqual([own, MOVIE].sort());
    expect(read(own)).toBe('mine');
    expect(record().subtitles).toContainEqual({ language: 'es', source: 'file', path: own });
    expect(record().subtitlesPending).toBeFalsy();
  });

  it('does not count a forced file', async () => {
    addMovie();
    const forced = 'Movie Name (2019)/Movie Name (2019).es.forced.srt';
    writeFileSync(join(movies, forced), 'signs');
    await search(use(fakeProvider('a', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from a'));
    expect(read(forced)).toBe('signs');
  });

  it('keeps the source of a file that ladarr wrote before', async () => {
    db.data.settings.subtitles.defaultProfiles.movie = 'both';
    addMovie({ subtitles: [{ language: 'es', source: 'subdl', path: SUB, sync: 'synced' }] });
    writeFileSync(join(movies, SUB), srt('old'));
    const provider = fakeProvider('a', [{ hashMatch: true }]);
    await search(use(provider));
    expect(provider.downloads).toEqual([]);
    expect(read(SUB)).toBe(srt('old'));
    expect(record().subtitles).toContainEqual({ language: 'es', source: 'subdl', path: SUB, sync: 'synced' });
    expect(record().subtitlesPending).toBe(true);
  });

  it('downloads again a file of ladarr that is gone', async () => {
    addMovie({ subtitles: [{ language: 'es', source: 'a', path: SUB, sync: 'match' }] });
    await search(use(fakeProvider('a', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from a'));
  });

  it('never replaces a file of the user that came during the download', async () => {
    addMovie();
    const content = async () => {
      writeFileSync(join(movies, SUB), 'mine');
      return strToU8(srt('theirs'));
    };
    await search(use(fakeProvider('a', [{ hashMatch: true, content }])));
    expect(read(SUB)).toBe('mine');
    expect(record().subtitles ?? []).not.toContainEqual(expect.objectContaining({ source: 'a' }));
  });

  it('records that it read a file with no subtitle, and keeps it pending', async () => {
    addMovie();
    await search(use(fakeProvider('a')));
    expect(record().subtitles).toEqual([]);
    expect(record().subtitlesPending).toBe(true);
  });

  it('keeps the file pending until every language is there', async () => {
    db.data.settings.subtitles.defaultProfiles.movie = 'both';
    addMovie();
    const english = 'Movie Name (2019)/Movie Name (2019).en.srt';
    await search(use(fakeProvider('a', [{ hashMatch: true }])));
    expect(tree(movies)).toEqual([SUB, MOVIE].sort());
    expect(record().subtitlesPending).toBe(true);

    await search(use(fakeProvider('b', [{ hashMatch: true, language: 'en', content: srt('hello') }])));
    expect(read(english)).toBe(srt('hello'));
    expect(read(SUB)).toBe(srt('from a'));
    expect(record().subtitles).toHaveLength(2);
    expect(record().subtitlesPending).toBeFalsy();
  });
});

describe('the profile', () => {
  const both = () => fakeProvider('a', [{ hashMatch: true }, { language: 'fr', hashMatch: true, content: srt('salut') }]);

  it('uses the profile of the title over the default', async () => {
    addMovie();
    db.data.titles['movie:2']!.languageProfile = 'fr';
    await search(use(both()));
    expect(tree(movies)).toEqual(['Movie Name (2019)/Movie Name (2019).fr.srt', MOVIE].sort());
  });

  it('uses the default of the media type', async () => {
    db.data.settings.subtitles.defaultProfiles.tv = 'fr';
    addEpisode();
    await search(use(both()), 'ep');
    expect(tree(series)).toEqual([EPISODE, 'Show Name (2020)/Season 01/Show Name - S01E02 - Episode 2.fr.srt'].sort());
  });

  it.each([
    ['the record is gone', () => delete db.data.files.film],
    ['the title is gone', () => delete db.data.titles['movie:2']],
    ['the file is missing', () => (record().missing = true)],
    ['there is no profile', () => (db.data.settings.subtitles.defaultProfiles.movie = null)],
  ])('does nothing when %s', async (_name, change) => {
    addMovie();
    const provider = fakeProvider('a', [{ hashMatch: true }]);
    const handler = use(provider);
    change();
    await search(handler);
    expect(provider.searches).toEqual([]);
    expect(tree(movies)).toEqual([MOVIE]);
    expect(db.data.files.film?.subtitles).toBeUndefined();
  });
});

describe('a video that changes during the job', () => {
  const video = () => join(movies, MOVIE);

  it.each([
    ['its size changes', () => appendFileSync(video(), 'more')],
    ['its time changes', () => utimesSync(video(), new Date(), new Date(Date.now() + 100_000))],
    [
      'it gets another name',
      () => {
        record().path = 'Movie Name (2019)/Renamed.mkv';
        renameSync(video(), join(movies, record().path));
      },
    ],
    ['its record goes away', () => void delete db.data.files.film],
  ])('writes nothing when %s', async (_name, change) => {
    addMovie();
    const content = async () => {
      change();
      return strToU8(srt('late'));
    };
    const provider = fakeProvider('a', [{ hashMatch: true, content }]);
    await search(use(provider));
    expect(provider.downloads).toHaveLength(1);
    expect(tree(movies).filter((path) => path.endsWith('.srt'))).toEqual([]);
    expect(db.data.files.film?.subtitles ?? []).not.toContainEqual(expect.objectContaining({ source: 'a' }));
  });
});

describe('a provider that fails', () => {
  it('goes to the next one when the search fails', async () => {
    addMovie();
    const broken = fakeProvider('a', [], {
      search: async () => {
        throw new Error('the page changed');
      },
    });
    await search(use(broken, fakeProvider('b', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from b'));
  });

  it('goes to the next one when the download fails', async () => {
    addMovie();
    const content = async () => {
      throw new Error('HTTP 500');
    };
    await search(use(fakeProvider('a', [{ hashMatch: true, content }]), fakeProvider('b', [{ hashMatch: true }])));
    expect(read(SUB)).toBe(srt('from b'));
  });

  it('does not ask a provider with no quota until its reset time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    addMovie();
    const until = Date.now() + 60_000;
    let searches = 0;
    const limited = fakeProvider('no-search-quota', [], {
      search: async () => {
        searches++;
        throw new QuotaError(until);
      },
    });
    const other = fakeProvider('b');
    const handler = use(limited, other);
    await search(handler);
    await search(handler);
    expect(searches).toBe(1);
    expect(other.searches).toHaveLength(2);
    expect(record().subtitlesPending).toBe(true);

    vi.setSystemTime(until + 1000);
    await search(handler);
    expect(searches).toBe(2);
  });

  it('stops the downloads of a provider with no quota', async () => {
    addMovie();
    let downloads = 0;
    const content = async () => {
      downloads++;
      throw new QuotaError(Date.now() + 60_000);
    };
    const limited = fakeProvider('no-download-quota', [{ hashMatch: true, content }, { release: OTHER, content }]);
    const handler = use(limited);
    await search(handler);
    await search(handler);
    expect(downloads).toBe(1);
    expect(limited.searches).toHaveLength(1);
    expect(tree(movies)).toEqual([MOVIE]);
    expect(record().subtitlesPending).toBe(true);
  });
});

describe('the requests of a provider', () => {
  async function service() {
    const server = createServer((_req, res) => res.end('{}'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/subtitles?q=1`;
    return { url, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it('waits the interval of the provider between two requests', async () => {
    // A fake clock, and the time at which each request starts: a real connection adds its own delay.
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    vi.mocked(sleep).mockImplementationOnce((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const sent: number[] = [];
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      sent.push(Date.now());
      start();
      return new Response('{}');
    });
    addMovie();
    const provider = fakeProvider('a', [], {
      interval: 300,
      search: async (_query, context) => {
        await (await context.fetch('http://127.0.0.1/subtitles')).text();
        await (await context.fetch('http://127.0.0.1/subtitles')).text();
        return [];
      },
    });
    const done = search(use(provider));
    await started;
    await vi.advanceTimersByTimeAsync(299);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(sent).toHaveLength(2);
    expect(sent[1]! - sent[0]!).toBe(300);
  });

  it('logs each request and hides the key', async () => {
    const server = await service();
    logToFile(join(dir, 'logs', 'ladarr.log'));
    addMovie();
    const provider = fakeProvider('a', [], {
      search: async (_query, context) => {
        await (await context.fetch(server.url, { headers: { 'Api-Key': String(context.settings.api_key) } })).text();
        return [];
      },
    });
    const handler = use(provider);
    db.data.subtitleProviders.a = { api_key: 'very-private-value' };
    await search(handler);
    await closeLog();
    await server.close();
    const requests = readFileSync(join(dir, 'logs', 'requests.log'), 'utf8');
    expect(requests).toContain('/subtitles');
    expect(requests).not.toContain('very-private-value');
  });
});

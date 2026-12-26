import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { strToU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enqueue } from '../../src/core/jobs.ts';
import { subtitlesSearchHandler, subtitlesSearchJob } from '../../src/jobs/subtitles-search.ts';
import type { MediaFile, Title } from '../../src/types.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { startPipeline, until } from '../helpers/test-pipeline.ts';
import { fakeProvider, fakeTools, srt, videoBytes, type FakeProvider, type FakeSubtitle } from '../helpers/test-subtitles.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>>;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>>;
let tools: ReturnType<typeof fakeTools>;
// What the provider answers to a search.
let answer: FakeProvider['search'];
const opens: (() => void)[] = [];

const results = (...items: FakeSubtitle[]) => fakeProvider('a', items).search;

// A step that waits until the test opens it.
function gate() {
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  opens.push(open);
  return { reached, open, wait: () => (reach(), opened) };
}

const held = (step: ReturnType<typeof gate>, then: FakeProvider['search']): FakeProvider['search'] => async (query, context) => {
  await step.wait();
  return then(query, context);
};

const heldContent = (step: ReturnType<typeof gate>) => async () => {
  await step.wait();
  return strToU8(srt('hola'));
};

// The sync tool waits for this file.
const openSync = () => writeFileSync(join(tools.dir, 'open'), '');
const syncStarted = () => until(() => tools.calls('alass').length);

beforeEach(async () => {
  tools = fakeTools();
  tools.add('ffprobe', `echo '{"streams":[],"format":{"duration":"6000","format_name":"matroska"}}'`);
  tools.add('alass', `for i in $(seq 500); do [ -e '${join(tools.dir, 'open')}' ] && break; sleep 0.02; done\ncat "$2" > "$3"`);
  answer = results();
  const provider = fakeProvider('a', [], { search: (query, context) => answer(query, context) });
  pipe = await startPipeline({ handlers: ({ events }) => ({ 'subtitles.search': subtitlesSearchHandler({ events, providers: [provider] }) }) });
  api = await pipe.api();
  pipe.db.data.subtitleProviders = { a: {} };
  pipe.db.data.languageProfiles = { es: { id: 'es', name: 'Spanish', languages: ['es'] }, both: { id: 'both', name: 'Spanish and English', languages: ['es', 'en'] } };
  Object.assign(pipe.db.data.settings.subtitles, { sync: 'alass', defaultProfiles: { movie: 'es', tv: 'es' } });
});

afterEach(async () => {
  // A held step keeps its job running, and the worker waits for it.
  opens.splice(0).forEach((open) => open());
  openSync();
  api.close();
  await pipe.stop();
  tools.remove();
  rmSync(pipe.dir, { recursive: true, force: true });
});

function addFile(root: string, record: Pick<MediaFile, 'id' | 'titleKey' | 'path' | 'episodes'>) {
  const video = join(root, record.path);
  mkdirSync(dirname(video), { recursive: true });
  writeFileSync(video, videoBytes());
  const { size, mtimeMs } = statSync(video);
  pipe.db.data.files[record.id] = { ...record, sizeBytes: size, mtimeMs, missing: false, addedAt: 0, subtitlesPending: true };
}

// The movie has the file `film`.
function addMovie(extra: Partial<Title> = {}) {
  pipe.db.data.titles['movie:2'] = movie({ rootId: 'movie', folder: 'Movie Name (2019)', fileId: 'film', meta: { ...movie().meta, posterPath: '/movie.jpg' }, ...extra });
  addFile(pipe.folders.movies, { id: 'film', titleKey: 'movie:2', path: 'Movie Name (2019)/Movie Name (2019).mkv', episodes: [] });
}

// Each episode has a file with the ID `e<season>x<number>`.
function addEpisodes(...points: [season: number, number: number][]) {
  pipe.db.data.titles['tv:1'] = title({ rootId: 'tv', folder: 'Show Name (2020)', episodes: points.map(([season, number]) => episode(season, number, '2020-01-01', { fileId: `e${season}x${number}` })) });
  for (const [season, number] of points) {
    addFile(pipe.folders.tv, { id: `e${season}x${number}`, titleKey: 'tv:1', path: `Show Name (2020)/Season 0${season}/Show Name - S0${season}E${number}.mkv`, episodes: [{ season, number }] });
  }
}

const film = () => pipe.db.data.files.film!;
const rows = async (query = '') => (await api.get(`/queue${query}`)).body.items;
const keys = async (query: string) => (await rows(query)).map((row: { key: string }) => row.key);
const summary = async () => (await api.get('/queue/summary')).body;
const search = (key: string) => api.post(`/library/${key}/subtitles`);
const idle = () => until(() => !Object.values(pipe.db.data.jobs).some((job) => job.type === 'subtitles.search'));
// A search job that waits for its time, as between two tries.
const waits = (fileId: string) => enqueue({ ...subtitlesSearchJob(fileId), runAt: Date.now() + 60_000 });

describe('the subtitle rows of the queue', () => {
  it('shows a movie row that goes through searching, downloading, and importing, and leaves when the subtitle is there', async () => {
    addMovie();
    const searching = gate();
    const downloading = gate();
    answer = held(searching, results({ content: heldContent(downloading) }));
    expect((await search('movie:2')).status).toBe(202);

    await searching.reached;
    expect((await api.get('/queue')).body).toMatchObject({ total: 1 });
    expect(await rows()).toEqual([
      { kind: 'subtitles', key: 'movie:2', titleKey: 'movie:2', title: 'Movie Name', year: 2019, posterPath: '/movie.jpg', season: null, status: 'searching', files: [{ id: expect.any(String), label: 'Movie Name (2019)', status: 'searching' }] },
    ]);

    searching.open();
    await downloading.reached;
    expect(await rows('?stage=downloading')).toMatchObject([{ status: 'downloading', files: [{ status: 'downloading' }] }]);

    downloading.open();
    await syncStarted();
    expect(await rows('?stage=importing')).toMatchObject([{ status: 'importing', files: [{ status: 'importing' }] }]);

    openSync();
    await idle();
    expect(await rows()).toEqual([]);
    expect((await summary()).counts).toEqual({});
  });

  it('goes from importing back to downloading for the second language', async () => {
    addMovie({ languageProfile: 'both' });
    const second = gate();
    answer = results({}, { language: 'en', content: heldContent(second) });
    await search('movie:2');

    await syncStarted();
    expect(await rows()).toMatchObject([{ status: 'importing' }]);
    openSync();
    await second.reached;
    expect(await rows()).toMatchObject([{ status: 'downloading' }]);
  });

  it('keeps a row as not found until every language of the profile is there', async () => {
    addMovie({ languageProfile: 'both' });
    answer = results({ hashMatch: true });
    await search('movie:2');
    await idle();
    expect(await rows()).toMatchObject([{ key: 'movie:2', status: 'not_found', files: [{ status: 'not_found' }] }]);
    expect(await keys('?stage=queued')).toEqual(['movie:2']);

    answer = results({ hashMatch: true, language: 'en' });
    await search('movie:2');
    await idle();
    expect(await rows()).toEqual([]);
  });

  it('shows one row for each season, with its files in the order of the episodes', async () => {
    pipe.db.data.settings.subtitles.defaultProfiles.tv = null;
    addEpisodes([1, 10], [1, 2], [2, 1]);
    pipe.db.data.titles['tv:1']!.languageProfile = 'es';
    const searching = gate();
    answer = held(searching, results());
    await search('tv:1');
    await searching.reached;

    const row = { kind: 'subtitles', titleKey: 'tv:1', title: 'Show Name', year: 2020, posterPath: null };
    const file = (label: string, status: string) => ({ id: expect.any(String), label, status });
    expect(await rows()).toEqual([
      { ...row, key: 'tv:1:1', season: 1, status: 'searching', files: [file('Show Name S01E02', 'queued'), file('Show Name S01E10', 'searching')] },
      { ...row, key: 'tv:1:2', season: 2, status: 'queued', files: [file('Show Name S02E01', 'queued')] },
    ]);
  });

  it('takes the status of the row from its files, and drops a file that has its subtitle', async () => {
    addEpisodes([1, 1], [1, 2], [1, 3]);
    waits('e1x2');
    const row = async () => (await rows())[0];
    expect(await row()).toMatchObject({ status: 'queued', files: [{ status: 'not_found' }, { status: 'queued' }, { status: 'not_found' }] });

    const searching = gate();
    const downloading = gate();
    answer = held(searching, results({ content: heldContent(downloading) }));
    pipe.worker.enqueue(subtitlesSearchJob('e1x1'));
    await searching.reached;
    expect(await row()).toMatchObject({ status: 'searching' });
    searching.open();
    await downloading.reached;
    expect(await row()).toMatchObject({ status: 'downloading' });
    downloading.open();
    await syncStarted();
    expect(await row()).toMatchObject({ status: 'importing' });
    openSync();
    await until(() => !Object.values(pipe.db.data.jobs).some((job) => job.dedupeKey === 'subtitles:e1x1'));
    expect(await row()).toMatchObject({ status: 'queued', files: [{ label: 'Show Name S01E02' }, { label: 'Show Name S01E03' }] });
  });

  it('shows a file as queued while its job waits between two tries, also with no pending mark', async () => {
    addMovie();
    delete film().subtitlesPending;
    waits('film').attempts = 1;
    expect(await rows()).toMatchObject([{ status: 'queued', files: [{ status: 'queued' }] }]);
  });

  it('does not count a failed job', async () => {
    addMovie();
    waits('film').state = 'failed';
    expect(await rows()).toMatchObject([{ status: 'not_found' }]);
    delete film().subtitlesPending;
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['the file is missing', true, () => void (film().missing = true)],
    ['the title is gone', true, () => void delete pipe.db.data.titles['movie:2']],
    ['the title is banned', true, () => void (pipe.db.data.settings.bannedLanguages = ['en'])],
    ['there is no profile', true, () => void (pipe.db.data.settings.subtitles.defaultProfiles.movie = null)],
    ['there is no job and no pending mark', false, () => void delete film().subtitlesPending],
    ['there is no job and the record has every language', false, () => void (film().subtitles = [{ language: 'es', source: 'a' }])],
  ])('has no row when %s', async (_name, job, change) => {
    addMovie();
    if (job) waits('film');
    expect(await rows()).toHaveLength(1);
    change();
    expect(await rows()).toEqual([]);
    expect((await summary()).counts).toEqual({});
  });
});

describe('the subtitle rows among the other rows', () => {
  // A movie that was not found, season 1 that searches with priority, and season 2 that waits.
  async function threeRows() {
    addMovie();
    addEpisodes([1, 1], [2, 1]);
    const searching = gate();
    answer = held(searching, results());
    pipe.worker.enqueue({ ...subtitlesSearchJob('e1x1'), priority: true });
    waits('e2x1');
    await searching.reached;
  }

  it('filters them by stage, type, and text, and gives none with priority or cleared', async () => {
    await threeRows();
    expect(await keys('?stage=searching')).toEqual(['tv:1:1']);
    expect((await keys('?stage=queued')).sort()).toEqual(['movie:2', 'tv:1:2']);
    expect((await api.get('/queue?stage=queued')).body.total).toBe(2);
    expect(await keys('?stage=downloading')).toEqual([]);
    expect(await keys('?stage=stuck')).toEqual([]);
    expect(await keys('?type=movie')).toEqual(['movie:2']);
    expect(await keys('?type=tv')).toEqual(['tv:1:1', 'tv:1:2']);
    expect(await keys('?q=SHOW')).toEqual(['tv:1:1', 'tv:1:2']);
    expect(await keys('?q=nothing')).toEqual([]);
    expect(await keys('?priority=1')).toEqual([]);
    expect(await keys('?cleared=1')).toEqual([]);
  });

  it('counts them in the tabs of the summary, and changes no other field', async () => {
    await threeRows();
    const { counts, ...rest } = await summary();
    expect(counts).toEqual({ searching: 1, queued: 2 });
    expect(rest).toMatchObject({ targets: 0, working: {}, stopped: 0, paused: false, activeTransfers: 0, currentJob: null });
  });

  it('orders them as the other rows, with a download row before a subtitle row at the same stage', async () => {
    addEpisodes([1, 1]);
    pipe.db.data.titles['tv:1']!.episodes.push(episode(1, 2));
    pipe.queue.request(pipe.queue.ensure('tv:1', 1, 2), 'test');
    addMovie();
    waits('e1x1');
    const order = async () => (await rows()).map((row: { kind: string; titleKey: string; status: string }) => [row.kind, row.titleKey, row.status]);
    expect(await order()).toEqual([['group', 'tv:1', 'queued'], ['subtitles', 'tv:1', 'queued'], ['subtitles', 'movie:2', 'not_found']]);
    expect((await summary()).counts).toEqual({ queued: 3 });

    const searching = gate();
    answer = held(searching, results());
    pipe.worker.enqueue(subtitlesSearchJob('e1x1'));
    await searching.reached;
    expect(await order()).toEqual([['subtitles', 'tv:1', 'searching'], ['group', 'tv:1', 'queued'], ['subtitles', 'movie:2', 'not_found']]);
  });

  it('publishes queue.changed when the search starts, when its stage changes, and when it ends', async () => {
    addMovie();
    const searching = gate();
    const downloading = gate();
    answer = held(searching, results({ content: heldContent(downloading) }));
    let seen = 0;
    const changedSince = () => {
      const before = seen;
      seen = pipe.published.filter((event) => event.type === 'queue.changed').length;
      return seen > before;
    };
    pipe.worker.enqueue(subtitlesSearchJob('film'));

    await searching.reached;
    expect(changedSince(), 'start').toBe(true);
    searching.open();
    await downloading.reached;
    expect(changedSince(), 'downloading').toBe(true);
    downloading.open();
    await syncStarted();
    expect(changedSince(), 'importing').toBe(true);
    openSync();
    await idle();
    expect(changedSince(), 'end').toBe(true);
  });
});

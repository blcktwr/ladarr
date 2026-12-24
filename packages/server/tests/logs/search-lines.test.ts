import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { libraryVerifyHandler } from '../../src/jobs/library-verify.ts';
import { queueInitialHandler } from '../../src/jobs/queue-initial.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { episode, indexer, movie, title } from '../helpers/test-fixtures.ts';
import { expectLineRules, expectNextSearch, linesOf, logged, matching, messagesOf, startLogs, TIME } from '../helpers/test-logs.ts';
import { MIB, startPipeline, until, type FakeItem } from '../helpers/test-pipeline.ts';
import { move } from '../helpers/test-queue.ts';
import { FakeRadarr } from '../helpers/test-seerr.ts';
import { description, probeData } from '../helpers/test-upgrade.ts';
import type { Title } from '../../src/types.ts';

// A test waits for several steps. Each wait for a line ends first, and shows the lines that the item has.
vi.setConfig({ testTimeout: 15_000 });

type Pipe = Awaited<ReturnType<typeof startPipeline>>;
let pipe: Pipe;
let api: Awaited<ReturnType<Pipe['api']>>;
let logs: ReturnType<typeof startLogs>;
const servers: { close: () => void }[] = [];

beforeEach(async () => {
  logs = startLogs();
  pipe = await startPipeline({ fileProbe: async () => ({ data: probeData() }), handlers: ({ queue, finder }) => ({ 'queue.initial': queueInitialHandler({ queue, finder }) }) });
  api = await pipe.api();
});
afterEach(async () => {
  vi.restoreAllMocks();
  api.close();
  await pipe.stop();
  for (const server of servers.splice(0)) server.close();
  await logs.stop();
});

const NAME = 'Movie.Name.2019.1080p.BluRay.x264-GRP';
const CAM = 'Movie.Name.2019.CAM.x264-GRP';
const CAMERA = 'The quality is not good enough (for example a camera copy).';
const NOT_ALLOWED = 'The quality of the release is not in the allowed qualities.';
const movieItem = (name = NAME): FakeItem => ({ title: name, size: 100 * 120 * MIB });
const single = (number: number, quality = '1080p'): FakeItem => ({ title: `Show.Name.S01E0${number}.${quality}.WEB-DL-GRP`, size: 60 * 45 * MIB });

function film(extra: Partial<Title> = {}) {
  const item = movie({ rootId: 'movie', meta: { ...movie().meta, date: '2019-06-01' }, ...extra });
  pipe.db.data.titles[item.key] = item;
  return item;
}

function series(numbers: number[], extra: Partial<Title> = {}) {
  const item = title({ rootId: 'tv', episodes: numbers.map((number) => episode(1, number)), ...extra });
  pipe.db.data.titles[item.key] = item;
  return item;
}

// A file that the library has for the movie.
function movieFile(item: Title, path = 'Movie Name (2019)/Movie Name (2019).mkv') {
  mkdirSync(dirname(join(pipe.folders.movies, path)), { recursive: true });
  writeFileSync(join(pipe.folders.movies, path), 'library-data');
  pipe.db.data.files.old = { id: 'old', titleKey: item.key, path, sizeBytes: 12, mtimeMs: 1, episodes: [], missing: false, addedAt: 1, source: 'webdl', resolution: 720 };
  item.folder = 'Movie Name (2019)';
  item.fileId = 'old';
}

// Another indexer with its own name. It asks the fake tracker of the pipeline unless the address is another one.
function addIndexer(id: number, name: string, baseUrl = pipe.db.data.indexers[1]!.baseUrl) {
  const base = indexer();
  pipe.db.data.indexers[id] = indexer({
    id, baseUrl, apiKey: `key-${id}`,
    push: { sonarr: { ...base.push.sonarr!, name }, radarr: { ...base.push.radarr!, name } },
  });
}

const searchJob = () => Object.values(pipe.db.data.jobs).find((job) => job.type === 'queue.search');
const waitsForNextSearch = (id: string) => () => pipe.db.data.queue[id]?.state.kind === 'waiting' && searchJob()?.state === 'waiting' && searchJob()!.runAt > Date.now();
const search = async (id = 'movie:2') => (await linesOf(id)).find((line) => line.event === 'search')!;
const started = (id: string) => matching(id, /^Search started: /);

// Makes the next scheduled search of the item due now.
function runScheduled(id: string) {
  const item = pipe.queue.itemFor(pipe.queue.get(id)!)!;
  pipe.finder.clearCache();
  pipe.queue.updateItem(item, { nextAt: Date.now() - 1 });
  searchJob()!.runAt = Date.now();
}

describe('the trigger of a search', () => {
  async function expectTrigger(id: string, trigger: string) {
    const line = await logged(id, `Search started: ${trigger}.`);
    expect(line).toMatchObject({ event: 'search_started', level: 'info' });
    expect(await started(id)).toHaveLength(1);
  }

  it('names a command of an API caller', async () => {
    film();
    pipe.tracker.state.items = [movieItem()];
    await new FakeRadarr(`${api.base.replace(/\/api$/, '')}/radarr/api/v3`, pipe.db.data.apiKey!).runCommand('MoviesSearch', { movieIds: [2] });
    await expectTrigger('movie:2', 'an API caller asked for it');
  });

  it('names a request of Seerr for a title of the library', async () => {
    film();
    pipe.tracker.state.items = [movieItem()];
    const res = await fetch(`${api.base.replace(/\/api$/, '')}/seerr/api/v1/request`, {
      method: 'POST', headers: { 'x-api-key': pipe.db.data.apiKey!, 'content-type': 'application/json' }, body: JSON.stringify({ mediaType: 'movie', mediaId: 2 }),
    });
    expect(res.status).toBe(201);
    await expectTrigger('movie:2', 'Seerr asked for it');
  });

  it('names the release of a movie', async () => {
    film();
    pipe.finder.sweep();
    await expectTrigger('movie:2', 'the movie was released');
  });

  it('names an episode that aired', async () => {
    series([1]);
    pipe.finder.sweep();
    await expectTrigger('tv:1:1x1', 'the episode aired');
  });

  it('names a release that RSS found', async () => {
    film();
    pipe.tracker.state.items = [movieItem()];
    await pipe.finder.rss(AbortSignal.timeout(5_000));
    await expectTrigger('movie:2', 'RSS found a release');
  });

  it('names an upgrade that the user asked for', async () => {
    movieFile(film());
    pipe.db.data.settings.autoUpgrade.quality = true;
    pipe.tracker.state.items = [{ ...movieItem(), description: description() }];
    await pipe.finder.upgradeTitle('movie:2', AbortSignal.timeout(5_000));
    await expectTrigger('movie:2', 'the user asked for an upgrade');
  });

  it('names a search of other seasons', async () => {
    series([1, 2]);
    const entries = [1, 2].map((number) => {
      const entry = pipe.queue.ensure('tv:1', 1, number);
      pipe.queue.request(entry, 'search requested');
      move(pipe.queue, entry, { stage: 'fetching', reason: { code: 'pack_partial' } }, 'test');
      return entry;
    });
    pipe.finder.startOtherSeasons(entries);
    await expectTrigger('tv:1:1x1', 'the user asked to search other seasons');
    await expectTrigger('tv:1:1x2', 'the user asked to search other seasons');
  });

  it('names the end of an import for the search that follows it', async () => {
    const item = series([1]);
    const name = single(1).title;
    pipe.tracker.state.items = [single(1)];
    const [entry] = pipe.finder.requestSearch(item.key);
    await until(() => stageOf(entry!) === 'downloading');
    // An episode that aired while the download ran. The search after the import finds it.
    item.episodes.push(episode(1, 2));
    pipe.tracker.state.items = [];
    pipe.complete(name, { [`${name}.mkv`]: 'one' });
    await expectTrigger('tv:1:1x2', 'an import of this title ended');
  });

  it('names the end of an import verification', async () => {
    film();
    pipe.db.data.verifications['movie:2'] = { key: 'movie:2', downloads: [], episodes: [], pending: true, updatedAt: 1 };
    const verify = libraryVerifyHandler({ queue: pipe.queue, clients: createClients(), finder: pipe.finder, events: pipe.events, enqueue: pipe.worker.enqueue });
    await verify.run({ payload: { key: 'movie:2' } } as never, { signal: new AbortController().signal });
    await expectTrigger('movie:2', 'the import verification ended');
  });

  it('names a change of the episode map', async () => {
    series([1, 2]);
    const saved = await api.patch('/library/tv:1', { episodeSeasons: { revision: 0, edits: [{ season: 1, number: 2, releaseSeason: 2, search: true }] } });
    expect(saved.status).toBe(200);
    await expectTrigger('tv:1:1x2', 'the episode map changed');
  });

  it('writes one line for each step of a retry that the user asks for', async () => {
    film({ manualRelease: true });
    pipe.tracker.state.items = [movieItem(CAM)];
    pipe.finder.requestSearch('movie:2');
    await until(() => pipe.db.data.queue['movie:2']?.state.kind === 'blocked');
    const before = (await linesOf('movie:2')).length;

    expect((await api.post('/queue/actions', { action: 'retry', ids: ['movie:2'] })).status).toBe(200);
    await until(() => !searchJob() && pipe.db.data.queue['movie:2']?.state.kind === 'blocked');
    expect((await messagesOf('movie:2')).slice(before)).toEqual([
      'The user asked for a retry.',
      'Search started: the user asked for it.',
      `Tracker returned 1 release for "Movie Name". Accepted: 0. Rejected: 1 "${CAMERA}"`,
      'Stopped: ladarr accepted no release. Select a release, or try again.',
    ]);
    expect((await linesOf('movie:2'))[before]).toMatchObject({ event: 'user_action', level: 'info' });
  });
});

describe('the search line', () => {
  it.each([
    [['Other'], 'Tracker and Other returned 2 releases'],
    [['Other', 'Third'], 'Tracker, Other and Third returned 3 releases'],
  ])('is one line for the query of several indexers: %j', async (others, start) => {
    film();
    others.forEach((name, index) => addIndexer(index + 2, name));
    pipe.tracker.state.items = [movieItem()];
    pipe.finder.requestSearch('movie:2');
    await logged('movie:2', /^Selected /);
    const lines = (await linesOf('movie:2')).filter((line) => line.event === 'search');
    expect(lines.map((line) => line.message)).toEqual([`${start} for "Movie Name". Accepted: ${others.length + 1}.`]);
  });

  it('counts the releases that each reason rejected, and shows 3 reasons at most', async () => {
    film();
    pipe.tracker.state.items = [CAM, 'Movie.Name.2019.TELESYNC.x264-GRP', 'Movie.Name.2019.720p.WEB-DL-GRP', 'Movie.Name.2018.1080p.BluRay-GRP', 'Other.Movie.2019.1080p.BluRay-GRP'].map(movieItem);
    pipe.finder.requestSearch('movie:2');
    await logged('movie:2', /^Stopped: /);
    const line = await search();
    expect(line.message).toMatch(/^Tracker returned 5 releases for "Movie Name"\. Accepted: 0\. Rejected: 2 "The quality is not good enough \(for example a camera copy\)\.", 1 "[^"]+", 1 "[^"]+"$/);
    expect(line).toMatchObject({ type: 'catalog', level: 'info', name: 'Movie Name', count: 5, accepted: 0, rejected: 5 });
    for (const field of ['indexers', 'scope', 'reasons', 'requests']) expect(line).toHaveProperty(field);
    expect(line).not.toHaveProperty('languages');
    expectLineRules(await linesOf('movie:2'));
  });

  it('lists the reasons with their counts', async () => {
    film();
    pipe.tracker.state.items = [CAM, 'Movie.Name.2019.TELESYNC.x264-GRP', 'Movie.Name.2019.720p.WEB-DL-GRP', NAME].map(movieItem);
    pipe.finder.requestSearch('movie:2');
    await logged('movie:2', `Tracker returned 4 releases for "Movie Name". Accepted: 1. Rejected: 2 "${CAMERA}", 1 "${NOT_ALLOWED}"`);
  });

  it('is one line for each episode of a season query, with the numbers of that episode', async () => {
    series([1, 2]);
    pipe.tracker.state.answer = (url) => (url.searchParams.has('ep') ? [] : [single(1), single(2), single(1, '480p')]);
    pipe.finder.requestSearch('tv:1');
    await logged('tv:1:1x1', /^Selected /);
    await logged('tv:1:1x2', /^Selected /);
    const lines = (await linesOf('tv:1')).filter((line) => line.event === 'search');
    // The title file has the lines of the episodes only. The season query writes no line of its own.
    expect(lines.map((line) => [line.itemId, line.message]).sort()).toEqual([
      ['tv:1:1x1', `Tracker returned 3 releases for "Show Name" season 1. Accepted: 1. Rejected: 1 "${NOT_ALLOWED}"`],
      ['tv:1:1x2', 'Tracker returned 3 releases for "Show Name" season 1. Accepted: 1.'],
    ]);
  });

  it('names the episode of an episode query', async () => {
    series([1, 2]);
    pipe.tracker.state.items = [single(2)];
    expect((await api.post('/queue/search', { titleKey: 'tv:1', season: 1, number: 2 })).status).toBe(202);
    await logged('tv:1:1x2', 'Tracker returned 1 release for "Show Name" S01E02. Accepted: 1.');
  });

  it('names the absolute number of an anime query', async () => {
    const item = title({ rootId: 'tv', seriesType: 'anime', episodes: [episode(1, 1), episode(2, 1)] });
    pipe.db.data.titles[item.key] = item;
    pipe.finder.requestSearch(item.key, { season: 2, number: 1 });
    await logged('tv:1:2x1', 'Tracker returned 0 releases for "Show Name" episode 2 by its absolute number. Accepted: 0.');
  });

  it('warns about an indexer that did not answer while another one did', async () => {
    // It answers its capabilities, and then something that is not a feed.
    const broken = createServer((req, res) => res.end(req.url!.includes('t=caps') ? '<caps><searching><movie-search available="yes" supportedParams="q"/></searching></caps>' : 'oops'));
    await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve));
    servers.push({ close: () => (broken.closeAllConnections(), broken.close()) });
    film();
    addIndexer(2, 'Other', `http://127.0.0.1:${(broken.address() as AddressInfo).port}/2/`);
    pipe.tracker.state.items = [movieItem()];
    pipe.finder.requestSearch('movie:2');
    const line = await logged('movie:2', 'Tracker returned 1 release for "Movie Name". Accepted: 1. Other did not answer (The indexer did not send a feed).');
    expect(line).toMatchObject({ event: 'search', level: 'warn' });
  });
});

describe('the chosen release', () => {
  it('shows a size below 1 GiB in MiB and omits seeders that are not known', async () => {
    film({ meta: { ...movie().meta, date: '2019-06-01', runtime: 10 } });
    pipe.tracker.state.items = [{ title: NAME, size: 700 * MIB, seeders: null }];
    pipe.finder.requestSearch('movie:2');
    const line = await logged('movie:2', `Selected "${NAME}" from Tracker (BluRay 1080p, 700 MiB).`);
    expect(line).toMatchObject({ event: 'release_chosen', level: 'info' });
  });
});

describe('the end of a search', () => {
  const ended = (id: string) => logged(id, /^Search ended: /);

  it('says that no indexer returned a release, with the next search and the fields of the result', async () => {
    film();
    pipe.finder.requestSearch('movie:2');
    await until(waitsForNextSearch('movie:2'));
    const line = await ended('movie:2');
    expect(line).toMatchObject({ event: 'search_ended', level: 'info', result: 'no_results' });
    expect(line.message).toMatch(new RegExp(`^Search ended: no indexer returned a release\\. Next search: ${TIME}\\.$`));
    expectNextSearch(line.message, searchJob()!.runAt);
    for (const field of ['rejected', 'reasons', 'candidates', 'profiles', 'run', 'nextSearchAt']) expect(line).toHaveProperty(field);
  });

  it('keeps 8 rejected releases at most in the fields of the result', async () => {
    film();
    pipe.tracker.state.items = Array.from({ length: 9 }, (_, index) => movieItem(`Movie.Name.2019.CAM.x264-GRP${index}`));
    pipe.finder.requestSearch('movie:2');
    const line = await logged('movie:2', /^Stopped: /);
    expect(line).toMatchObject({ event: 'blocked', result: 'all_rejected', rejected: 9 });
    expect(line.candidates).toHaveLength(8);
  });

  it('says that ladarr accepted no release when the indexer returned other releases', async () => {
    series([1]);
    pipe.tracker.state.items = [single(5)];
    pipe.finder.requestSearch('tv:1');
    await until(waitsForNextSearch('tv:1:1x1'));
    const line = await ended('tv:1:1x1');
    expect(line).toMatchObject({ event: 'search_ended', level: 'info' });
    expect(line.message).toMatch(new RegExp(`^Search ended: ladarr accepted no release\\. Next search: ${TIME}\\.$`));
  });

  it('warns about the indexer that did not answer in the last try', async () => {
    film();
    pipe.tracker.state.fail = true;
    pipe.db.data.queuePaused = true;
    pipe.finder.requestSearch('movie:2');
    // The last try of the job.
    await pipe.finder.search(searchJob()!.payload as never, AbortSignal.timeout(5_000), true);
    const line = await ended('movie:2');
    expect(line).toMatchObject({ event: 'search_ended', level: 'warn' });
    expect(line.message).toMatch(new RegExp(`^Search ended: Tracker did not answer \\(status 500\\)\\. Next search: ${TIME}\\.$`));
    expect((await linesOf('movie:2')).filter((item) => item.event === 'retry')).toEqual([]);
  });

  it('writes one short line for a scheduled search with the same result, and all lines when the result changes', async () => {
    film();
    expect((await api.post('/queue/search', { titleKey: 'movie:2' })).status).toBe(202);
    await until(waitsForNextSearch('movie:2'));
    const first = await messagesOf('movie:2');
    expect(first).toEqual([
      'Search started: the user asked for it.',
      'Tracker returned 0 releases for "Movie Name". Accepted: 0.',
      expect.stringMatching(/^Search ended: no indexer returned a release\./),
    ]);

    runScheduled('movie:2');
    const same = await logged('movie:2', new RegExp(`^Searched again: the result is the same\\. Next search: ${TIME}\\.$`));
    await until(waitsForNextSearch('movie:2'));
    expect(await messagesOf('movie:2')).toEqual([...first, same.message]);
    expect(same).toMatchObject({ event: 'search_ended', level: 'info', result: 'no_results' });
    expect(same).toHaveProperty('nextSearchAt');
    for (const field of ['rejected', 'reasons', 'candidates', 'profiles', 'run']) expect(same).not.toHaveProperty(field);
    expectNextSearch(same.message, searchJob()!.runAt);

    pipe.tracker.state.items = [movieItem(CAM)];
    runScheduled('movie:2');
    await until(() => pipe.db.data.queue['movie:2']?.state.kind === 'blocked');
    expect((await messagesOf('movie:2')).slice(first.length + 1)).toEqual([
      'Search started: the scheduled time arrived.',
      `Tracker returned 1 release for "Movie Name". Accepted: 0. Rejected: 1 "${CAMERA}"`,
      'Stopped: ladarr accepted no release. Select a release, or try again.',
    ]);
  });

  it('writes all lines for a search of the user with the same result', async () => {
    film();
    await api.post('/queue/search', { titleKey: 'movie:2' });
    await until(waitsForNextSearch('movie:2'));
    pipe.finder.clearCache();
    await api.post('/queue/search', { titleKey: 'movie:2' });
    await expect.poll(async () => (await matching('movie:2', /^Search ended: no indexer returned a release\./)).length, { timeout: 5_000 }).toBe(2);
    expect(await started('movie:2')).toHaveLength(2);
    expect(await matching('movie:2', /^Tracker returned 0 releases/)).toHaveLength(2);
    expect(await matching('movie:2', /^Searched again/)).toEqual([]);
  });

  // The first search of a title with nothing to search.
  async function initial(key: string) {
    pipe.worker.enqueue({ type: 'queue.initial', payload: { key }, dedupeKey: `initial:${key}` });
    await until(() => !Object.values(pipe.db.data.jobs).some((job) => job.type === 'queue.initial'));
  }

  it.each([
    ['a movie with no release date', () => film({ meta: movie().meta }), 'No search: the movie has no release date.'],
    ['a movie that is not released', () => film({ meta: { ...movie().meta, date: '2999-01-01' } }), 'No search: the movie is not released yet. Release date: 2999-01-01 00:00 UTC.'],
    ['a movie that the library has', () => movieFile(film()), 'No search: the library already has the movie.'],
    ['a series with no due episode', () => series([], { episodes: [episode(1, 1, '2999-01-01')] }), 'No search: no monitored episode is due.'],
  ])('says why the first search of %s does not start', async (_name, arrange, message) => {
    arrange();
    const key = Object.keys(pipe.db.data.titles)[0]!;
    await initial(key);
    const lines = await linesOf(key);
    expect(lines.map((line) => [line.event, line.level, line.message])).toEqual([['search_ended', 'info', message]]);
  });

  it('writes no such line when a target of the title is active', async () => {
    film();
    pipe.tracker.state.items = [movieItem()];
    const [entry] = pipe.finder.requestSearch('movie:2');
    await until(() => stageOf(entry!) === 'downloading');
    await initial('movie:2');
    expect(await matching('movie:2', /^No search/)).toEqual([]);
    expect(await logged('movie:2', /^qBittorrent accepted/)).toBeDefined();
  });
});

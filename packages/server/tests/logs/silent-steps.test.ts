import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanPreview } from '@ladarr/shared/types';
import { libraryScanHandler } from '../../src/jobs/library-scan.ts';
import { metadataRefreshHandler } from '../../src/jobs/metadata-refresh.ts';
import { migrationImportHandler } from '../../src/jobs/migration-import.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { episode, indexer, movie, title } from '../helpers/test-fixtures.ts';
import { expectLineRules, linesOf, logged, matching, messagesOf, quiet, startLogs, TIME } from '../helpers/test-logs.ts';
import { noLink } from '../helpers/test-import.ts';
import { hashOf, makeTorrent, MIB, startFakeTracker, startPipeline, until, type FakeItem } from '../helpers/test-pipeline.ts';
import { move } from '../helpers/test-queue.ts';
import type { MediaType } from '@ladarr/shared/enums';
import type { Title, Tmdb } from '../../src/types.ts';

// A test waits for several steps. Each wait for a line ends first, and shows the lines that the item has.
vi.setConfig({ testTimeout: 15_000 });

// One group for each step that wrote no line before.
type Pipe = Awaited<ReturnType<typeof startPipeline>>;
let pipe: Pipe;
let api: Awaited<ReturnType<Pipe['api']>> | undefined;
let logs: ReturnType<typeof startLogs>;
beforeEach(() => {
  logs = startLogs();
});
afterEach(async () => {
  vi.restoreAllMocks();
  api?.close();
  api = undefined;
  await pipe?.stop();
  await logs.stop();
});

const NAME = 'Movie.Name.2019.1080p.BluRay.x264-GRP';
const MOVIE_PATH = 'Movie Name (2019)/Movie Name (2019).mkv';
const ERROR = 'The disk did not answer.';
const movieItem = (name = NAME): FakeItem => ({ title: name, size: 100 * 120 * MIB });
const single = (number: number): FakeItem => ({ title: `Show.Name.S01E0${number}.1080p.WEB-DL-GRP`, size: 60 * 45 * MIB });
const released = (extra: Partial<Title> = {}) => movie({ rootId: 'movie', manualRelease: true, meta: { ...movie().meta, date: '2019-06-01' }, ...extra });

// A pipeline with a released movie and one release for it.
async function start(options: Parameters<typeof startPipeline>[0] = {}) {
  pipe = await startPipeline(options);
  const film = released();
  pipe.db.data.titles[film.key] = film;
  pipe.tracker.state.items = [movieItem()];
  return film;
}

function series(count: number) {
  const item = title({ rootId: 'tv', episodes: Array.from({ length: count }, (_, index) => episode(1, index + 1)) });
  pipe.db.data.titles[item.key] = item;
  return item;
}

async function downloading(options: Parameters<typeof startPipeline>[0] = {}) {
  await start(options);
  const [entry] = pipe.finder.requestSearch('movie:2');
  await until(() => stageOf(entry!) === 'downloading');
  await logged('movie:2', /accepted the torrent/);
  return entry!;
}

// An entry that no search job holds.
function queued(id: { season: number | null; number: number | null } = { season: null, number: null }, key = 'movie:2') {
  const entry = pipe.queue.ensure(key, id.season, id.number);
  pipe.queue.request(entry, 'search requested');
  return entry;
}

const jobOf = (type: string) => Object.values(pipe.db.data.jobs).find((job) => job.type === type);

// Waits until the try ends, and makes the next one due now.
async function nextTry(type: string, attempts: number) {
  await until(() => jobOf(type)?.state === 'waiting' && jobOf(type)!.attempts === attempts);
  const health = pipe.db.data.indexers[1]!.health;
  Object.assign(health, { retryAt: 0, failures: 0, error: null });
  jobOf(type)!.runAt = Date.now();
}

const eventsOf = async (id: string) => (await linesOf(id)).map((line) => line.event);

describe('a job that stops with an error and waits for the next try', () => {
  it('writes each new try of a search in the place of the search line', async () => {
    await start();
    pipe.tracker.state.fail = true;
    pipe.finder.requestSearch('movie:2');
    const first = await logged('movie:2', 'Tracker did not answer (status 500). The search starts again in 5 s (try 1 of 6).');
    expect(first).toMatchObject({ event: 'retry', level: 'warn' });
    await nextTry('queue.search', 1);
    await logged('movie:2', 'Tracker did not answer (status 500). The search starts again in 10 s (try 2 of 6).');
    // A new try is the same search round, so it writes no start.
    expect(await eventsOf('movie:2')).toEqual(['search_started', 'retry', 'retry']);
    expectLineRules(await linesOf('movie:2'));
  });

  it('says that a search job stopped after its last try', async () => {
    await start();
    vi.spyOn(pipe.indexers, 'usable').mockImplementation(() => {
      throw new Error(ERROR);
    });
    pipe.finder.requestSearch('movie:2');
    await logged('movie:2', `${ERROR} The search starts again in 5 s (try 1 of 6).`);
    for (let attempts = 1; attempts < 6; attempts++) await nextTry('queue.search', attempts);
    const last = await logged('movie:2', `Search ended: ${ERROR} ladarr tried 6 times.`);
    expect(last).toMatchObject({ event: 'search_ended', level: 'error' });
    expect(await matching('movie:2', /starts again/)).toHaveLength(5);
  });

  it('writes each try of a send, and one stop after the last one', async () => {
    await start({
      onAcquisition: (event) => {
        // The client stops to answer after ladarr read the torrent.
        if (event.type === 'torrent') pipe.qbit.control.down = true;
      },
    });
    pipe.finder.requestSearch('movie:2');
    const first = await logged('movie:2', 'The send did not complete: the download client does not answer. The send starts again in 5 s (try 1 of 8).');
    expect(first).toMatchObject({ event: 'retry', level: 'warn' });
    for (let attempts = 1; attempts < 8; attempts++) await nextTry('queue.send', attempts);
    const stop = await logged('movie:2', 'Stopped: the download client does not answer. Try again.');
    expect(stop).toMatchObject({ event: 'blocked', level: 'error', code: 'client_unreachable' });
    expect(await matching('movie:2', /^The send did not complete: .* \(try [1-7] of 8\)\.$/)).toHaveLength(7);
    expect((await eventsOf('movie:2')).filter((event) => event === 'blocked')).toHaveLength(1);
    expectLineRules(await linesOf('movie:2'));
  });

  const fail = () => {
    throw new Error(ERROR);
  };

  it.each([
    ['import', 5, async () => {
      let armed = true;
      await downloading({ afterStep: (state) => {
        if (armed && state === 'staged') {
          armed = false;
          fail();
        }
      } });
      pipe.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    }],
    ['grab', 5, async () => {
      await start();
      await pipe.poller.pause();
      const entry = queued();
      vi.spyOn(pipe.queue, 'itemFor').mockImplementationOnce(fail);
      pipe.worker.enqueue({ type: 'queue.grab', payload: { entryIds: [entry.id] } });
    }],
    ['retry', 3, async () => {
      await start();
      await pipe.poller.pause();
      const entry = queued();
      vi.spyOn(pipe.queue, 'get').mockImplementationOnce(fail);
      pipe.worker.enqueue({ type: 'queue.retry', payload: { entryIds: [entry.id] } });
    }],
    ['local import', 3, async () => {
      await start();
      await pipe.poller.pause();
      const entry = queued();
      pipe.queue.enter(entry, 'searching', 'search started');
      vi.spyOn(pipe.clients, 'all').mockImplementationOnce(fail);
      pipe.worker.enqueue({ type: 'import.local', payload: { titleKey: entry.titleKey, entryIds: [entry.id] } });
    }],
    ['metadata refresh', 5, async () => {
      const tmdb = { details: async () => fail() } as unknown as Tmdb;
      await start({ handlers: ({ events }) => ({ 'metadata.refresh': metadataRefreshHandler({ tmdb, events }) }) });
      pipe.worker.enqueue({ type: 'metadata.refresh', payload: { key: 'movie:2' } });
    }],
  ] as const)('writes the next try of the step %s', async (step, tries, arrange) => {
    await arrange();
    const line = await logged('movie:2', `${ERROR} The ${step} starts again in 5 s (try 1 of ${tries}).`);
    expect(line).toMatchObject({ event: 'retry', level: 'warn' });
  });
});

describe('a release that ladarr rejects after it reads the torrent', () => {
  it('writes the rejection, then the release that it takes', async () => {
    await start();
    const bad = 'Movie.Name.2019.1080p.BluRay.x264-BAD';
    pipe.tracker.state.items = [{ ...movieItem(bad), seeders: 100, bad: true }, movieItem()];
    pipe.finder.requestSearch('movie:2');
    await logged('movie:2', /accepted the torrent/);
    const lines = await linesOf('movie:2');
    expect(lines.map((line) => [line.event, line.level, line.message])).toEqual([
      ['search_started', 'info', expect.any(String)],
      ['search', 'info', 'Tracker returned 2 releases for "Movie Name". Accepted: 2.'],
      ['release_rejected', 'warn', `Rejected "${bad}" from Tracker: The torrent is invalid.`],
      ['release_chosen', 'info', `Selected "${NAME}" from Tracker (BluRay 1080p, 11.7 GiB, 20 seeders).`],
      ['download_started', 'info', 'qBittorrent accepted the torrent. The download started.'],
    ]);
    expectLineRules(lines);
  });
});

describe('a search that the request budget or the indexer schedule delays', () => {
  it('says one time that the search reached the request limit', async () => {
    pipe = await startPipeline();
    series(14);
    pipe.tracker.state.items = [];
    const entries = pipe.finder.requestSearch('tv:1');
    const wait = 'The search waits: it reached the request limit of this run. It continues in the next run.';
    expect(await logged('tv:1:1x14', wait)).toMatchObject({ event: 'waiting', level: 'info' });
    await until(() => entries.every((entry) => entry.state.kind === 'waiting'));
    expect(await matching('tv:1:1x14', wait)).toHaveLength(1);
    // The next run continues the search, so it writes no new start.
    expect(await matching('tv:1:1x14', /^Search started: /)).toHaveLength(1);
  });

  it('says that no indexer is due', async () => {
    await start();
    pipe.db.data.titles['movie:2']!.meta.date = new Date().toISOString().slice(0, 10);
    pipe.tracker.state.items = [];
    const [entry] = pipe.finder.requestSearch('movie:2');
    await until(() => entry!.state.kind === 'waiting' && jobOf('queue.search')?.state === 'waiting' && jobOf('queue.search')!.runAt > Date.now());
    const asked = pipe.tracker.state.searches.length;
    // The scheduled run comes before the release day interval of the indexer ends.
    pipe.queue.updateItem(pipe.queue.itemFor(entry!)!, { nextAt: Date.now() - 1 });
    jobOf('queue.search')!.runAt = Date.now();
    const line = await logged('movie:2', new RegExp(`^Search ended: no indexer is due now\\. Next search: ${TIME}\\.$`));
    expect(line).toMatchObject({ event: 'search_ended', level: 'info' });
    expect(pipe.tracker.state.searches).toHaveLength(asked);
  });
});

describe('an indexer error in a season query', () => {
  it('reaches the log of each episode when another indexer answers', async () => {
    pipe = await startPipeline();
    series(2);
    const other = await startFakeTracker();
    other.state.fail = true;
    const base = indexer();
    pipe.db.data.indexers[2] = indexer({
      id: 2, baseUrl: `http://127.0.0.1:${other.port}/2/`,
      push: { sonarr: { ...base.push.sonarr!, name: 'Other' }, radarr: { ...base.push.radarr!, name: 'Other' } },
    });
    pipe.tracker.state.answer = (url) => (url.searchParams.has('ep') ? [] : [single(1), single(2)]);
    try {
      pipe.finder.requestSearch('tv:1');
      for (const id of ['tv:1:1x1', 'tv:1:1x2']) {
        const line = await logged(id, 'Tracker returned 2 releases for "Show Name" season 1. Accepted: 1. Other did not answer (status 500).');
        expect(line).toMatchObject({ event: 'search', level: 'warn' });
      }
    } finally {
      other.close();
    }
  });

  it('reaches the log of each episode when no indexer answers', async () => {
    pipe = await startPipeline();
    series(2);
    pipe.tracker.state.fail = true;
    pipe.finder.requestSearch('tv:1');
    await until(() => jobOf('queue.search')?.state === 'waiting' && jobOf('queue.search')!.attempts === 1);
    for (const id of ['tv:1:1x1', 'tv:1:1x2']) {
      expect(await messagesOf(id)).toEqual([expect.stringMatching(/^Search started: /), 'Tracker did not answer (status 500). The search starts again in 5 s (try 1 of 6).']);
    }
  });
});

describe('a step that waits', () => {
  // The line comes one time, also after many polls.
  async function waitsOnce(id: string, message: string) {
    const line = await logged(id, message);
    expect(line).toMatchObject({ event: 'waiting', level: 'info' });
    await quiet();
    expect(await matching(id, message)).toHaveLength(1);
  }

  it('says that a send waits for a download client', async () => {
    await start();
    pipe.db.data.downloadClients[0]!.enabled = false;
    pipe.finder.requestSearch('movie:2');
    await waitsOnce('movie:2', 'The send waits: no download client is available.');
    pipe.db.data.downloadClients[0]!.enabled = true;
    await logged('movie:2', /accepted the torrent/);
    expect(await matching('movie:2', /^The send waits/)).toHaveLength(1);
  });

  it('says that a send waits for a free download slot', async () => {
    await start();
    pipe.db.data.downloadClients[0]!.maxDownloads = 1;
    const second = released({ key: 'movie:3', tmdbId: 3, meta: { ...released().meta, tmdbId: 3, title: 'Other Movie', originalTitle: 'Other Movie' } });
    pipe.db.data.titles[second.key] = second;
    pipe.tracker.state.items = [movieItem(), movieItem('Other.Movie.2019.1080p.BluRay.x264-GRP')];
    const [first] = pipe.finder.requestSearch('movie:2');
    await until(() => stageOf(first!) === 'downloading');
    pipe.finder.requestSearch('movie:3');
    await waitsOnce('movie:3', 'The send waits for a free download slot in qBittorrent.');
  });

  it('says that a search waits for the data of a magnet link', async () => {
    await start();
    const hash = hashOf(NAME);
    vi.spyOn(pipe.indexers, 'download').mockResolvedValue({ magnet: `magnet:?xt=urn:btih:${hash}` });
    pipe.qbit.metadata.set(hash, null);
    pipe.finder.requestSearch('movie:2');
    const message = 'The search waits for qBittorrent to read the data of the magnet link.';
    expect(await logged('movie:2', message)).toMatchObject({ event: 'waiting', level: 'info' });
    // The client is asked each second.
    await quiet(2_200);
    expect(await matching('movie:2', message)).toHaveLength(1);
    pipe.qbit.metadata.set(hash, [`${NAME}/${NAME}.mkv`]);
    await logged('movie:2', /^Selected /);
    expect(await matching('movie:2', /^Search started: /)).toHaveLength(1);
  });

  it('says that the check of a download waits for a download client', async () => {
    await downloading();
    pipe.qbit.progress(hashOf(NAME), 0.4, 'error');
    await until(() => pipe.queue.get('movie:2')!.state.kind === 'blocked');
    pipe.db.data.downloadClients[0]!.enabled = false;
    api = await pipe.api();
    expect((await api.post('/queue/actions', { action: 'check_download', ids: ['movie:2'] })).status).toBe(200);
    await waitsOnce('movie:2', 'The check waits: no download client is available.');
  });

  it('says that an import waits for another import of the title', async () => {
    await downloading();
    pipe.db.data.imports.other = { id: 'other', hash: 'manual:other', titleKey: 'movie:2', steps: [], createdAt: Date.now(), sourceBase: pipe.folders.movies };
    pipe.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    await waitsOnce('movie:2', 'The import waits: another import of this title is open.');
  });

  it('says that an import waits for a download that is not complete', async () => {
    const entry = await downloading();
    await pipe.poller.pause();
    move(pipe.queue, entry, { stage: 'importing' }, 'test');
    const run = async () => {
      pipe.worker.enqueue({ type: 'import.run', payload: { hash: hashOf(NAME) } });
      await until(() => !jobOf('import.run'));
    };
    await run();
    await run();
    await waitsOnce('movie:2', 'The import waits: qBittorrent reports that the download is not complete.');
  });
});

describe('a download client that does not answer', () => {
  it('writes one line when it stops to answer, and one line when it answers again', async () => {
    await downloading();
    const lost = 'qBittorrent does not answer. ladarr checks it again.';
    const back = 'qBittorrent answers again. The download continues.';
    pipe.qbit.control.down = true;
    expect(await logged('movie:2', lost)).toMatchObject({ event: 'waiting', level: 'warn' });
    await quiet();
    pipe.qbit.control.down = false;
    expect(await logged('movie:2', back)).toMatchObject({ event: 'waiting', level: 'info' });
    await quiet();
    expect(await matching('movie:2', lost)).toHaveLength(1);
    expect(await matching('movie:2', back)).toHaveLength(1);
  });
});

describe('an import check that finds a problem', () => {
  const video = { [`${NAME}.mkv`]: 'video-data' };

  it.each([
    ['download_inside', 'path_outside_downloads', 'the files are outside the save folder of the download client', {}, video, '/etc'],
    ['files_found', 'file_not_found', 'no video file matches this item', {}, { 'readme.txt': 'text' }, undefined],
    ['staged', 'disk_full', 'the disk has no room for the file', { fs: { link: noLink('ENOSPC') } }, video, undefined],
  ] as const)('gives the name of the check %s in one line', async (check, code, problem, options, files, contentPath) => {
    const entry = await downloading(options);
    if (contentPath) pipe.qbit.torrents.get(hashOf(NAME))!.content_path = contentPath;
    pipe.complete(NAME, files);
    await until(() => entry.state.kind === 'blocked' && !jobOf('import.run'));
    const stops = (await linesOf('movie:2')).filter((line) => line.level !== 'info');
    expect(stops.map((line) => [line.event, line.level, line.message])).toEqual([['blocked', 'error', `Import stopped at the check "${check}": ${problem}.`]]);
    expect(stops[0]).toMatchObject({ code });
    expectLineRules(await linesOf('movie:2'));
  });
});

describe('priority and pause of the queue', () => {
  const shown = async (id: string) => (await linesOf(id)).map((line) => [line.event, line.level, line.message]);
  const user = (message: string) => ['user_action', 'info', message];

  it('records the priority that the user sets and removes', async () => {
    await start();
    pipe.db.data.queuePaused = true;
    api = await pipe.api();
    pipe.finder.requestSearch('movie:2');
    for (const action of ['priority', 'unpriority']) expect((await api.post('/queue/actions', { action, ids: ['movie:2'] })).status).toBe(200);
    expect(await shown('movie:2')).toEqual([user('The user set the priority.'), user('The user removed the priority.')]);
  });

  it('records the pause and the resume of the queue in each active item', async () => {
    await start();
    api = await pipe.api();
    series(2);
    queued();
    queued({ season: 1, number: 1 }, 'tv:1');
    pipe.queue.complete(queued({ season: 1, number: 2 }, 'tv:1'), 'imported');
    for (const paused of [true, false]) expect((await api.post('/queue/pause', { paused })).status).toBe(200);
    const both = [user('The user paused the queue.'), user('The user resumed the queue.')];
    expect(await shown('movie:2')).toEqual(both);
    expect(await shown('tv:1:1x1')).toEqual(both);
    expect(await shown('tv:1:1x2')).toEqual([]);
  });
});

describe('a title that enters the library', () => {
  const facts = (mediaType: MediaType, tmdbId: number) => ({
    ...(mediaType === 'movie' ? movie().meta : title().meta), mediaType, tmdbId,
    seasons: mediaType === 'tv' ? [{ seasonNumber: 1, episodeCount: 1, airDate: '2020-01-01' }] : [],
  });
  const tmdb = {
    details: async (mediaType: MediaType, id: number) => facts(mediaType, id),
    season: async () => [{ tmdbId: 101, season: 1, number: 1, name: 'Episode 1', airDate: '2020-01-01', runtime: 45 }],
    findSeriesByTvdb: async () => [{ tmdbId: 1 }],
  } as unknown as Tmdb;

  beforeEach(async () => {
    pipe = await startPipeline();
    pipe.db.data.settings.defaultRoots = { movie: 'movie', tv: 'tv' };
    api = await pipe.api({ tmdb });
  });

  // A call of one of the APIs that other apps use.
  async function compat(path: string, body: object) {
    const res = await fetch(`${api!.base.replace(/\/api$/, '')}${path}`, {
      method: 'POST', headers: { 'x-api-key': pipe.db.data.apiKey!, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
  }

  // A complete download of the movie that is in the client.
  function inClient() {
    const name = 'Movie upload';
    const hash = hashOf(name, ['Feature.mkv']);
    pipe.qbit.torrents.set(hash, {
      hash, name, size: 1_000, progress: 1, state: 'uploading', category: '', tags: '', save_path: pipe.folders.downloads,
      content_path: join(pipe.folders.downloads, name), dlspeed: 0, eta: 0, num_seeds: 1, num_leechs: 0, added_on: 1,
    });
    pipe.qbit.setFiles(hash, [{ name: `${name}/Feature.mkv`, size: 1_000, progress: 1 }]);
    return hash;
  }

  it.each([
    ['Seerr', 'movie:2', () => compat('/seerr/api/v1/request', { mediaType: 'movie', mediaId: 2 })],
    ['the Sonarr API', 'tv:1', () => compat('/sonarr/api/v3/series', { tvdbId: 55, qualityProfileId: 1, rootFolderPath: pipe.folders.tv, monitored: false, seasons: [] })],
    ['the Radarr API', 'movie:2', () => compat('/radarr/api/v3/movie', { tmdbId: 2, qualityProfileId: 1, rootFolderPath: pipe.folders.movies, monitored: false })],
    ['the migration', 'movie:2', async () => {
      pipe.db.data.ledger.row = {
        status: 'pending', app: 'radarr', sourceId: 1, title: 'Movie Name', year: 2019, key: null, error: null, updatedAt: 1,
        request: { mediaType: 'movie', tmdbId: 2, rootId: 'movie', folder: null, preset: null, paused: true, seriesType: 'standard', seasonOverrides: {} },
      };
      const handler = migrationImportHandler({ tmdb, events: pipe.events, save: async () => {}, enqueue: pipe.worker.enqueue });
      await handler.run({} as never, { signal: new AbortController().signal });
    }],
    ['a folder import', 'movie:2', async () => {
      mkdirSync(join(pipe.folders.movies, 'Movie Name (2019)'));
      writeFileSync(join(pipe.folders.movies, MOVIE_PATH), 'video-data');
      const res = await api!.post('/library/folders/adopt', { rootId: 'movie', folder: 'Movie Name (2019)', tmdbId: 2 });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }],
    ['a torrent upload', 'movie:2', async () => {
      const res = await fetch(`${api!.base}/library/movie:2/torrent`, {
        method: 'POST', headers: { cookie: api!.cookie, 'x-csrf-token': api!.csrfToken, 'content-type': 'application/x-bittorrent' },
        body: new Uint8Array(makeTorrent('Movie upload', ['Feature.mkv'])),
      });
      expect(res.status, await res.clone().text()).toBe(200);
    }],
    ['a download attach', 'movie:2', async () => {
      const res = await api!.post('/library/movie:2/attach', { hash: inClient() });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }],
    ['an import', 'movie:2', async () => {
      const inbox = join(pipe.dir, 'inbox');
      mkdirSync(inbox);
      writeFileSync(join(inbox, 'Movie.Name.2019.1080p.mkv'), 'video-data');
      const res = await api!.post('/import/source', { path: inbox, mediaType: 'movie', tmdbId: 2 });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      await until(() => pipe.importStatus.run(res.body.id)?.finished);
    }],
  ] as const)('says that it came by %s', async (source, key, add) => {
    await add();
    const added = (await linesOf(key)).filter((line) => line.event === 'added');
    expect(added.map((line) => [line.level, line.message])).toEqual([['info', `Added to the library by ${source} with profile 1080p.`]]);
  });
});

describe('a change of the library files', () => {
  const FILES = {
    movie: [MOVIE_PATH],
    tv: [1, 2].map((number) => `Show Name (2020)/Season 01/Show Name - S01E0${number}.mkv`),
  };

  // A title with its files on the disk and in the records.
  async function withFiles(mediaType: 'movie' | 'tv') {
    pipe = await startPipeline();
    const paths = FILES[mediaType];
    const folder = paths[0]!.split('/')[0]!;
    const item = mediaType === 'movie'
      ? released({ folder, fileId: 'file-0' })
      : title({ rootId: 'tv', folder, episodes: paths.map((_, index) => episode(1, index + 1, '2020-01-01', { fileId: `file-${index}` })) });
    pipe.db.data.titles[item.key] = item;
    const root = mediaType === 'movie' ? pipe.folders.movies : pipe.folders.tv;
    paths.forEach((path, index) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'library-data');
      const info = statSync(join(root, path));
      pipe.db.data.files[`file-${index}`] = { id: `file-${index}`, titleKey: item.key, path, sizeBytes: info.size, mtimeMs: info.mtimeMs, episodes: mediaType === 'movie' ? [] : [{ season: 1, number: index + 1 }], missing: false, addedAt: 1 };
    });
    return { item, paths, root };
  }

  it.each(['movie', 'tv'] as const)('says one time that a scan found a missing file of a %s', async (mediaType) => {
    const { item, paths, root } = await withFiles(mediaType);
    rmSync(join(root, paths[0]!));
    const scan = () => libraryScanHandler({ events: pipe.events, queue: pipe.queue }).run({ payload: { key: item.key } } as never, { signal: new AbortController().signal });
    await scan();
    await scan();
    expect((await linesOf(item.key)).map((line) => [line.event, line.level, line.message])).toEqual([
      ['file_missing', 'warn', `The file "${paths[0]}" is missing from the library folder.`],
    ]);
  });

  it.each(['movie', 'tv'] as const)('records each file of a %s that the user deleted', async (mediaType) => {
    const { item, paths } = await withFiles(mediaType);
    api = await pipe.api();
    const preview = (await api.post('/library/plans', { action: 'delete_files', keys: [item.key] })).body as PlanPreview;
    expect((await api.post(`/library/plans/${preview.planId}/apply`)).status).toBe(200);
    expect((await linesOf(item.key)).map((line) => [line.event, line.level, line.message]).sort()).toEqual(
      paths.map((path) => ['user_action', 'info', `The user deleted the file "${path}" from the library.`]),
    );
  });
});

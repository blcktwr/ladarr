import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { closeLog } from '../../src/core/log.ts';
import { metadataRefreshHandler } from '../../src/jobs/metadata-refresh.ts';
import { queueInitialHandler } from '../../src/jobs/queue-initial.ts';
import { createQueue, stageOf } from '../../src/library/downloads/queue.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { expectLineRules, linesOf, logged, matching, messagesOf, startLogs } from '../helpers/test-logs.ts';
import { noLink } from '../helpers/test-import.ts';
import { hashOf, makeTorrent, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { entryOf, move } from '../helpers/test-queue.ts';
import type { EpisodeMeta, Title, TitleMeta, Tmdb } from '../../src/types.ts';

// A test waits for several steps. Each wait for a line ends first, and shows the lines that the item has.
vi.setConfig({ testTimeout: 15_000 });

type Pipe = Awaited<ReturnType<typeof startPipeline>>;
let pipe: Pipe | undefined;
let api: Awaited<ReturnType<Pipe['api']>> | undefined;
let logs: ReturnType<typeof startLogs>;
beforeEach(() => {
  logs = startLogs();
});
afterEach(async () => {
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
  await logs.stop();
});

const NAME = 'Movie.Name.2019.1080p.BluRay-GRP';
const CAM = 'Movie.Name.2019.CAM-GRP';
const MOVIE_PATH = 'Movie Name (2019)/Movie Name (2019).mkv';
const released = (extra: Partial<Title> = {}) => movie({ rootId: 'movie', manualRelease: true, meta: { ...movie().meta, date: '2019-06-01' }, ...extra });

async function start(options: Parameters<typeof startPipeline>[0] = {}) {
  pipe = await startPipeline(options);
  api = await pipe.api();
  const film = released();
  pipe.db.data.titles[film.key] = film;
  pipe.tracker.state.items = [{ title: NAME, size: 100 * 120 * MIB }];
  return film;
}

const entryNow = () => pipe!.queue.get('movie:2')!;
const at = (stage: string) => () => pipe!.queue.get('movie:2') && stageOf(entryNow()) === stage;

async function downloading(options: Parameters<typeof startPipeline>[0] = {}) {
  const film = await start(options);
  pipe!.finder.requestSearch(film.key);
  await until(at('downloading'));
  // The line of the last step is in the file before a test counts the lines.
  await logged('movie:2', /accepted the torrent/);
  return film;
}

// A torrent that is in the client already, added by hand.
function seed(name: string, progress: number, files = [`${name}.mkv`]) {
  const hash = hashOf(name, files);
  pipe!.qbit.torrents.set(hash, {
    hash, name, size: 1_000_000, progress, state: progress === 1 ? 'uploading' : 'downloading', category: 'personal', tags: '',
    save_path: pipe!.folders.downloads, content_path: join(pipe!.folders.downloads, name), dlspeed: 0, eta: 0, num_seeds: 1, num_leechs: 0, added_on: 1,
  });
  pipe!.qbit.setFiles(hash, files.map((file) => ({ name: `${name}/${file}`, size: 1000, progress })));
  return hash;
}

// A file of the library, on the disk and in the records.
function libraryFile(film: Title, path: string, extra: object = {}) {
  const absolute = join(pipe!.folders.movies, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, 'library-data');
  const info = statSync(absolute);
  pipe!.db.data.files.old = { id: 'old', titleKey: film.key, path, sizeBytes: info.size, mtimeMs: info.mtimeMs, episodes: [], missing: false, addedAt: 1, ...extra };
  film.folder = 'Movie Name (2019)';
  film.fileId = 'old';
  return { sizeBytes: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino };
}

describe('metadata lines', () => {
  const meta = (extra: Partial<TitleMeta> = {}): TitleMeta => ({ ...title().meta, seasons: [{ seasonNumber: 1, episodeCount: 3, airDate: '2020-01-01' }], ...extra });
  const metas = (episodes: ReturnType<typeof episode>[]): EpisodeMeta[] => episodes.map(({ override: _override, fileId: _fileId, ...item }) => item);
  const tmdbOf = (facts: TitleMeta, episodes: EpisodeMeta[]) => ({
    details: async () => structuredClone(facts),
    season: async (_id: number, number: number) => structuredClone(episodes.filter((item) => item.season === number)),
  }) as unknown as Tmdb;

  async function refresh(stored: Title, facts: TitleMeta, episodes: EpisodeMeta[] = []) {
    const db = await open('unused.json');
    db.data.titles[stored.key] = stored;
    const run = () => metadataRefreshHandler({ tmdb: tmdbOf(facts, episodes), events: createEvents() }).run({ payload: { key: stored.key } } as never, { signal: new AbortController().signal });
    await run();
    return run;
  }
  const shown = async (key: string) => (await linesOf(key)).map((line) => [line.event, line.level, line.message]);

  it('says that TMDB loaded a movie', async () => {
    const film = movie({ metaLoadedAt: null });
    await refresh(film, structuredClone(movie().meta));
    expect(await shown(film.key)).toEqual([['metadata', 'info', 'TMDB loaded the metadata.']]);
  });

  it.each([
    [[episode(1, 1), episode(1, 2), episode(2, 1)], 'TMDB loaded 3 episodes in 2 seasons.'],
    [[episode(1, 1)], 'TMDB loaded 1 episode in 1 season.'],
  ])('counts the episodes of a series that TMDB loaded first: %#', async (episodes, message) => {
    const facts = meta({ seasons: [...new Set(episodes.map(({ season }) => season))].map((seasonNumber) => ({ seasonNumber, episodeCount: episodes.filter(({ season }) => season === seasonNumber).length, airDate: '2020-01-01' })) });
    const series = title({ metaLoadedAt: null, episodesLoadedAt: null, episodes: [] });
    await refresh(series, facts, metas(episodes));
    expect(await shown(series.key)).toEqual([['metadata', 'info', message]]);
  });

  const base = () => [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`));
  const date = { region: 'US', kind: 'digital' as const, date: '2019-06-01' };

  it.each([
    ['the title', { facts: meta({ title: 'New Name' }), episodes: base() }, 'TMDB changed the metadata: the title.'],
    ['the release dates', { facts: meta({ releaseDates: [date] }), episodes: base() }, 'TMDB changed the metadata: the release dates.'],
    ['new episodes', { facts: meta(), episodes: [...base(), episode(1, 4), episode(1, 5)] }, 'TMDB changed the metadata: 2 new episodes.'],
    ['removed episodes', { facts: meta(), episodes: base().slice(0, 1) }, 'TMDB changed the metadata: 2 removed episodes.'],
    ['the air dates', { facts: meta(), episodes: base().map((item) => ({ ...item, airDate: '2020-02-01' })) }, 'TMDB changed the metadata: the air dates.'],
    ['two facts', { facts: meta({ title: 'New Name' }), episodes: base().map((item) => ({ ...item, airDate: '2020-02-01' })) }, /^TMDB changed the metadata: the title(, | and )the air dates\.$/],
  ])('lists what a refresh changed: %s', async (_name, { facts, episodes }, message) => {
    const series = title({ metaLoadedAt: 1, meta: meta(), episodes: base() });
    const again = await refresh(series, facts, metas(episodes));
    const expected = [['metadata', 'info', typeof message === 'string' ? message : expect.stringMatching(message)]];
    expect(await shown(series.key)).toEqual(expected);
    // The next refresh finds the same facts.
    await again();
    expect(await shown(series.key)).toEqual(expected);
  });

  it('writes no line for a refresh with no change of these facts', async () => {
    const series = title({ metaLoadedAt: 1, meta: meta(), episodes: base() });
    await refresh(series, meta({ votes: 12, rating: 7 }), metas(base()));
    await closeLog();
    expect(await shown(series.key)).toEqual([]);
  });

  it.each([
    ['movie', () => movie({ rootId: 'movie', metaLoadedAt: null }), 'The search waits for the TMDB metadata.'],
    ['series', () => title({ rootId: 'tv', episodesLoadedAt: null }), 'The search waits for the episode list from TMDB.'],
  ])('says one time that the first search of a %s waits, and that it did not start after the last try', async (_name, make, wait) => {
    pipe = await startPipeline({ handlers: ({ queue, finder }) => ({ 'queue.initial': queueInitialHandler({ queue, finder }) }) });
    const item = make();
    pipe.db.data.titles[item.key] = item;
    pipe.worker.enqueue({ type: 'queue.initial', payload: { key: item.key }, dedupeKey: `initial:${item.key}` });
    const job = () => Object.values(pipe!.db.data.jobs).find((one) => one.type === 'queue.initial')!;
    const tried = (attempts: number) => until(() => job().state !== 'running' && job().attempts === attempts);

    await tried(1);
    for (const attempts of [2, 3]) {
      job().runAt = Date.now();
      await tried(attempts);
    }
    expect(await shown(item.key)).toEqual([['metadata', 'info', wait]]);

    Object.assign(job(), { attempts: 9, runAt: Date.now() });
    await until(() => job().state === 'failed');
    expect(await shown(item.key)).toEqual([
      ['metadata', 'info', wait],
      ['metadata', 'error', 'The search did not start: the metadata did not load after 10 tries.'],
    ]);
  });
});

describe('download started', () => {
  const startedLine = async (message: string) => expect(await logged('movie:2', message)).toMatchObject({ event: 'download_started', level: 'info' });

  it('says that the download is complete already', async () => {
    const film = await start();
    const add = pipe!.qbit.torrents.set.bind(pipe!.qbit.torrents);
    pipe!.qbit.torrents.set = (hash, torrent) => add(hash, { ...torrent, progress: 1, state: 'uploading' });
    pipe!.finder.requestSearch(film.key);
    await startedLine('qBittorrent accepted the torrent. The download is already complete.');
  });

  it('says that the torrent of the user is in the client already', async () => {
    await start();
    const name = 'Movie upload';
    pipe!.db.data.queuePaused = true;
    const res = await fetch(`${api!.base}/library/movie:2/torrent`, {
      method: 'POST', headers: { cookie: api!.cookie, 'x-csrf-token': api!.csrfToken, 'content-type': 'application/x-bittorrent' },
      body: new Uint8Array(makeTorrent(name, ['Feature.mkv'])),
    });
    expect(res.status).toBe(200);
    // The user adds the torrent to the client before ladarr sends it.
    seed(name, 0.4, ['Feature.mkv']);
    pipe!.db.data.queuePaused = false;
    await startedLine('qBittorrent has the torrent already. It belongs to the user. The download continues.');
  });

  it('names the download that ladarr attached', async () => {
    const film = await start();
    seed(NAME, 0.4);
    pipe!.finder.requestSearch(film.key);
    await startedLine(`ladarr attached the download "${NAME}" from qBittorrent.`);
  });

  it('says that the client lists the torrent after the send', async () => {
    await start();
    const hash = seed(NAME, 0.4);
    const entry = pipe!.queue.ensure('movie:2', null, null);
    pipe!.queue.request(entry, 'search requested');
    Object.assign(entry, { transferHash: hash, clientId: 'client-1' });
    pipe!.db.data.sentTorrents[hash] = Date.now();
    pipe!.queue.enter(entry, 'sending', 'sending to the client');
    await startedLine('qBittorrent lists the torrent. The download started.');
  });

  it('says that the download continues after a retry', async () => {
    await downloading();
    const hash = hashOf(NAME);
    pipe!.qbit.progress(hash, 0.4, 'error');
    expect(await logged('movie:2', 'Stopped: the download client reports an error for this torrent. Try again.')).toMatchObject({ event: 'blocked', level: 'error', code: 'client_error' });
    pipe!.qbit.progress(hash, 0.4);
    expect((await api!.post('/queue/actions', { action: 'check_download', ids: ['movie:2'] })).status).toBe(200);
    await startedLine('qBittorrent has the torrent. The download continues.');
    expect(await matching('movie:2', /^Stopped: /)).toHaveLength(1);
  });
});

describe('import completed', () => {
  async function imported(options: Parameters<typeof startPipeline>[0], arrange: (film: Title) => void = () => {}) {
    const film = await downloading(options);
    arrange(film);
    pipe!.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    await until(at('available'));
    return (await linesOf('movie:2')).find((line) => line.event === 'import_completed')!.message;
  }

  it('says that the file is a copy', async () => {
    expect(await imported({ fs: { link: noLink('EXDEV') } })).toBe(`Imported to "${MOVIE_PATH}" (copy, validation: ffprobe).`);
  });

  it('says that the check of the file was basic', async () => {
    expect(await imported({ probe: async () => ({ ok: 'skipped' }) })).toBe(`Imported to "${MOVIE_PATH}" (hard link, validation: basic).`);
  });

  it('says that it replaced the file with the same name', async () => {
    const message = await imported({}, (film) => libraryFile(film, MOVIE_PATH, { download: { clientId: 'client-1', hash: hashOf(NAME), external: false } }));
    expect(message).toBe(`Imported to "${MOVIE_PATH}" (hard link, validation: ffprobe). Replaced the previous file.`);
  });

  it('names the file that an import by hand replaced', async () => {
    const film = await start();
    libraryFile(film, 'Movie Name (2019)/old.mkv');
    pipe!.queue.request(pipe!.queue.ensure(film.key, null, null), 'search requested');
    const inbox = join(pipe!.dir, 'inbox');
    mkdirSync(inbox);
    writeFileSync(join(inbox, 'Movie.Name.2019.1080p.mkv'), 'video-data');
    expect((await api!.post('/import/folder', { titleKey: film.key, path: inbox, replace: true })).status).toBe(202);
    const line = await logged('movie:2', `Imported by hand to "${MOVIE_PATH}" (hard link, validation: ffprobe). Replaced "Movie Name (2019)/old.mkv".`);
    expect(line).toMatchObject({ event: 'import_completed', level: 'info' });
  });

  it.each(['search', 'retry'])('says that the %s found the file in the library', async (path) => {
    const film = await start();
    const identity = libraryFile(film, MOVIE_PATH);
    pipe!.db.data.files.old!.association = { source: 'automatic', originalName: MOVIE_PATH, numberingRevision: 0, identity };
    if (path === 'search') await api!.post('/queue/search', { titleKey: film.key });
    else {
      const entry = pipe!.queue.ensure(film.key, null, null);
      pipe!.queue.request(entry, 'search requested');
      pipe!.worker.enqueue({ type: 'queue.retry', payload: { entryIds: [entry.id] } });
    }
    await until(at('available'));
    const line = await logged('movie:2', `The file "${MOVIE_PATH}" is in the library. No download is necessary.`);
    expect(line).toMatchObject({ event: 'import_completed', level: 'info' });
    expect(pipe!.tracker.state.searches).toEqual([]);
  });
});

describe('blocked', () => {
  const BLOCKS = [
    ['all_rejected', 'ladarr accepted no release', 'Select a release, or try again.'],
    ['no_results', '3 searches found no release', 'Try again.'],
    ['no_indexers', 'no indexer is available', 'Add an indexer, then try again.'],
    ['pack_partial', 'the pack does not hold every episode', 'Search other seasons, or select a release.'],
    ['numbering_required', 'the release numbers these episodes in a different way', 'Save the episode map.'],
    ['file_unmapped', 'ladarr cannot match a file to this item', 'Map the file.'],
    ['coverage_unknown', 'the files do not identify this episode', 'Map the files.'],
    ['file_unreadable', 'the file is damaged or not a video', 'Select a different release.'],
    ['file_invalid', 'the file changed or has no video data', 'Map the file.'],
    ['file_not_found', 'no video file matches this item', 'Map the file.'],
    ['destination_exists', 'a file with this name is in the library folder, and ladarr did not replace it', 'Replace the file, or rename it.'],
    ['destination_outside_root', 'the destination is outside the library folder', 'Change the library settings.'],
    ['disk_full', 'the disk has no room for the file', 'Free some space, then try again.'],
    ['permission_denied', 'ladarr cannot write in the library folder', 'Correct the permissions, then try again.'],
    ['copy_incomplete', 'the copy is not complete', 'Try again.'],
    ['import_failed', 'a file error occurred', 'Try again.'],
    ['path_outside_downloads', 'the files are outside the save folder of the download client', 'Correct the client settings.'],
    ['download_not_found', 'ladarr cannot read the download folder', 'Make sure that ladarr and the client use the same path.'],
    ['root_unavailable', 'the library folder is missing, or its disk is not mounted', 'Connect the disk, then try again.'],
    ['title_unavailable', 'the title is not in the library', 'Add the title again.'],
    ['torrent_exists', 'the torrent is in the client already, and ladarr did not add it', 'Attach the download.'],
    ['torrent_in_use', 'a different title uses this torrent', 'Select a different release.'],
    ['torrent_missing', 'the torrent is not in the client', 'Try again.'],
    ['client_error', 'the download client reports an error for this torrent', 'Try again.'],
    ['client_missing', 'no download client is configured', 'Add a download client.'],
    ['client_unreachable', 'the download client does not answer', 'Try again.'],
    ['client_rejected', 'the download client rejects the login', 'Correct the client settings.'],
    ['upload_source_missing', 'the torrent file is missing', 'Upload it again.'],
    ['invalid_torrent', 'the torrent is not valid', 'Select a different release.'],
    ['no_download_link', 'the release has no download link', 'Select a different release.'],
    ['indexer_unavailable', 'the indexer does not answer', 'Try again.'],
    ['indexer_rejected', 'the indexer rejects the API key', 'Sync the indexers.'],
    ['grab_failed', 'the release did not reach the client', 'Try again.'],
    ['too_many_attempts', 'too many releases did not download', 'Select a release, or try again.'],
    ['job_removed', 'the user removed the job', 'Try again.'],
  ] as const;

  it.each(BLOCKS)('writes one line for a block with %s, also with no line from the caller', async (code, problem, action) => {
    const db = await open('unused.json');
    db.data.titles['movie:2'] = released();
    const queue = createQueue(createEvents(), () => {});
    const entry = queue.ensure('movie:2', null, null);
    queue.request(entry, 'search requested');
    move(queue, entry, { stage: 'searching', reason: { code, detail: 'the detail' } }, 'test');

    const lines = await linesOf('movie:2');
    expect(lines.map((line) => line.message)).toEqual([`Stopped: ${problem}. ${action}`]);
    expect(lines[0]).toMatchObject({ event: 'blocked', level: 'error', code, detail: 'the detail' });
    expectLineRules(lines);
  });

  it('uses the import form with the detail for a stop of an import that has no check', async () => {
    const film = await start();
    mkdirSync(join(pipe!.folders.movies, 'Movie Name (2019)'), { recursive: true });
    writeFileSync(join(pipe!.folders.movies, MOVIE_PATH), '');
    film.folder = 'Movie Name (2019)';
    const entry = pipe!.queue.ensure(film.key, null, null);
    pipe!.queue.request(entry, 'search requested');
    pipe!.worker.enqueue({ type: 'queue.retry', payload: { entryIds: [entry.id] } });
    await until(() => entry.state.kind === 'blocked');

    const lines = await linesOf('movie:2');
    expect(lines.map((line) => [line.event, line.level, line.message])).toEqual([['blocked', 'error', 'Import stopped: the file is damaged or not a video (empty).']]);
    expect(lines[0]).toMatchObject({ code: 'file_unreadable' });
  });
});

describe('user actions', () => {
  const act = async (action: string) => expect((await api!.post('/queue/actions', { action, ids: ['movie:2'] })).status).toBe(200);
  // The lines that a step added to the log of the movie.
  const added = async (step: () => Promise<unknown>) => {
    const before = (await linesOf('movie:2')).length;
    await step();
    return (await linesOf('movie:2')).slice(before).map((line) => [line.event, line.level, line.message]);
  };
  const user = (message: string) => ['user_action', 'info', message];

  // The preview of a change, and then the change.
  async function confirm(path: string, body: object) {
    const preview = await api!.post(path, { ...body, preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const applied = await api!.post(path, { ...preview.body, ...body });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  }

  it('records a pause and a resume of an item', async () => {
    await downloading();
    expect(await added(() => act('pause'))).toEqual([user('The user paused the item.')]);
    expect(await added(() => act('resume'))).toEqual([user('The user resumed the item.')]);
  });

  it('records the release that the user selected', async () => {
    const film = await start();
    pipe!.tracker.state.items = [{ title: CAM, size: 100 * 120 * MIB, files: [`${CAM}.mkv`] }];
    pipe!.finder.requestSearch(film.key);
    await until(() => entryNow().state.kind === 'blocked');
    expect((await api!.post('/queue/entries/movie:2/releases/grab', { indexerId: 1, guid: CAM })).status).toBe(202);
    await logged('movie:2', /accepted the torrent/);
    expect(await matching('movie:2', `The user selected the release "${CAM}".`)).toMatchObject([{ event: 'user_action', level: 'info' }]);
  });

  it('records the file that the user selected', async () => {
    const film = await start();
    const files = { 'extras/behind-the-scenes.mkv': 'x'.repeat(5_000), 'Movie.mkv': 'the-film' };
    const hash = seed(NAME, 1, Object.keys(files));
    pipe!.complete(NAME, files, hash);
    pipe!.finder.requestSearch(film.key);
    await until(() => entryNow().state.kind === 'blocked');
    await confirm('/queue/entries/movie:2/match', { file: 'Movie.mkv' });
    await until(at('available'));
    expect(await matching('movie:2', 'The user selected the file "Movie.mkv".')).toMatchObject([{ event: 'user_action', level: 'info' }]);
  });

  it('records a download that the user attached to a title', async () => {
    await start();
    // The route takes a complete download only. The paused queue holds the import that follows.
    pipe!.db.data.queuePaused = true;
    const hash = seed(NAME, 1);
    expect((await api!.post('/library/movie:2/attach', { hash })).status).toBe(200);
    expect(await messagesOf('movie:2')).toEqual([`The user attached the download "${NAME}" from qBittorrent.`]);
    expect(await linesOf('movie:2')).toMatchObject([{ event: 'user_action', level: 'info' }]);
  });

  it('records a download that the user attached to a queue item', async () => {
    const film = await start();
    pipe!.tracker.state.items = [];
    pipe!.finder.requestSearch(film.key);
    await until(() => entryNow().state.kind === 'waiting');
    await logged('movie:2', /^Search ended: /);
    const hash = seed(NAME, 0.4);
    expect(await added(() => confirm('/queue/entries/movie:2/attach', { hash, confirmOwner: true, confirmTitle: true })))
      .toEqual([user(`The user attached the download "${NAME}" from qBittorrent.`)]);
  });

  it('records a torrent that the user uploaded', async () => {
    await start();
    pipe!.db.data.queuePaused = true;
    const res = await fetch(`${api!.base}/library/movie:2/torrent`, {
      method: 'POST', headers: { cookie: api!.cookie, 'x-csrf-token': api!.csrfToken, 'content-type': 'application/x-bittorrent' },
      body: new Uint8Array(makeTorrent('Movie upload', ['Feature.mkv'])),
    });
    expect(res.status).toBe(200);
    expect((await linesOf('movie:2')).map((line) => [line.event, line.level, line.message])).toEqual([user('The user uploaded the torrent "Movie upload".')]);
  });

  it('records a torrent that the user removed from the client', async () => {
    await downloading();
    pipe!.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    await until(at('available'));
    await logged('movie:2', /^Imported to /);
    expect(await added(() => act('remove_torrent'))).toEqual([user('The user removed the torrent from qBittorrent. The data stays on the disk.')]);
  });

  it('records a replace of the library file that the user asked for, after a stop with the name of the file', async () => {
    await downloading();
    mkdirSync(join(pipe!.folders.movies, 'Movie Name (2019)'), { recursive: true });
    writeFileSync(join(pipe!.folders.movies, MOVIE_PATH), 'someone else');
    pipe!.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    await logged('movie:2', `Import stopped at the check "destination_free": a file with this name is in the library folder, and ladarr did not replace it (${MOVIE_PATH}).`);
    await confirm('/queue/actions', { action: 'replace', ids: ['movie:2'] });
    await until(at('available'));
    expect(await matching('movie:2', 'The user asked to replace the library file.')).toMatchObject([{ event: 'user_action', level: 'info' }]);
  });

  it('records the new episode numbers that the user applied', async () => {
    pipe = await startPipeline();
    await pipe.worker.pause();
    pipe.poller.stop();
    api = await pipe.api();
    const range = { season: 1, from: 13, to: 23, releaseSeason: 2, releaseFrom: 1 };
    const series = title({ rootId: 'tv', episodes: Array.from({ length: 23 }, (_, index) => episode(1, index + 1)), numbering: { revision: 0, ranges: [] } });
    pipe.db.data.titles[series.key] = series;
    const hash = seed('Show.Name.S02.1080p.WEB-DL-GRP', 1, ['Show.Name.S02E01.mkv']);
    pipe.db.data.queue['tv:1:1x13'] = entryOf({
      id: 'tv:1:1x13', titleKey: series.key, season: 1, number: 13, stage: 'importing', reason: { code: 'numbering_required' },
      numbering: { revision: 0, ranges: [] }, transferHash: hash, clientId: 'client-1',
    });
    expect((await api.patch('/library/tv:1', { numbering: { revision: 0, ranges: [range] } })).status).toBe(200);
    await confirm('/queue/actions', { action: 'apply_numbering', ids: ['tv:1:1x13'] });
    expect((await linesOf('tv:1:1x13')).map((line) => [line.event, line.level, line.message])).toEqual([user('The user applied the new episode numbers.')]);
  });

  it('records an episode that the user discarded, in the log of the title', async () => {
    pipe = await startPipeline();
    api = await pipe.api();
    const series = title({ rootId: 'tv', episodes: [episode(1, 1), episode(1, 2)] });
    pipe.db.data.titles[series.key] = series;
    pipe.queue.request(pipe.queue.ensure(series.key, 1, 2), 'search requested');
    expect((await api.del('/library/tv:1/episodes/1/2')).status).toBe(200);
    expect(await matching('tv:1', 'The user discarded the episode.')).toMatchObject([{ event: 'user_action', level: 'info', itemId: 'tv:1:1x2' }]);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { open, set, withDefaults } from '../../src/core/db.ts';
import { entryOf } from '../helpers/test-queue.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { hashOf, MIB, until } from '../helpers/test-pipeline.ts';
import { CLIENT, dead, importEpisode, importMovie, importPack, removals, requests, row } from '../helpers/test-deleted.ts';
import { addMovie, fetched, jobsIdle, offer, probeData, startLibrary, sync, type Library } from '../helpers/test-upgrade.ts';

let library: Library | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await library?.pipe.stop();
  library = undefined;
});

const start = async (...args: Parameters<typeof startLibrary>) => (library = await startLibrary(...args));

const MOVIE = 'Movie.Name.2019.1080p.BluRay.x264-DUAL';
const EPISODE = 'Show.Name.S01E01.1080p.WEB-DL-DUAL';
const DUB = { audio: ['en', 'ja'] as ('en' | 'ja')[] };
const movieHash = hashOf(MOVIE);

// The new download of a release ends, and the import finishes.
async function finish(lib: Library, name: string, hash = hashOf(name)) {
  lib.pipe.complete(name, { [`${name}.mkv`]: 'new-data' }, hash);
  await until(() => Object.values(lib.pipe.db.data.files).some((file) => file.download?.hash === hash) &&
    Object.values(lib.pipe.db.data.queue).every((entry) => entry.state.kind === 'available'));
  await jobsIdle(lib);
}

// The movie is in the library from a torrent, and the RSS sync takes a release with one more audio language.
async function upgradeMovie(lib: Library) {
  const imported = await importMovie(lib.pipe);
  lib.probes.set(join(lib.pipe.folders.movies, imported.file.path), probeData());
  lib.autoUpgrade.audio = true;
  await sync(lib, offer(MOVIE, DUB));
  await until(() => stageOf(imported.entry) === 'downloading');
  expect(imported.entry.release).toMatchObject({ title: MOVIE });
  await finish(lib, MOVIE);
  return imported;
}

describe('the import of an upgrade', () => {
  it('replaces the library file of a movie, and the old torrent continues to seed', async () => {
    const lib = await start();
    const { title: item, hash, file } = await upgradeMovie(lib);
    const folder = join(lib.pipe.folders.movies, 'Movie Name (2019)');

    const files = Object.values(lib.pipe.db.data.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: file.path, download: { clientId: CLIENT, hash: movieHash, name: MOVIE } });
    expect(item.fileId).toBe(files[0]!.id);
    expect(readdirSync(folder)).toEqual(['Movie Name (2019).mkv']);
    expect(readFileSync(join(lib.pipe.folders.movies, file.path), 'utf8')).toBe('new-data');

    await lib.pipe.watch.tick();
    await lib.pipe.watch.tick();
    expect(lib.pipe.qbit.torrents.has(hash)).toBe(true);
    expect(removals(lib.pipe)).toEqual([]);
  }, 20_000);

  it('leaves only the new file when the new video has another extension', async () => {
    const lib = await start({ audio: true });
    const { title: item } = addMovie(lib, { path: 'Movie Name (2019)/Movie Name (2019).mp4' });
    const name = 'Movie.Name.2019.1080p.WEB-DL.x264-DUAL';
    const folder = join(lib.pipe.folders.movies, 'Movie Name (2019)');

    await sync(lib, offer(name, DUB));
    await until(() => lib.pipe.qbit.torrents.has(hashOf(name)));
    await finish(lib, name);

    expect(readdirSync(folder)).toEqual(['Movie Name (2019).mkv']);
    expect(readFileSync(join(folder, 'Movie Name (2019).mkv'), 'utf8')).toBe('new-data');
    const files = Object.values(lib.pipe.db.data.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: 'Movie Name (2019)/Movie Name (2019).mkv', download: { hash: hashOf(name) } });
    expect(item.fileId).toBe(files[0]!.id);
  }, 20_000);

  it('replaces the library file of an episode', async () => {
    const lib = await start();
    const { title: series, hash, file } = await importEpisode(lib.pipe);
    lib.probes.set(join(lib.pipe.folders.tv, file.path), probeData());
    lib.autoUpgrade.audio = true;

    await sync(lib, offer(EPISODE, DUB));
    await until(() => lib.pipe.qbit.torrents.has(hashOf(EPISODE)));
    await finish(lib, EPISODE);

    const files = Object.values(lib.pipe.db.data.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: file.path, download: { hash: hashOf(EPISODE) } });
    expect(series.episodes[0]!.fileId).toBe(files[0]!.id);
    expect(readFileSync(join(lib.pipe.folders.tv, file.path), 'utf8')).toBe('new-data');
    expect(lib.pipe.qbit.torrents.has(hash)).toBe(true);
    expect(removals(lib.pipe)).toEqual([]);
  }, 20_000);

  it('replaces single episodes with a season pack, and removes each old torrent when the tracker deletes it', async () => {
    const lib = await start();
    const { pipe } = lib;
    const singles = [1, 2, 3].map((number) => `Show.Name.S01E0${number}.1080p.WEB-DL-GRP`);
    const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`)) });
    pipe.db.data.titles[series.key] = series;
    pipe.tracker.state.items = singles.map((name) => ({ title: name, size: 60 * 45 * MIB }));
    const entries = pipe.finder.requestSearch(series.key);
    await until(() => entries.every((entry) => stageOf(entry) === 'downloading'));
    singles.forEach((name, index) => pipe.complete(name, { [`${name}.mkv`]: `old-${index + 1}` }, hashOf(name)));
    await until(() => entries.every((entry) => stageOf(entry) === 'available'));
    for (const file of Object.values(pipe.db.data.files)) lib.probes.set(join(pipe.folders.tv, file.path), probeData());
    const old = singles.map((name) => hashOf(name));

    const pack = offer('Show.Name.S01.1080p.WEB-DL-NEW');
    const packHash = hashOf(pack.title, pack.files);
    lib.autoUpgrade.pack = true;
    await sync(lib, pack);
    await until(() => pipe.qbit.torrents.has(packHash));
    pipe.complete(pack.title, Object.fromEntries(pack.files!.map((file, index) => [file, `new-${index + 1}`])), packHash);
    await until(() => Object.values(pipe.db.data.files).every((file) => file.download?.hash === packHash) && entries.every((entry) => entry.state.kind === 'available'), 15_000);

    const files = Object.values(pipe.db.data.files);
    expect(files).toHaveLength(3);
    expect(files.map((file) => readFileSync(join(pipe.folders.tv, file.path), 'utf8')).sort()).toEqual(['new-1', 'new-2', 'new-3']);
    await pipe.watch.tick();
    expect(removals(pipe)).toEqual([]);

    for (const hash of old) pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    expect(removals(pipe).map(({ hashes }) => hashes).sort()).toEqual([...old].sort());
    expect(pipe.qbit.torrents.has(packHash)).toBe(true);
  }, 40_000);
});

describe('the old torrent of a replaced file', () => {
  it('leaves the client when the tracker says that it deleted it, with no new search', async () => {
    const lib = await start();
    const { entry, hash } = await upgradeMovie(lib);
    const { pipe } = lib;
    await pipe.watch.tick();
    const searches = pipe.tracker.state.searches.length;
    const downloads = fetched(lib).length;

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([{ hashes: hash, deleteFiles: 'true' }]);
    expect(pipe.qbit.torrents.has(hash)).toBe(false);
    expect(pipe.qbit.torrents.has(movieHash)).toBe(true);
    await jobsIdle(lib);
    await pipe.watch.tick();
    expect(removals(pipe)).toHaveLength(1);
    expect(requests(entry)).toBe(0);
    expect(pipe.tracker.state.searches).toHaveLength(searches);
    expect(fetched(lib)).toHaveLength(downloads);
    expect(Object.values(pipe.db.data.files)).toHaveLength(1);
  }, 20_000);

  it('stays while the tracker gives another error, and leaves at the first read that says deleted', async () => {
    let now = Date.now();
    const lib = await start({}, { watchNow: () => now });
    const { hash } = await upgradeMovie(lib);
    const { pipe } = lib;
    pipe.qbit.trackers.set(hash, [row('Connection timed out')]);
    await pipe.watch.tick();
    await pipe.watch.tick();
    expect(removals(pipe)).toEqual([]);

    pipe.qbit.trackers.set(hash, dead());
    // The text of a torrent with an error is read again after the time of the client.
    now += 16 * 60_000;
    await pipe.watch.tick();
    expect(removals(pipe).map(({ hashes }) => hashes)).toEqual([hash]);
  }, 20_000);

  it('leaves without its files when deleteFiles is off', async () => {
    const lib = await start();
    const { hash } = await upgradeMovie(lib);
    lib.pipe.db.data.downloadClients[0]!.deleteFiles = false;
    lib.pipe.qbit.trackers.set(hash, dead());

    await lib.pipe.watch.tick();

    expect(removals(lib.pipe)).toEqual([{ hashes: hash, deleteFiles: 'false' }]);
  }, 20_000);

  it('stays while replaceDeleted is off', async () => {
    const lib = await start();
    const { hash } = await upgradeMovie(lib);
    const client = lib.pipe.db.data.downloadClients[0]!;
    client.replaceDeleted = false;
    lib.pipe.qbit.trackers.set(hash, dead());

    await lib.pipe.watch.tick();
    await lib.pipe.watch.tick();
    expect(removals(lib.pipe)).toEqual([]);
    expect(lib.pipe.qbit.torrents.has(hash)).toBe(true);

    client.replaceDeleted = true;
    await lib.pipe.watch.tick();
    expect(removals(lib.pipe).map(({ hashes }) => hashes)).toEqual([hash]);
  }, 20_000);

  it('stays while an active target uses it', async () => {
    const lib = await start();
    const { hash } = await upgradeMovie(lib);
    const { pipe } = lib;
    pipe.poller.stop();
    const second = movie({ key: 'movie:3', tmdbId: 3, rootId: 'movie' });
    pipe.db.data.titles[second.key] = second;
    pipe.db.data.queue[second.key] = entryOf({ id: second.key, titleKey: second.key, stage: 'importing', transferHash: hash, clientId: CLIENT });
    pipe.qbit.trackers.set(hash, dead());

    await pipe.watch.tick();
    await pipe.watch.tick();
    expect(removals(pipe)).toEqual([]);
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
  }, 20_000);

  it('stays while a library file uses it, and leaves after the last file has another torrent', async () => {
    const lib = await start();
    const { pipe } = lib;
    const { hash } = await importPack(pipe);
    for (const file of Object.values(pipe.db.data.files)) lib.probes.set(join(pipe.folders.tv, file.path), probeData());
    lib.autoUpgrade.audio = true;
    let watch = pipe.watch;
    const upgrade = async (number: number) => {
      const name = `Show.Name.S01E0${number}.1080p.WEB-DL-DUAL`;
      await sync(lib, offer(name, DUB));
      await until(() => pipe.qbit.torrents.has(hashOf(name)));
      await finish(lib, name);
    };

    await upgrade(1);
    pipe.qbit.trackers.set(hash, dead());
    await watch.tick();
    expect(removals(pipe)).toEqual([]);
    expect(pipe.qbit.torrents.has(hash)).toBe(true);

    await upgrade(2);
    await upgrade(3);
    // A watch with no state reads the torrent again.
    watch = createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients });
    await watch.tick();
    expect(removals(pipe).map(({ hashes }) => hashes)).toEqual([hash]);
  }, 40_000);

  it('leaves the client also after a restart of the server', async () => {
    const lib = await start();
    const { hash } = await upgradeMovie(lib);
    const { pipe } = lib;
    pipe.poller.stop();
    await pipe.worker.stop();

    // The database goes to the disk and comes back, and a new watch has no memory.
    const file = join(pipe.dir, 'db.json');
    vi.stubEnv('NODE_ENV', 'production');
    const disk = await open(file);
    disk.data = pipe.db.data;
    await disk.write();
    pipe.db.data = withDefaults((await open(file)).data);
    set(pipe.db);
    vi.unstubAllEnvs();
    const watch = createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients });
    await watch.tick();
    expect(removals(pipe)).toEqual([]);

    pipe.qbit.trackers.set(hash, dead());
    const after = createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients });
    await after.tick();
    expect(removals(pipe).map(({ hashes }) => hashes)).toEqual([hash]);
  }, 20_000);

});

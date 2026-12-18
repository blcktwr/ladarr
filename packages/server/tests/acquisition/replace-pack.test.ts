import { afterEach, describe, expect, it, vi } from 'vitest';
import { reasonOfEntry, stageOf } from '../../src/library/downloads/queue.ts';
import { branchOf } from '../helpers/test-queue.ts';
import { episode, title } from '../helpers/test-fixtures.ts';
import { hashOf, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { CLIENT, dead, removals, requests } from '../helpers/test-deleted.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import type { QueueEntry } from '../../src/types.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
afterEach(async () => {
  await pipe?.stop();
  pipe = undefined;
});

const PACK = 'Show.Name.S01.1080p.WEB-DL.DDP5.1-GRP';
const SINGLE = 'Show.Name.S01E03.1080p.WEB-DL-GRP';
const pack = { title: PACK, size: 3 * 60 * 45 * MIB, files: [1, 2, 3].map((number) => `Show.Name.S01E0${number}.mkv`) };
const single = { title: SINGLE, size: 60 * 45 * MIB };

const queries = () => pipe!.tracker.state.searches.filter((url) => url.searchParams.get('t') !== 'caps');
const seasonQueries = () => queries().filter((url) => url.searchParams.get('ep') === null);
const episodeQueries = () => queries().filter((url) => url.searchParams.get('ep') !== null);
const numbersOf = (urls: URL[]) => urls.map((url) => url.searchParams.get('ep'));
// The round ended: the target has its download, or it waits for the next search.
const settled = (entry: QueueEntry) => stageOf(entry) === 'downloading' || branchOf(entry) === 'waiting';

// A season of three episodes. Each one has a library file.
function season() {
  const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`, { fileId: `e${number}` })) });
  pipe!.db.data.titles[series.key] = series;
  for (const number of [1, 2, 3]) {
    pipe!.db.data.files[`e${number}`] = {
      id: `e${number}`, titleKey: series.key, path: `Show Name (2020)/Season 01/Show Name - S01E0${number}.mkv`, sizeBytes: 1, mtimeMs: 1,
      episodes: [{ season: 1, number }], missing: false, addedAt: 1, source: 'webdl',
    };
  }
  return series;
}

// The tracker deleted the torrent of episode 3. This is the request that the watch makes.
function replace(series: ReturnType<typeof season>) {
  const entry = pipe!.queue.ensure(series.key, 1, 3);
  pipe!.queue.request(entry, 'tracker deleted');
  entry.replaceDestination = true;
  pipe!.finder.enqueueSearch({ titleKey: series.key, season: 1, entryIds: [entry.id], fresh: true, replace: true });
  return entry;
}

describe('a replace search for one episode', () => {
  it('takes the season pack when the episode query finds nothing', async () => {
    pipe = await startPipeline();
    const series = season();
    pipe.tracker.state.answer = (url) => (url.searchParams.get('ep') === null ? [pack] : []);

    const entry = replace(series);
    await until(() => settled(entry));

    expect(reasonOfEntry(entry)?.code).not.toBe('no_results');
    expect(stageOf(entry)).toBe('downloading');
    expect(entry.search).toMatchObject({ result: 'grabbed' });
    expect(entry.release).toMatchObject({ title: PACK, kind: 'pack' });
    expect(seasonQueries().map((url) => url.searchParams.get('season'))).toEqual(['1']);
    expect(episodeQueries()).toEqual([]);
    expect(pipe.tracker.state.downloads).toEqual([PACK]);
    expect(pipe.qbit.torrents.size).toBe(1);
  });

  it('does not reject the season pack because the episode has a library file', async () => {
    pipe = await startPipeline();
    const series = season();
    pipe.tracker.state.answer = (url) => (url.searchParams.get('ep') === null ? [pack] : []);

    const entry = replace(series);
    expect(series.episodes[2]!.fileId).toBe('e3');
    await until(() => settled(entry));

    expect(seasonQueries()).toHaveLength(1);
    expect(stageOf(entry)).toBe('downloading');
    expect(entry.search).toMatchObject({ result: 'grabbed', accepted: 1, rejected: [] });
    expect(entry.release).toMatchObject({ title: PACK });
    // The library file stays until the new download replaces it.
    expect(series.episodes[2]!.fileId).toBe('e3');
    expect(pipe.db.data.files.e3).toBeDefined();
    expect(entry.replaceDestination).toBe(true);
  });

  it('takes the episode release when the season query finds nothing', async () => {
    pipe = await startPipeline();
    const series = season();
    pipe.tracker.state.answer = (url) => (url.searchParams.get('ep') === '3' ? [single] : []);

    const entry = replace(series);
    await until(() => settled(entry));

    expect(stageOf(entry)).toBe('downloading');
    expect(entry.release).toMatchObject({ title: SINGLE });
    expect(seasonQueries()).toHaveLength(1);
    expect(numbersOf(episodeQueries())).toEqual(['3']);
    expect(pipe.tracker.state.downloads).toEqual([SINGLE]);
  });

  it('asks the season again in the retry of a search that found nothing', async () => {
    let now = Date.UTC(2026, 10, 26);
    using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    pipe = await startPipeline();
    const series = season();
    pipe.tracker.state.items = [];

    const entry = replace(series);
    await until(() => branchOf(entry) === 'waiting');
    await until(() => !Object.values(pipe!.db.data.jobs).some((job) => job.type === 'queue.search' && job.state === 'running'));
    expect(seasonQueries()).toHaveLength(1);
    const retry = Object.values(pipe.db.data.jobs).filter((job) => job.type === 'queue.search' && job.state === 'waiting');
    expect(retry).toHaveLength(1);
    expect(retry[0]!.payload).toMatchObject({ entryIds: [entry.id], replace: true });

    now += 24 * 60 * 60_000;
    await until(() => seasonQueries().length === 2);
    expect(seasonQueries().map((url) => url.searchParams.get('season'))).toEqual(['1', '1']);
  });
});

describe('a search for one episode with no replace', () => {
  it('asks the episode scope only', async () => {
    pipe = await startPipeline();
    const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`)) });
    pipe.db.data.titles[series.key] = series;
    pipe.tracker.state.answer = (url) => (url.searchParams.get('ep') === null ? [pack] : url.searchParams.get('ep') === '3' ? [single] : []);

    const [entry] = pipe.finder.requestSearch(series.key, { season: 1, number: 3 });
    await until(() => settled(entry!));

    expect(seasonQueries()).toEqual([]);
    expect(numbersOf(episodeQueries())).toEqual(['3']);
    expect(entry!.release).toMatchObject({ title: SINGLE });
  });
});

describe('a season whose three torrents another app added and the tracker deleted', () => {
  const singles = [1, 2, 3].map((number) => `Show.Name.S01E0${number}.1080p.WEB-DL-GRP`);
  const newFiles = Object.fromEntries(pack.files.map((file, index) => [file, `new-${index + 1}`]));

  // The queue waits while the watch reads the three torrents, so the three requests are in one search. Or the first search starts
  // at once, while the watch still reads the other torrents, so the other two requests come after it.
  it.each(['the three requests are in one search', 'the first search starts before the watch reads the other torrents'])('gives the three targets one pack, and removes the three old torrents when the pack is in the library: %s', async (when) => {
    pipe = await startPipeline();
    const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`)) });
    pipe.db.data.titles[series.key] = series;
    // Each episode is in the library from its own torrent, and the three files name a torrent of another app.
    pipe.tracker.state.items = singles.map((name) => ({ title: name, size: 60 * 45 * MIB }));
    const entries = pipe.finder.requestSearch(series.key);
    await until(() => entries.every((entry) => stageOf(entry) === 'downloading'));
    singles.forEach((name, index) => pipe!.complete(name, { [`${name}.mkv`]: `old-${index + 1}` }, hashOf(name)));
    await until(() => entries.every((entry) => stageOf(entry) === 'available'));
    for (const file of Object.values(pipe.db.data.files)) file.download!.external = true;
    const old = singles.map((name) => hashOf(name));
    expect(Object.values(pipe.db.data.files).map((file) => file.download?.hash).sort()).toEqual([...old].sort());

    // The tracker deleted the three torrents and published one season pack. Only the season query finds it.
    pipe.tracker.state.items = [];
    pipe.tracker.state.answer = (url) => (url.searchParams.get('ep') === null ? [pack] : []);
    const adds = () => pipe!.qbit.calls.filter(({ path }) => path === 'torrents/add').length;
    const addsBefore = adds();
    const downloadsBefore = pipe.tracker.state.downloads.length;
    const together = when === 'the three requests are in one search';
    const slow = {
      ...pipe.clients,
      all: () => pipe!.clients.all().map((handle) => ({ ...handle, api: { ...handle.api, trackers: async (hash: string) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return handle.api.trackers(hash);
      } } })),
    };
    const watch = together ? pipe.watch : createWatch({ queue: pipe.queue, finder: pipe.finder, clients: slow });
    pipe.db.data.queuePaused = together;
    await watch.tick();
    for (const hash of old) pipe.qbit.trackers.set(hash, dead());
    await watch.tick();
    expect(entries.map(requests)).toEqual([1, 1, 1]);
    expect(entries.map((entry) => entry.deleted)).toEqual(old.map((hash) => ({ clientId: CLIENT, hash })));

    pipe.db.data.queuePaused = false;
    await until(() => entries.every((entry) => stageOf(entry) === 'downloading') || entries.some((entry) => branchOf(entry) === 'waiting' || entry.state.kind === 'blocked'));

    // The three targets take the same pack. The pack is fetched once, and it goes to the client once.
    const packHash = hashOf(PACK, pack.files);
    expect(entries.map((entry) => reasonOfEntry(entry)?.code)).not.toContain('no_results');
    expect(entries.map((entry) => entry.release?.title)).toEqual([PACK, PACK, PACK]);
    expect(entries.map((entry) => entry.transferHash)).toEqual([packHash, packHash, packHash]);
    expect(entries.map(stageOf)).toEqual(['downloading', 'downloading', 'downloading']);
    expect(entries.flatMap((entry) => entry.search?.rejected ?? [])).toEqual([]);
    expect(pipe.tracker.state.downloads.slice(downloadsBefore)).toEqual([PACK]);
    expect(adds() - addsBefore).toBe(1);
    expect(pipe.qbit.torrents.has(packHash)).toBe(true);
    // The old torrents stay while the pack downloads.
    expect(removals(pipe)).toEqual([]);

    pipe.complete(PACK, newFiles, packHash);
    await until(() => entries.every((entry) => stageOf(entry) === 'available') || entries.some((entry) => entry.state.kind === 'blocked'), 15_000);
    expect(entries.map((entry) => entry.state.kind)).toEqual(['available', 'available', 'available']);
    await until(() => Object.values(pipe!.db.data.files).every((file) => file.download?.hash === packHash));

    await vi.waitFor(async () => {
      await watch.tick();
      expect(old.some((hash) => pipe!.qbit.torrents.has(hash))).toBe(false);
    }, { timeout: 8_000, interval: 50 });
    watch.stop();

    expect(removals(pipe).map(({ hashes }) => hashes).sort()).toEqual([...old].sort());
    expect(removals(pipe).every(({ deleteFiles }) => deleteFiles === 'true')).toBe(true);
    const library = Object.values(pipe.db.data.files);
    expect(library).toHaveLength(3);
    for (const file of library) expect(file.download).toMatchObject({ clientId: CLIENT, hash: packHash, external: false });
    expect(entries.map((entry) => entry.deleted)).toEqual([undefined, undefined, undefined]);
    expect(old.map((hash) => pipe!.db.data.sentTorrents[hash])).toEqual([undefined, undefined, undefined]);
    expect(pipe.qbit.torrents.has(packHash)).toBe(true);
  }, 40_000);
});

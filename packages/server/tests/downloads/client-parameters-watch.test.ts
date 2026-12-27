import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { hashOf, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { startFakeQbit } from '../helpers/test-qbit.ts';
import { movie } from '../helpers/test-fixtures.ts';
import { CLIENT, dead, film, importMovie, NEW_HASH, removals, requests, row, searchJobs, trackerReads, type Pipe } from '../helpers/test-deleted.ts';
import type { ClientConfig } from '../../src/types.ts';

let pipe: Pipe | undefined;
let extra: Awaited<ReturnType<typeof startFakeQbit>> | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await pipe?.stop();
  extra?.close();
  pipe = extra = close = undefined;
});

const maindataCalls = (qbit: { calls: { path: string }[] }) => qbit.calls.filter(({ path }) => path === 'sync/maindata').length;
const trackerCalls = (qbit: { calls: { path: string }[] }) => qbit.calls.filter(({ path }) => path === 'torrents/trackers').length;
const settings = () => pipe!.db.data.downloadClients[0]!;

// The movie is in the library, and the tracker deleted its torrent. The jobs of the queue wait, so the new search does not run.
async function requested() {
  const found = await importMovie(pipe!);
  pipe!.db.data.queuePaused = true;
  await pipe!.watch.tick();
  pipe!.qbit.trackers.set(found.hash, dead());
  await pipe!.watch.tick();
  expect(requests(found.entry)).toBe(1);
  return found;
}

// The new torrent gave the file of the target, as an import does.
function replaced({ entry, file }: Awaited<ReturnType<typeof importMovie>>) {
  Object.assign(entry, { transferHash: NEW_HASH, clientId: CLIENT, state: { kind: 'available' } });
  file.download = { clientId: CLIENT, hash: NEW_HASH, external: false };
}

describe('rereadMinutes of the client', () => {
  it.each([
    [1, 50, 70],
    [60, 59 * 60, 61 * 60],
  ])('reads the text of a torrent again after %s minutes', async (minutes, before, after) => {
    const clock = { now: Date.UTC(2024, 0, 1) };
    pipe = await startPipeline({ watchNow: () => clock.now });
    settings().rereadMinutes = minutes;
    const { hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();

    pipe.qbit.trackers.set(hash, [row('Unregistered torrent')]);
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);

    clock.now += before * 1000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);

    clock.now += (after - before) * 1000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(2);
  });

  it('reads the setting again each time it needs it', async () => {
    const clock = { now: Date.UTC(2024, 0, 1) };
    pipe = await startPipeline({ watchNow: () => clock.now });
    settings().rereadMinutes = 60;
    const { hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, [row('Unregistered torrent')]);
    await pipe.watch.tick();

    clock.now += 5 * 60_000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);

    settings().rereadMinutes = 2;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(2);
  });

  it('uses the setting of the client of each torrent', async () => {
    const clock = { now: Date.UTC(2024, 0, 1) };
    pipe = await startPipeline({ watchNow: () => clock.now });
    settings().rereadMinutes = 60;
    const first = await importMovie(pipe);

    // The second movie goes to a second client, because the first one is off while the movie downloads.
    extra = await startFakeQbit({ savePath: pipe.folders.downloads });
    const second: ClientConfig = { ...settings(), id: 'client-b', name: 'Second', port: extra.port, enabled: true, rereadMinutes: 1 };
    pipe.db.data.downloadClients.push(second);
    settings().enabled = false;
    const name = 'Other.Movie.2019.1080p.BluRay.x264-GRP';
    const next = movie({ key: 'movie:3', tmdbId: 3, rootId: 'movie', meta: { ...film().meta, tmdbId: 3, title: 'Other Movie', originalTitle: 'Other Movie' } });
    pipe.db.data.titles[next.key] = next;
    pipe.tracker.state.items = [{ title: name, size: 100 * 120 * MIB }];
    const [entry] = pipe.finder.requestSearch(next.key);
    await until(() => stageOf(entry!) === 'downloading');
    expect(entry!.clientId).toBe('client-b');
    settings().enabled = true;
    mkdirSync(join(pipe.folders.downloads, name), { recursive: true });
    writeFileSync(join(pipe.folders.downloads, name, `${name}.mkv`), 'video-data');
    extra.setFiles(hashOf(name), [{ name: `${name}/${name}.mkv`, size: Buffer.byteLength('video-data'), progress: 1 }]);
    extra.progress(hashOf(name), 1);
    await until(() => stageOf(entry!) === 'available');
    pipe.tracker.state.items = [];

    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(first.hash, [row('Unregistered torrent')]);
    extra.trackers.set(hashOf(name), [row('Unregistered torrent')]);
    await pipe.watch.tick();
    expect([trackerCalls(pipe.qbit), trackerCalls(extra)]).toEqual([1, 1]);

    // The second client reads again after 1 minute, and the first client after 60 minutes.
    clock.now += 2 * 60_000;
    await pipe.watch.tick();
    expect([trackerCalls(pipe.qbit), trackerCalls(extra)]).toEqual([1, 2]);

    clock.now += 59 * 60_000;
    await pipe.watch.tick();
    expect([trackerCalls(pipe.qbit), trackerCalls(extra)]).toEqual([2, 3]);
  });
});

describe('replaceDeleted of the client', () => {
  it('reads a client with the setting off, and gives no search', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    settings().replaceDeleted = false;
    pipe.qbit.trackers.set(hash, dead());
    const reads = maindataCalls(pipe.qbit);

    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(maindataCalls(pipe.qbit)).toBe(reads + 2);
    expect(trackerCalls(pipe.qbit)).toBe(0);
    expect(requests(entry)).toBe(0);
    expect(entry.deleted).toBeUndefined();
    expect(searchJobs(pipe)).toHaveLength(0);
  });

  it('reads the client in the loop of the watch too, and gives no search', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    settings().replaceDeleted = false;
    pipe.qbit.trackers.set(hash, dead());
    const reads = maindataCalls(pipe.qbit);

    pipe.watch.start();
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(maindataCalls(pipe.qbit)).toBe(reads + 1);
    expect(requests(entry)).toBe(0);
  });

  it('removes the old torrent of a target that asked for a search before the setting turned off', async () => {
    pipe = await startPipeline();
    const found = await requested();
    settings().replaceDeleted = false;
    replaced(found);
    const reads = maindataCalls(pipe.qbit);

    await pipe.watch.tick();

    expect(maindataCalls(pipe.qbit)).toBe(reads + 1);
    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: 'true' }]);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(false);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(false);
    expect(found.entry.deleted).toBeUndefined();
  });

  it('keeps the old torrent of that target while the target is not available', async () => {
    pipe = await startPipeline();
    const found = await requested();
    settings().replaceDeleted = false;

    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([]);
    expect(found.entry.deleted).toEqual({ clientId: CLIENT, hash: found.hash });
  });

  it('gives a request again when the setting turns on, for a flag that turned on while it was off', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    settings().replaceDeleted = false;
    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    expect(requests(entry)).toBe(0);

    settings().replaceDeleted = true;
    await pipe.watch.tick();
    expect(requests(entry)).toBe(1);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
  });

  it('reads a client with the setting on as before', async () => {
    pipe = await startPipeline();
    const reads = maindataCalls(pipe.qbit);
    await pipe.watch.tick();
    expect(maindataCalls(pipe.qbit)).toBe(reads + 1);
  });
});

describe('deleteFiles of the client', () => {
  it.each([
    [true, 'true'],
    [false, 'false'],
  ])('removes the old torrent with deleteFiles %s', async (setting, sent) => {
    pipe = await startPipeline();
    const found = await requested();
    settings().deleteFiles = setting;
    replaced(found);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();

    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: sent }]);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(false);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(false);
    expect(found.entry.deleted).toBeUndefined();
    // The library file stays, and it names the new torrent.
    expect(pipe.db.data.files[found.file.id]).toBe(found.file);
    expect(found.file.download).toMatchObject({ clientId: CLIENT, hash: NEW_HASH });
  });

  it('reads the setting when the torrent is removed', async () => {
    pipe = await startPipeline();
    settings().deleteFiles = false;
    const found = await requested();
    settings().deleteFiles = true;
    replaced(found);

    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: 'true' }]);
  });

  it('does not change the removal of a title from the library: the files go with the torrent', async () => {
    pipe = await startPipeline();
    const found = await importMovie(pipe);
    settings().deleteFiles = false;
    const api = await pipe.api();
    close = api.close;

    const preview = await api.post('/library/plans', { action: 'remove', keys: [found.title.key], deleteFiles: true });
    expect(preview.status).toBe(200);
    const applied = await api.post(`/library/plans/${preview.body.planId}/apply`);
    expect(applied.status).toBe(200);

    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: 'true' }]);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
  });
});

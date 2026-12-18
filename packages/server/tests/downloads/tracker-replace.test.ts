import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { reasonOfEntry, stageOf } from '../../src/library/downloads/queue.ts';
import { entryOf } from '../helpers/test-queue.ts';
import { MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { movie } from '../helpers/test-fixtures.ts';
import { CLIENT, dead, importEpisode, importMovie, NEW, NEW_HASH, removals, requests, type Pipe } from '../helpers/test-deleted.ts';
import type { QueueState } from '@ladarr/shared/queue';
import type { MediaFile, ProbeResult, QueueEntry, Title } from '../../src/types.ts';

let pipe: Pipe | undefined;
afterEach(async () => {
  await pipe?.stop();
  pipe = undefined;
});

type Imported = { title: Title; entry: QueueEntry; hash: string; file: MediaFile };

// The target of an imported title is asked for again because the tracker deleted its torrent. The jobs of the queue wait.
async function requested(imported: Promise<Imported>) {
  const found = await imported;
  pipe!.db.data.queuePaused = true;
  await pipe!.watch.tick();
  pipe!.qbit.trackers.set(found.hash, dead());
  await pipe!.watch.tick();
  expect(requests(found.entry)).toBe(1);
  expect(found.entry.deleted).toEqual({ clientId: CLIENT, hash: found.hash });
  return found;
}

// The new torrent gave the file of the target, as an import does.
function replaced({ entry, file }: Imported, hash = NEW_HASH) {
  Object.assign(entry, { transferHash: hash, clientId: CLIENT, state: { kind: 'available' } });
  file.download = { clientId: CLIENT, hash, external: false };
}

const other = () => movie({ key: 'movie:3', tmdbId: 3, rootId: 'movie' });

describe('the removal of the old torrent', () => {
  it.each([
    ['queued', { kind: 'queued' }],
    ['waiting', { kind: 'waiting', outcome: 'no_results' }],
    ['blocked', { kind: 'blocked', at: 'importing', problem: { code: 'file_unreadable' } }],
  ] as [string, QueueState][])('does nothing while the target is %s', async (_name, state) => {
    pipe = await startPipeline();
    const found = await requested(importMovie(pipe));
    found.entry.state = state;

    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(found.entry.deleted).toEqual({ clientId: CLIENT, hash: found.hash });
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();
  });

  it.each(['movie', 'episode'] as const)('removes the old torrent of a %s with its data when the target is available', async (kind) => {
    pipe = await startPipeline();
    const found = await requested(kind === 'movie' ? importMovie(pipe) : importEpisode(pipe));
    replaced(found);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();
    expect(found.title.torrents).toContainEqual(expect.objectContaining({ clientId: CLIENT, hash: found.hash }));

    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: 'true' }]);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(false);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(false);
    expect(found.entry.deleted).toBeUndefined();
    // The library file stays, and it names the new torrent.
    expect(pipe.db.data.files[found.file.id]).toBe(found.file);
    expect(found.file.download).toMatchObject({ clientId: CLIENT, hash: NEW_HASH });

    // Nothing is left to do for the next reads.
    await pipe.watch.tick();
    expect(removals(pipe)).toHaveLength(1);
  });

  it.each([true, false])('removes the old torrent that another app added when the target is available, with deleteFiles %s', async (deleteFiles) => {
    pipe = await startPipeline();
    pipe.db.data.downloadClients[0]!.deleteFiles = deleteFiles;
    const found = await requested(importMovie(pipe).then((imported) => {
      imported.file.download!.external = true;
      return imported;
    }));
    replaced(found);

    await pipe.watch.tick();

    expect(removals(pipe)).toEqual([{ hashes: found.hash, deleteFiles: String(deleteFiles) }]);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(false);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.db.data.files[found.file.id]).toBe(found.file);
    expect(found.file.download).toMatchObject({ clientId: CLIENT, hash: NEW_HASH });
  });

  it('clears the mark and keeps the torrent when the target uses the torrent that the mark names', async () => {
    pipe = await startPipeline();
    const found = await requested(importMovie(pipe));
    // The search found the same torrent again, and the target is available with it.
    Object.assign(found.entry, { transferHash: found.hash, clientId: CLIENT, state: { kind: 'available' } });

    await pipe.watch.tick();

    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(true);
  });

  it('clears the mark and keeps the torrent when a library file still uses it', async () => {
    pipe = await startPipeline();
    const found = await requested(importMovie(pipe));
    replaced(found);
    const second = other();
    pipe.db.data.titles[second.key] = second;
    pipe.db.data.files.other = { ...found.file, id: 'other', titleKey: second.key, download: { clientId: CLIENT, hash: found.hash, external: false } };

    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();
  });

  it('clears the mark and keeps the torrent when an active entry still uses it', async () => {
    pipe = await startPipeline();
    const found = await requested(importMovie(pipe));
    replaced(found);
    pipe.poller.stop();
    const second = other();
    pipe.db.data.titles[second.key] = second;
    pipe.db.data.queue[second.key] = entryOf({ id: second.key, titleKey: second.key, stage: 'importing', transferHash: found.hash, clientId: CLIENT });

    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
  });

  it('keeps the mark when the removal fails, and tries again at the next read', async () => {
    pipe = await startPipeline();
    const found = await requested(importMovie(pipe));
    replaced(found);
    pipe.qbit.control.failDeletes = 1;

    await expect(pipe.watch.tick()).resolves.toBeUndefined();
    expect(removals(pipe)).toHaveLength(1);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(found.entry.deleted).toEqual({ clientId: CLIENT, hash: found.hash });
    expect(pipe.db.data.sentTorrents[found.hash]).toBeDefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(true);

    await pipe.watch.tick();
    expect(removals(pipe)).toHaveLength(2);
    expect(pipe.qbit.torrents.has(found.hash)).toBe(false);
    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.db.data.sentTorrents[found.hash]).toBeUndefined();
    expect(found.title.torrents?.some((torrent) => torrent.hash === found.hash)).toBe(false);
  });

  it('never removes a dead torrent that has no mark of a replacement request', async () => {
    pipe = await startPipeline();
    const found = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    found.title.paused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(found.hash, dead());

    for (let read = 0; read < 3; read++) await pipe.watch.tick();

    expect(stageOf(found.entry)).toBe('available');
    expect(found.entry.deleted).toBeUndefined();
    expect(pipe.qbit.torrents.has(found.hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
  });
});

// The whole path: the library file of torrent A is replaced with the file of torrent B, and A leaves the client.
describe('the replacement of a deleted torrent', () => {
  const FILES = { [`${NEW}.mkv`]: 'new-data' };
  const readable: ProbeResult = { ok: true, durationSeconds: 2700, container: 'matroska', videoCodec: 'h264', audioLanguages: ['eng'] };
  const unreadable: ProbeResult = { ok: false, reason: 'unreadable' };

  it.each(['the same watch', 'a new watch after a restart'])('imports the file of the new torrent in place of the old file, and removes the old torrent with %s', async (way) => {
    pipe = await startPipeline();
    const { title, entry, hash } = await importMovie(pipe);
    const folder = join(pipe.folders.movies, 'Movie Name (2019)');
    const library = join(folder, 'Movie Name (2019).mkv');
    expect(readFileSync(library, 'utf8')).toBe('old-data');
    const oldInode = statSync(library).ino;

    // The first read sees the torrent with no error. Then the tracker deletes it, and the indexer has a release of another quality.
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    pipe.tracker.state.items = [{ title: NEW, size: 100 * 120 * MIB, files: Object.keys(FILES) }];
    await pipe.watch.tick();
    expect(requests(entry)).toBe(1);

    // The new release goes to the client. The old torrent stays while the new one downloads.
    await until(() => entry.transferHash === NEW_HASH && stageOf(entry) === 'downloading');
    await pipe.watch.tick();
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(readFileSync(library, 'utf8')).toBe('old-data');

    pipe.complete(NEW, FILES, NEW_HASH);
    await until(() => stageOf(entry) === 'available' && Object.values(pipe!.db.data.files).every((file) => file.download?.hash === NEW_HASH));

    const watch = way === 'the same watch' ? pipe.watch : createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients });
    await vi.waitFor(async () => {
      await watch.tick();
      expect(pipe!.qbit.torrents.has(hash)).toBe(false);
    }, { timeout: 8_000, interval: 50 });
    watch.stop();

    // One library file, in the place of the old file, and a link of the new torrent.
    const files = Object.values(pipe.db.data.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: 'Movie Name (2019)/Movie Name (2019).mkv', download: { clientId: CLIENT, hash: NEW_HASH, external: false } });
    expect(title.fileId).toBe(files[0]!.id);
    expect(readdirSync(folder)).toEqual(['Movie Name (2019).mkv']);
    expect(readFileSync(library, 'utf8')).toBe('new-data');
    expect(statSync(library).ino).toBe(statSync(join(pipe.folders.downloads, NEW, `${NEW}.mkv`)).ino);
    expect(statSync(library).ino).not.toBe(oldInode);
    expect(entry.release).toMatchObject({ title: NEW });
    expect(entry.importResult).toMatchObject({ ok: true, method: 'hardlink' });
    expect(entry.replaceDestination).toBeUndefined();

    // The old torrent is gone with its data, and the records of ladarr no longer hold it.
    expect(removals(pipe)).toEqual([{ hashes: hash, deleteFiles: 'true' }]);
    expect(pipe.qbit.torrents.has(NEW_HASH)).toBe(true);
    expect(entry.deleted).toBeUndefined();
    expect(pipe.db.data.sentTorrents[hash]).toBeUndefined();
    expect(title.torrents).toEqual([{ clientId: CLIENT, hash: NEW_HASH, season: null, number: null }]);
  }, 20_000);

  it('keeps the old torrent, and the target waits, when the search finds no release', async () => {
    pipe = await startPipeline();
    const { title, entry, hash, file } = await importMovie(pipe);
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    pipe.tracker.state.items = [];
    await pipe.watch.tick();

    await until(() => entry.state.kind === 'waiting');
    expect(reasonOfEntry(entry)?.code).toBe('no_results');
    expect(pipe.tracker.state.searches.length).toBeGreaterThan(0);
    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
    expect(requests(entry)).toBe(1);
    expect(title.fileId).toBe(file.id);
    expect(file.download).toMatchObject({ hash });
    expect(existsSync(join(pipe.folders.movies, file.path))).toBe(true);
    expect(pipe.db.data.sentTorrents[hash]).toBeDefined();
  });

  it('rejects the release of a quality that the profile does not take, and keeps the old torrent', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    const downloads = [...pipe.tracker.state.downloads];
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    pipe.tracker.state.items = [{ title: 'Movie.Name.2019.720p.WEB-DL.x264-GRP', size: 100 * 120 * MIB }];
    await pipe.watch.tick();

    await until(() => entry.state.kind === 'blocked' || entry.state.kind === 'waiting');
    expect(reasonOfEntry(entry)?.code).toBe('all_rejected');
    expect(pipe.tracker.state.downloads).toEqual(downloads);
    expect(pipe.qbit.calls.filter(({ path }) => path === 'torrents/add')).toHaveLength(1);
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
  });

  it('keeps the old torrent, and the old file, when the import of the new file is blocked', async () => {
    let broken = false;
    pipe = await startPipeline({ probe: async () => (broken ? unreadable : readable) });
    const { title, entry, hash, file } = await importMovie(pipe);
    const library = join(pipe.folders.movies, file.path);
    broken = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    pipe.tracker.state.items = [{ title: NEW, size: 100 * 120 * MIB, files: Object.keys(FILES) }];
    await pipe.watch.tick();
    await until(() => entry.transferHash === NEW_HASH && stageOf(entry) === 'downloading');

    pipe.complete(NEW, FILES, NEW_HASH);
    await until(() => reasonOfEntry(entry)?.code === 'file_unreadable');
    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(stageOf(entry)).toBe('importing');
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(removals(pipe)).toEqual([]);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
    expect(file.download).toMatchObject({ hash });
    expect(title.fileId).toBe(file.id);
    expect(readFileSync(library, 'utf8')).toBe('old-data');
  }, 20_000);
});

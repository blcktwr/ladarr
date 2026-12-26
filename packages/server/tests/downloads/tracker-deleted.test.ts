import { afterEach, describe, expect, it } from 'vitest';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';
import { CLIENT, dead, importEpisode, importMovie, importPack, requests, row, searchJobs, trackerReads, type Pipe } from '../helpers/test-deleted.ts';
import { movie } from '../helpers/test-fixtures.ts';
import type { QueueEntry, Title } from '../../src/types.ts';

let pipe: Pipe | undefined;
afterEach(async () => {
  await pipe?.stop();
  pipe = undefined;
});

// A watch with no state, like the one of a server that started again.
const restarted = () => createWatch({ queue: pipe!.queue, finder: pipe!.finder, clients: pipe!.clients });

describe('the read of the client', () => {
  it('reads the whole client first, and then only the changes', async () => {
    pipe = await startPipeline();
    await importMovie(pipe);

    await pipe.watch.tick();
    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(pipe.qbit.syncs.map(({ full }) => full)).toEqual([true, false, false]);
    expect(pipe.qbit.syncs[0]!.requested).toBe(0);
    expect(pipe.qbit.syncs[1]!.requested).toBe(pipe.qbit.syncs[0]!.rid);
    expect(pipe.qbit.syncs[2]!.requested).toBe(pipe.qbit.syncs[1]!.rid);
  });

  it('reads the whole client again after a reset', async () => {
    pipe = await startPipeline();
    await importMovie(pipe);
    await pipe.watch.tick();
    await pipe.watch.tick();

    pipe.watch.reset();
    await pipe.watch.tick();
    expect(pipe.qbit.syncs.map(({ full }) => full)).toEqual([true, false, true]);
    expect(pipe.qbit.syncs.at(-1)!.requested).toBe(0);
  });

  it('does not read a client that is off', async () => {
    pipe = await startPipeline();
    pipe.db.data.downloadClients[0]!.enabled = false;

    await pipe.watch.tick();
    expect(pipe.qbit.syncs).toEqual([]);
  });

  it('does nothing when the client does not answer, and tries again at the next tick', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());

    pipe.qbit.control.down = true;
    await expect(pipe.watch.tick()).resolves.toBeUndefined();
    expect(requests(entry)).toBe(0);

    pipe.qbit.control.down = false;
    await pipe.watch.tick();
    expect(requests(entry)).toBe(1);
  });
});

describe('a torrent that the tracker deleted', () => {
  it('gives one request for the target, and keeps the library file', async () => {
    pipe = await startPipeline();
    const { entry, hash, title, file } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    const jobs = searchJobs(pipe).length;
    await pipe.watch.tick();
    expect(requests(entry)).toBe(0);

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();

    expect(requests(entry)).toBe(1);
    expect(entry.attempts.at(-1)).toMatchObject({ reason: 'tracker deleted', outcome: 'running' });
    expect(stageOf(entry)).toBe('queued');
    expect(entry.replaceDestination).toBe(true);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
    const found = searchJobs(pipe);
    expect(found).toHaveLength(jobs + 1);
    expect(found.at(-1)!.payload).toMatchObject({ titleKey: title.key, season: null, entryIds: [entry.id], fresh: true, replace: true });
    // The target keeps its library file until the new file replaces it. The old torrent stays too.
    expect(title.fileId).toBe(file.id);
    expect(pipe.db.data.files[file.id]).toBe(file);
    expect(file.download).toMatchObject({ clientId: CLIENT, hash });
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(pipe.qbit.calls.some(({ path }) => path === 'torrents/delete')).toBe(false);
  });

  it('calls onDeleted once for each target that gets a request, and not when the queue refuses it', async () => {
    const told: QueueEntry[] = [];
    const onDeleted = (target: QueueEntry) => void told.push(target);
    pipe = await startPipeline({ onDeleted });
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    expect(told).toEqual([]);

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    expect(told).toEqual([entry]);

    // A watch that started again asks again, and the queue refuses because the target is in the pipeline.
    await createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients, onDeleted }).tick();
    expect(told).toHaveLength(1);
  });

  it('gives the same request for a torrent that another app added', async () => {
    pipe = await startPipeline();
    const { entry, hash, title, file } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    file.download!.external = true;
    const jobs = searchJobs(pipe).length;
    await pipe.watch.tick();
    expect(requests(entry)).toBe(0);

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();

    expect(requests(entry)).toBe(1);
    expect(entry.attempts.at(-1)).toMatchObject({ reason: 'tracker deleted', outcome: 'running' });
    expect(stageOf(entry)).toBe('queued');
    expect(entry.replaceDestination).toBe(true);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
    const found = searchJobs(pipe);
    expect(found).toHaveLength(jobs + 1);
    expect(found.at(-1)!.payload).toMatchObject({ titleKey: title.key, season: null, entryIds: [entry.id], fresh: true, replace: true });
    expect(title.fileId).toBe(file.id);
    expect(pipe.db.data.files[file.id]).toBe(file);
    expect(file.download).toMatchObject({ clientId: CLIENT, hash, external: true });
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(pipe.qbit.calls.some(({ path }) => path === 'torrents/delete')).toBe(false);
  });

  it('gives the request of an episode the season of its queue item', async () => {
    pipe = await startPipeline();
    const { entry, hash, title } = await importEpisode(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();

    expect(requests(entry)).toBe(1);
    expect(entry).toMatchObject({ replaceDestination: true, deleted: { clientId: CLIENT, hash } });
    expect(searchJobs(pipe).at(-1)!.payload).toMatchObject({ titleKey: title.key, season: 1, entryIds: [entry.id], fresh: true, replace: true });
  });

  it('reads the trackers of the torrent once, when its flag turns true', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(0);

    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);
    expect(pipe.qbit.calls.filter(({ path }) => path === 'torrents/trackers')).toHaveLength(1);
    expect(requests(entry)).toBe(1);
  });

  it('gives no second request in a second read while the target is in the pipeline', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    const jobs = searchJobs(pipe).length;

    await pipe.watch.tick();
    await pipe.watch.tick();

    expect(requests(entry)).toBe(1);
    expect(entry.attempts.filter((attempt) => attempt.reason === 'tracker deleted')).toHaveLength(1);
    expect(searchJobs(pipe)).toHaveLength(jobs);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
  });

  it('gives no call to the trackers for a torrent with the flag false', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    pipe.qbit.trackers.set(hash, [{ ...row(''), status: 2 }]);

    await pipe.watch.tick();
    await pipe.watch.tick();
    pipe.qbit.progress(hash, 1, 'stalledUP');
    await pipe.watch.tick();

    expect(pipe.qbit.syncs.length).toBe(3);
    expect(trackerReads(pipe)).toBe(0);
    expect(requests(entry)).toBe(0);
    expect(entry.deleted).toBeUndefined();
  });

  it('gives no request for a torrent with the flag true and another text, and reads the text again after 15 minutes', async () => {
    const clock = { now: Date.UTC(2024, 0, 1) };
    pipe = await startPipeline({ watchNow: () => clock.now });
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();

    // The flag turns true, and the text is a failure of another kind.
    pipe.qbit.trackers.set(hash, [row('Unregistered torrent')]);
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);
    expect(requests(entry)).toBe(0);
    expect(searchJobs(pipe)).toHaveLength(0);

    // Less than 15 minutes later, the flag is still true and the text is not read again.
    clock.now += 14 * 60_000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);

    // After 15 minutes the text is read again. It is the same text, so there is no request.
    clock.now += 2 * 60_000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(2);
    expect(requests(entry)).toBe(0);

    // The tracker changes the text, and the flag stays true. The new text is read when 15 minutes passed since the last read.
    pipe.qbit.trackers.set(hash, dead());
    clock.now += 14 * 60_000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(2);
    expect(requests(entry)).toBe(0);

    clock.now += 2 * 60_000;
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(3);
    expect(requests(entry)).toBe(1);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
  });

  it.each([
    ['another text', { ...row('Tracker is down'), url: 'https://other.example/announce' }],
    ['another status', { ...row('Torrent has been deleted.'), url: 'https://other.example/announce', status: 2 }],
  ])('needs every tracker of the torrent to say that the torrent is deleted: a second tracker with %s', async (_name, other) => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();

    pipe.qbit.trackers.set(hash, [row('Torrent has been deleted.'), other]);
    await pipe.watch.tick();
    expect(trackerReads(pipe)).toBe(1);
    expect(requests(entry)).toBe(0);
  });

  it('matches the text without the case', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();

    pipe.qbit.trackers.set(hash, [row('TORRENT HAS BEEN DELETED. Contact the staff.')]);
    await pipe.watch.tick();
    expect(requests(entry)).toBe(1);
  });
});

describe('a restart of ladarr', () => {
  it('gives the request for a torrent that has the flag true in its first full read', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());

    const watch = restarted();
    await watch.tick();
    watch.stop();

    expect(pipe.qbit.syncs.at(-1)).toMatchObject({ requested: 0, full: true });
    expect(requests(entry)).toBe(1);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
    expect(searchJobs(pipe).at(-1)!.payload).toMatchObject({ entryIds: [entry.id], fresh: true, replace: true });
  });

  it('gives no second request while the target is in the pipeline', async () => {
    pipe = await startPipeline();
    const { entry, hash } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    await pipe.watch.tick();
    pipe.qbit.trackers.set(hash, dead());
    await pipe.watch.tick();
    const jobs = searchJobs(pipe).length;

    const watch = restarted();
    await watch.tick();
    await watch.tick();
    watch.stop();

    expect(requests(entry)).toBe(1);
    expect(searchJobs(pipe)).toHaveLength(jobs);
    expect(entry.deleted).toEqual({ clientId: CLIENT, hash });
  });
});

describe('a torrent that gets no request', () => {
  // The tracker deletes the torrent in the client, and the watch reads it twice.
  async function deleted(setup: Pipe) {
    setup.db.data.queuePaused = true;
    await setup.watch.tick();
  }
  async function expectNoRequest(entries: QueueEntry[], hash: string) {
    const jobs = searchJobs(pipe!).length;
    pipe!.qbit.trackers.set(hash, dead());
    await pipe!.watch.tick();
    await pipe!.watch.tick();
    for (const entry of entries) {
      expect(requests(entry)).toBe(0);
      expect(entry.deleted).toBeUndefined();
      expect(entry.replaceDestination).toBeUndefined();
    }
    expect(searchJobs(pipe!)).toHaveLength(jobs);
    expect(pipe!.qbit.calls.some(({ path }) => path === 'torrents/delete')).toBe(false);
  }

  it.each([
    ['a paused title', (_setup: Pipe, title: Title) => void (title.paused = true)],
    ['a banned title', (setup: Pipe, title: Title) => void (setup.db.data.settings.bannedLanguages = [title.meta.originalLanguage])],
    ['a title with no indexer', (setup: Pipe) => void delete setup.db.data.indexers[1]],
    ['a title whose indexer does not do automatic search', (setup: Pipe) => void (setup.db.data.indexers[1]!.push.radarr!.enableAutomaticSearch = false)],
  ] as [string, (setup: Pipe, title: Title) => void][])('gives no request for the torrent of %s', async (_name, change) => {
    pipe = await startPipeline();
    const { entry, hash, title } = await importMovie(pipe);
    await deleted(pipe);
    change(pipe, title);

    await expectNoRequest([entry], hash);
  });

  it('gives no request for a pack torrent', async () => {
    pipe = await startPipeline();
    const { entries, hash } = await importPack(pipe);
    expect(Object.values(pipe.db.data.files).map((file) => file.download?.hash)).toEqual([hash, hash, hash]);
    await deleted(pipe);

    await expectNoRequest(entries, hash);
  });

  it('gives no request for a file with more than one episode', async () => {
    pipe = await startPipeline();
    const { entry, hash, file } = await importEpisode(pipe);
    await deleted(pipe);
    file.episodes.push({ season: 1, number: 2 });

    await expectNoRequest([entry], hash);
  });

  it('gives no request for a torrent that two library files use', async () => {
    pipe = await startPipeline();
    const { entry, hash, file } = await importMovie(pipe);
    await deleted(pipe);
    const other = movie({ key: 'movie:3', tmdbId: 3, rootId: 'movie' });
    pipe.db.data.titles[other.key] = other;
    pipe.db.data.files.other = { ...file, id: 'other', titleKey: other.key, download: { ...file.download! } };

    await expectNoRequest([entry], hash);
  });

  it('gives no request for a torrent that no library file names', async () => {
    pipe = await startPipeline();
    const hash = 'a'.repeat(40);
    await pipe.clients.next()!.api.add({ magnet: `magnet:?xt=urn:btih:${hash}` });
    pipe.qbit.progress(hash, 1, 'stalledUP');
    await deleted(pipe);

    await expectNoRequest([], hash);
    expect(Object.keys(pipe.db.data.queue)).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { queueInitialHandler } from '../../src/jobs/queue-initial.ts';
import { createQueue, stageOf } from '../../src/library/downloads/queue.ts';
import { closeLog } from '../../src/core/log.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { expectLineRules, linesOf, startLogs } from '../helpers/test-logs.ts';
import { MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import type { EnqueueInput, Job, Tmdb } from '../../src/types.ts';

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

const NAME = 'Movie.Name.2019.1080p.BluRay.x264-GRP';
const released = () => movie({ rootId: 'movie', manualRelease: true, meta: { ...movie().meta, date: '2019-06-01' } });
const start = (options: Parameters<typeof startPipeline>[0] = {}) =>
  startPipeline({ handlers: ({ queue, finder }) => ({ 'queue.initial': queueInitialHandler({ queue, finder }) }), ...options });
// No job runs and no job is due, so no step can write one more line.
const settled = () => until(() => !Object.values(pipe!.db.data.jobs).some((job) =>
  ['queue.initial', 'queue.search', 'queue.send', 'import.run'].includes(job.type) && (job.state === 'running' || (job.state === 'waiting' && job.runAt <= Date.now()))));
const shown = async (itemId: string) => (await linesOf(itemId)).map((line) => [line.event, line.level, line.message]);

describe('example journeys', () => {
  it('writes seven lines for a movie from the add to the import', async () => {
    pipe = await start();
    // The add of the library page leaves the facts to a job. The test holds the jobs of the add and gives the facts
    // itself, so the journey is the one of a movie that has its metadata.
    const held: EnqueueInput[] = [];
    api = await pipe.api({ tmdb: {} as Tmdb, enqueue: (input) => ({ id: `held-${held.push(input)}` }) as Job });
    pipe.tracker.state.items = [{ title: NAME, size: 100 * 120 * MIB }];
    expect((await api.post('/library', { mediaType: 'movie', tmdbId: 2, rootId: 'movie', preset: 'p1080' })).status).toBe(201);
    Object.assign(pipe.db.data.titles['movie:2']!, { meta: released().meta, metaLoadedAt: Date.now() });
    pipe.worker.enqueue(held.find((input) => input.type === 'queue.initial')!);

    // The entry exists only after the first search of the title.
    await until(() => pipe!.db.data.queue['movie:2']?.state.kind === 'downloading');
    pipe.complete(NAME, { [`${NAME}.mkv`]: 'video-data' });
    await until(() => pipe!.db.data.queue['movie:2']!.state.kind === 'available');
    // The import asks for the next search of the title. It has nothing to search, and it writes no line.
    await until(() => !Object.values(pipe!.db.data.jobs).some((job) => job.type === 'queue.initial'));
    await settled();
    await closeLog();

    expect(await shown('movie:2')).toEqual([
      ['added', 'info', 'Added to the library with profile 1080p.'],
      ['search_started', 'info', 'Search started: the title was added.'],
      ['search', 'info', 'Tracker returned 1 release for "Movie Name". Accepted: 1.'],
      ['release_chosen', 'info', `Selected "${NAME}" from Tracker (BluRay 1080p, 11.7 GiB, 20 seeders).`],
      ['download_started', 'info', 'qBittorrent accepted the torrent. The download started.'],
      ['download_completed', 'info', 'The download is complete. The import of 1 file started.'],
      ['import_completed', 'info', 'Imported to "Movie Name (2019)/Movie Name (2019).mkv" (hard link, validation: ffprobe).'],
    ]);
    expectLineRules(await linesOf('movie:2'));
  });

  it('writes six lines in each episode of a season pack, and all of them in the title', async () => {
    pipe = await start();
    api = await pipe.api();
    const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number)) });
    pipe.db.data.titles[series.key] = series;
    const pack = 'Show.Name.S01.1080p.WEB-DL-GRP';
    const files = [1, 2, 3].map((number) => `Show.Name.S01E0${number}.mkv`);
    pipe.tracker.state.answer = (url) => (url.searchParams.has('ep') ? [] : [{ title: pack, size: 3 * 60 * 45 * MIB, files }]);
    const ids = [1, 2, 3].map((number) => `tv:1:1x${number}`);
    const all = (stage: string) => () => ids.every((id) => pipe!.db.data.queue[id] && stageOf(pipe!.db.data.queue[id]) === stage);

    expect((await api.post('/queue/search', { titleKey: series.key, season: 1 })).status).toBe(202);
    await until(all('downloading'));
    pipe.complete(pack, Object.fromEntries(files.map((file) => [file, `data-of-${file}`])));
    await until(all('available'));
    await until(() => !Object.values(pipe!.db.data.jobs).some((job) => job.type === 'queue.initial'));
    await settled();
    await closeLog();

    for (const [index, id] of ids.entries()) {
      const lines = await linesOf(id);
      expect(lines.map((line) => line.event)).toEqual(['search_started', 'search', 'release_chosen', 'download_started', 'download_completed', 'import_completed']);
      expect(lines.map((line) => line.message)).toEqual([
        'Search started: the user asked for it.',
        'Tracker returned 1 release for "Show Name" season 1. Accepted: 1.',
        `Selected "${pack}" from Tracker (WEB-DL 1080p, 7.9 GiB, 20 seeders).`,
        'qBittorrent accepted the torrent. The download started.',
        'The download is complete. The import of 3 files started.',
        `Imported to "Show Name (2020)/Season 01/Show Name - S01E0${index + 1} - Episode ${index + 1}.mkv" (hard link, validation: ffprobe).`,
      ]);
      expectLineRules(lines);
    }
    const whole = await linesOf(series.key);
    expect(whole).toHaveLength(18);
    expect(whole.every((line) => ids.includes(line.itemId as string))).toBe(true);
  });

  it('ends a movie with only rejected releases with the reason and the next step', async () => {
    pipe = await start();
    api = await pipe.api();
    pipe.db.data.titles['movie:2'] = released();
    pipe.tracker.state.items = [{ title: 'Movie.Name.2019.CAM.x264-GRP', size: 100 * 120 * MIB }];

    expect((await api.post('/queue/search', { titleKey: 'movie:2' })).status).toBe(202);
    await until(() => pipe!.db.data.queue['movie:2']?.state.kind === 'blocked');
    await settled();
    await closeLog();

    expect(await shown('movie:2')).toEqual([
      ['search_started', 'info', 'Search started: the user asked for it.'],
      ['search', 'info', 'Tracker returned 1 release for "Movie Name". Accepted: 0. Rejected: 1 "The quality is not good enough (for example a camera copy)."'],
      ['blocked', 'error', 'Stopped: ladarr accepted no release. Select a release, or try again.'],
    ]);
    expectLineRules(await linesOf('movie:2'));
  });

  it('ends a file that does not pass the check with the name of the check', async () => {
    pipe = await start({ probe: async () => ({ ok: false, reason: 'no_video' }) });
    pipe.db.data.titles['movie:2'] = released();
    pipe.tracker.state.items = [{ title: NAME, size: 100 * 120 * MIB }];
    const [entry] = pipe.finder.requestSearch('movie:2');
    await until(() => stageOf(entry!) === 'downloading');
    pipe.complete(NAME, { [`${NAME}.mkv`]: 'broken' });
    await until(() => entry!.state.kind === 'blocked');
    await settled();
    await closeLog();

    const lines = await linesOf('movie:2');
    // The import plan was never ready, so the stop is the only line after the download started.
    expect(lines.map((line) => line.event).slice(lines.findIndex((line) => line.event === 'download_started') + 1)).toEqual(['blocked']);
    expect(lines.at(-1)).toMatchObject({
      level: 'error',
      code: 'file_unreadable',
      message: 'Import stopped at the check "file_readable": the file is damaged or not a video (no video stream).',
    });
    expectLineRules(lines);
  });
});

describe('state changes', () => {
  it('writes no line for a state change that has no step of its own', async () => {
    const db = await open('unused.json');
    db.data.titles['movie:2'] = released();
    db.data.titles['movie:3'] = movie({ key: 'movie:3', tmdbId: 3 });
    const queue = createQueue(createEvents(), () => {});

    const entry = queue.ensure('movie:2', null, null);
    queue.request(entry, 'search requested');
    queue.enter(entry, 'searching', 'search started');
    queue.wait(entry, 'no_results', 'search ended');
    queue.enter(entry, 'queued', 'retry');
    queue.observe(entry, 'send will be tried again', 'client_unreachable');
    queue.pause(entry, 'paused by the user');
    queue.resume(entry, 'resumed by the user');
    queue.retryAttempt(entry, 'retry');
    queue.complete(entry, 'imported');
    const other = queue.ensure('movie:3', null, null);
    queue.request(other, 'search requested');
    queue.cancel(other, 'title removed');
    await closeLog();

    expect(await linesOf('movie:2')).toEqual([]);
    expect(await linesOf('movie:3')).toEqual([]);
  });
});

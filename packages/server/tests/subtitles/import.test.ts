import { linkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { startImportTest } from '../helpers/test-import.ts';
import { hashOf, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { RELEASE } from '../helpers/test-subtitles.ts';

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

// No handler takes the search job in these tests, so it stays in the data.
const searchJobs = (data: { jobs: Record<string, { type: string; payload: unknown; dedupeKey: string | null; priority: number | null }> }) =>
  Object.values(data.jobs).filter((job) => job.type === 'subtitles.search');

describe('a download import', () => {
  it('marks the movie file and adds its search job at once', async () => {
    const pipe = await startPipeline();
    stop = () => pipe.stop();
    const film = movie({ rootId: 'movie', meta: { ...movie().meta, date: '2019-06-01', releaseDates: [{ region: 'US', kind: 'digital', date: '2019-06-01' }] } });
    pipe.db.data.titles[film.key] = film;
    const files = { [`${RELEASE}.mkv`]: 'video-data' };
    const hash = hashOf(RELEASE, Object.keys(files));
    pipe.tracker.state.items = [{ title: RELEASE, size: 100 * 120 * MIB, files: Object.keys(files) }];
    const [entry] = pipe.finder.requestSearch(film.key);
    await until(() => stageOf(entry!) === 'downloading');
    expect(searchJobs(pipe.db.data)).toEqual([]);

    pipe.complete(RELEASE, files, hash);
    await until(() => stageOf(entry!) === 'available' && searchJobs(pipe.db.data).length > 0, 15_000);
    const [file] = Object.values(pipe.db.data.files);
    expect(file!.subtitlesPending).toBe(true);
    expect(searchJobs(pipe.db.data)).toEqual([expect.objectContaining({ payload: { fileId: file!.id }, dedupeKey: `subtitles:${file!.id}`, priority: expect.any(Number) })]);
  }, 20_000);

  it('adds one search job for each file of a season pack', async () => {
    const pipe = await startPipeline();
    stop = () => pipe.stop();
    const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((n) => episode(1, n, `2020-01-0${n}`)) });
    pipe.db.data.titles[series.key] = series;
    const pack = 'Show.Name.S01.1080p.WEB-DL.DDP5.1-GRP';
    const files = { 'Show.Name.S01E01.mkv': 'one', 'Show.Name.S01E02.mkv': 'two', 'Show.Name.S01E03.mkv': 'three' };
    const hash = hashOf(pack, Object.keys(files));
    pipe.tracker.state.items = [{ title: pack, size: 3 * 60 * 45 * MIB, files: Object.keys(files) }];
    const entries = pipe.finder.requestSearch(series.key);
    await until(() => entries.every((entry) => stageOf(entry) === 'downloading'));

    pipe.complete(pack, files, hash);
    await until(() => entries.every((entry) => stageOf(entry) === 'available') && searchJobs(pipe.db.data).length >= 3, 15_000);
    const ids = Object.keys(pipe.db.data.files).sort();
    expect(ids).toHaveLength(3);
    expect(searchJobs(pipe.db.data).map((job) => (job.payload as { fileId: string }).fileId).sort()).toEqual(ids);
    expect(Object.values(pipe.db.data.files).every((file) => file.subtitlesPending)).toBe(true);
  }, 20_000);
});

describe('an import that is not a download', () => {
  async function start() {
    const t = await startImportTest();
    stop = () => t.stop();
    return t;
  }

  it('does not search for a manual import', async () => {
    const t = await start();
    t.write(t.inbox, { 'Show.Name.S01E01.mkv': 'one' });
    const started = await t.api.post('/import/folder', { titleKey: 'tv:1', path: t.inbox });
    await t.finished(started.body.id);
    expect(Object.values(t.pipe.db.data.files)).toHaveLength(1);
    expect(Object.values(t.pipe.db.data.files)[0]!.subtitlesPending).toBeUndefined();
    expect(searchJobs(t.pipe.db.data)).toEqual([]);
  });

  it('does not search for a rename', async () => {
    const t = await start();
    const path = 'Show Name (2020)/Season 01/Show Name - S01E01 - Episode 1.mkv';
    const id = t.addFile(path, 'video data', [{ season: 1, number: 1 }]);
    linkSync(join(t.pipe.folders.tv, path), join(t.pipe.folders.downloads, 'seed.mkv'));
    t.show.episodes[0]!.name = 'Pilot';
    const started = await t.api.post('/rename/apply', { titleKey: 'tv:1' });
    await t.finished(started.body.id);
    expect(t.pipe.db.data.files[id]!.path).not.toBe(path);
    expect(t.pipe.db.data.files[id]!.subtitlesPending).toBeUndefined();
    expect(searchJobs(t.pipe.db.data)).toEqual([]);
  });
});

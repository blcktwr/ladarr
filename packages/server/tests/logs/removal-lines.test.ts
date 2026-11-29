import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanPreview, PlanRequest } from '@ladarr/shared/types';
import { scanTitle } from '../../src/library/scan.ts';
import { episode, title } from '../helpers/test-fixtures.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';

type Pipe = Awaited<ReturnType<typeof startPipeline>>;
let pipe: Pipe;
let api: Awaited<ReturnType<Pipe['api']>>;
let logs: ReturnType<typeof startLogs>;
beforeEach(async () => {
  logs = startLogs();
  pipe = await startPipeline();
  api = await pipe.api();
});
afterEach(async () => {
  api.close();
  await pipe.stop();
  await logs.stop();
});

// A series with one file for each episode, on the disk and in the records. A point is "<season>x<number>". No episode
// has a queue entry.
function series(tmdbId: number, points: string[]) {
  const key = `tv:${tmdbId}`;
  const folder = `Show ${tmdbId}`;
  const episodes = points.map((point) => {
    const [season, number] = point.split('x').map(Number) as [number, number];
    const path = `${folder}/Show.Name.S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}.mkv`;
    const abs = join(pipe.folders.tv, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, 'library-data');
    const { size, mtimeMs } = statSync(abs);
    const id = `${key}:${point}`;
    pipe.db.data.files[id] = { id, titleKey: key, path, sizeBytes: size, mtimeMs, episodes: [{ season, number }], missing: false, addedAt: 1 };
    return episode(season, number, '2020-01-01', { fileId: id });
  });
  const item = title({ key, tmdbId, rootId: 'tv', folder, episodes });
  pipe.db.data.titles[key] = item;
  return item;
}

// The user discards an episode. The line goes to the log of the episode and to the log of the title.
async function discard(key: string, point: string) {
  expect((await api.del(`/library/${key}/episodes/${point.replace('x', '/')}`)).status).toBe(200);
}

// The user removes tv:1, or one season of it, with a plan.
async function remove(options: Pick<PlanRequest, 'season' | 'numberingRevision' | 'deleteFiles'>) {
  const preview = await api.post('/library/plans', { action: 'remove', keys: ['tv:1'], ...options });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const result = await api.post(`/library/plans/${(preview.body as PlanPreview).planId}/apply`);
  expect(result.body).toMatchObject({ changed: 1, skipped: [], failed: [] });
}

// The item log files that exist, and the names of the files of some items.
const kept = () => readdirSync(join(logs.dir, 'items')).sort();
const filesOf = (...ids: string[]) => ids.map((id) => `${id.replace(/[^A-Za-z0-9]+/g, '_')}.log`).sort();

describe('removal of a title', () => {
  it.each([
    ['keeps', async () => expect((await api.del('/library/tv:1')).status).toBe(200)],
    ['deletes', () => remove({ deleteFiles: true })],
  ])('removes the logs of its episodes with no queue entry, when the removal %s the library files', async (_, removal) => {
    for (const tmdbId of [1, 11]) {
      const { key } = series(tmdbId, ['1x1', '1x2', '2x1']);
      // A scan finds that a file is gone, and the user discards another episode.
      rmSync(join(pipe.folders.tv, pipe.db.data.files[`${key}:1x1`]!.path));
      await scanTitle(key, pipe.clients);
      await discard(key, '1x2');
    }
    const other = ['tv:11', 'tv:11:1x1', 'tv:11:1x2'];
    expect(kept()).toEqual(filesOf('tv:1', 'tv:1:1x1', 'tv:1:1x2', ...other));
    // A removal that deletes the files also writes a line in the log of 2x1.
    await removal();
    expect(kept()).toEqual(filesOf(...other));
  });

  it('removes the log of an episode that the metadata no longer lists', async () => {
    const item = series(1, ['1x1', '1x2']);
    await discard('tv:1', '1x2');
    // A metadata refresh removes the episode.
    item.episodes.pop();
    expect((await api.del('/library/tv:1')).status).toBe(200);
    expect(kept()).toEqual([]);
  });
});

describe('removal of one season', () => {
  it.each([false, true])('removes the logs of the episodes of that season only (delete files: %s)', async (deleteFiles) => {
    series(1, ['1x1', '1x2', '2x1', '11x1']);
    series(11, ['1x1']);
    for (const point of ['1x2', '2x1', '11x1']) await discard('tv:1', point);
    await discard('tv:11', '1x1');
    const stay = ['tv:1', 'tv:1:2x1', 'tv:1:11x1', 'tv:11', 'tv:11:1x1'];
    expect(kept()).toEqual(filesOf('tv:1:1x2', ...stay));
    // A removal that deletes the files also writes a line in the log of 1x1.
    await remove({ season: 1, deleteFiles });
    expect(kept()).toEqual(filesOf(...stay));
  });

  // The map shows S01E02 as season 3. Season 3 then takes 1x2 only, and season 1 takes 1x1 only.
  it.each([
    [3, '1x1'],
    [1, '1x2'],
  ])('removes only the logs of the episodes that mapped season %i takes, so %s keeps its log', async (season, stays) => {
    series(1, ['1x1', '1x2', '2x1']).numbering = { revision: 1, ranges: [{ season: 1, from: 2, to: 2, releaseSeason: 3, releaseFrom: 1 }] };
    for (const point of ['1x1', '1x2', '2x1']) await discard('tv:1', point);
    await remove({ season, numberingRevision: 1 });
    expect(kept()).toEqual(filesOf('tv:1', `tv:1:${stays}`, 'tv:1:2x1'));
  });
});

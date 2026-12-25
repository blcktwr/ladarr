import { describe, expect, it } from 'vitest';
import { episode, title } from '../helpers/test-fixtures.ts';
import { hashOf, MIB, startPipeline } from '../helpers/test-pipeline.ts';

describe('a manual grab of a season pack that holds part of the season', () => {
  it('sends the pack for the episodes that it holds and blocks the other episodes', async () => {
    const pipe = await startPipeline();
    const api = await pipe.api({ indexers: pipe.indexers });
    try {
      const numbers = Array.from({ length: 25 }, (_, i) => i + 1);
      const series = title({ rootId: 'tv', episodes: numbers.map((n) => episode(1, n)) });
      pipe.db.data.titles[series.key] = series;
      const name = 'Show.Name.S01.1080p.WEB-DL-PACK';
      const files = numbers.slice(0, 13).map((n) => `Show.Name.S01E${String(n).padStart(2, '0')}.mkv`);
      const hash = hashOf(name, files);
      const id = (n: number) => `${series.key}:1x${n}`;
      const state = (n: number) => pipe.queue.get(id(n))!.state;
      pipe.tracker.state.answer = (url) => url.searchParams.get('season') === '1' && url.searchParams.get('ep') === null
        ? [{ title: name, size: files.length * 60 * 45 * MIB, files, seeders: 20 }]
        : [];
      const group = async () => (await api.get(`/queue/groups/${series.key}?season=1`)).body.group;

      pipe.finder.requestSearch(series.key, { season: 1 });
      await expect.poll(async () => (await group()).status, { timeout: 5_000 }).toBe('no_match');
      const { entryId, release } = (await group()).rejected[0];

      const grab = await api.post(`/queue/entries/${entryId}/releases/grab`, { indexerId: release.indexerId, guid: release.guid, scope: 'season' });
      expect(grab.status, JSON.stringify(grab.body)).toBe(202);
      await expect.poll(async () => (await group()).status, { timeout: 5_000 }).toBe('stuck');
      await pipe.worker.drain();

      await expect.poll(() => [...pipe.qbit.torrents.keys()], { timeout: 3_000 }).toEqual([hash]);
      expect(numbers.slice(0, 13).map((n) => state(n).kind)).toEqual(Array(13).fill('downloading'));
      expect(numbers.slice(13).map((n) => state(n))).toMatchObject(Array(12).fill({ kind: 'blocked', problem: { code: 'all_rejected' } }));
    } finally {
      api.close();
      await pipe.stop();
    }
  }, 15_000);
});

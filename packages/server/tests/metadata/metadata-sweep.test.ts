import { expect, it } from 'vitest';
import { open, set } from '../../src/core/db.ts';
import { metadataSweepHandler } from '../../src/jobs/metadata-sweep.ts';
import { title } from '../helpers/test-fixtures.ts';

it('refreshes a stored title that lacks the popularity or the countries', async () => {
  const db = await open('unused.json');
  set(db);
  const complete = { ...title().meta, aliasRegions: {}, popularity: null, countries: [] };
  const stored = (key: string, meta: object) => [key, title({ key, refreshedAt: Date.now(), meta: meta as typeof complete })] as const;
  db.data.titles = Object.fromEntries([
    stored('tv:1', complete),
    stored('tv:2', { ...complete, popularity: undefined }),
    stored('tv:3', { ...complete, countries: undefined }),
  ]);
  await metadataSweepHandler().run({} as never, {} as never);
  expect(Object.values(db.data.jobs).map((job) => job.dedupeKey).sort()).toEqual(['refresh:tv:2', 'refresh:tv:3']);
});

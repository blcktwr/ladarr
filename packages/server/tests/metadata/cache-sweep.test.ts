import { join } from 'node:path';
import cacache from 'cacache';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheSweepHandler } from '../../src/jobs/cache-sweep.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';

const DAY = 24 * 60 * 60_000;
const IMAGE_URL = 'https://image.test/t/p';

const fake = () =>
  vi.fn(async (input: URL | string) =>
    String(input).startsWith(IMAGE_URL)
      ? new Response(`image ${String(input)}`, { headers: { 'content-type': 'image/jpeg' } })
      : new Response(JSON.stringify({ cast: [] }), { headers: { 'content-type': 'application/json' } }),
  );

const client = (send: unknown, cacheDir = tempCacheDir()) =>
  createTmdb({ apiKey: 'k', fetch: send as typeof fetch, baseUrl: 'https://tmdb.test/3', imageUrl: IMAGE_URL, spacingMs: 0, cacheDir });

describe('cache sweep', () => {
  afterEach(() => void vi.useRealTimers());

  it('removes only the entries that are older than 180 days, and keeps the age of the others', async () => {
    const cacheDir = tempCacheDir();
    const send = fake();
    const tmdb = client(send, cacheDir);
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    // The oldest first, with the age in days.
    for (const [id, age] of [[1, 181], [2, 179], [3, 0]] as const) {
      vi.setSystemTime(now - age * DAY);
      await tmdb.cast('movie', id);
      await tmdb.image('w185', `${id}.jpg`);
    }

    await cacheSweepHandler(tmdb).run({} as never, { signal: new AbortController().signal });

    expect(Object.keys(await cacache.ls(join(cacheDir, 'images'))).sort()).toEqual(['w185/2.jpg', 'w185/3.jpg']);
    const data = Object.keys(await cacache.ls(join(cacheDir, 'data')));
    expect(data.map((key) => /\/movie\/(\d)\/credits/.exec(key)?.[1]).sort()).toEqual(['2', '3']);
    // The entry of 179 days is older than 180 days two days later.
    vi.setSystemTime(now + 2 * DAY);
    send.mockClear();
    await tmdb.image('w185', '2.jpg');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('runs each 24 hours, and only with a TMDB client', () => {
    const handlers = (tmdb?: ReturnType<typeof createTmdb>) => jobHandlers({ tmdb, finder: {} } as never);
    expect(handlers(client(fake()))['cache.sweep']).toMatchObject({ every: DAY });
    expect(handlers()['cache.sweep']).toBeUndefined();
  });
});

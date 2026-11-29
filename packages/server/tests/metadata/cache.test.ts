import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import cacache from 'cacache';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { open } from '../../src/core/db.ts';
import { closeLog, logToFile, recentLogs } from '../../src/core/log.ts';
import { createTmdb, TmdbError } from '../../src/metadata/tmdb.ts';
import type { Tmdb } from '../../src/types.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';

const KEY = 'secret-key-1234';
const IMAGE_URL = 'https://image.test/t/p';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const IMAGE = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"/>');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const picture = (type = 'image/jpeg', status = 200) => new Response(IMAGE, { status, headers: { 'content-type': type } });
// One answer fits every method of the client.
const answer = () => json({ id: 1, title: 'The Matrix', seasons: [{ season_number: 1 }] });
// The fake of TMDB and of its image host.
const fake = (data: () => Response = answer) =>
  vi.fn(async (input: URL | string) => (String(input).startsWith(IMAGE_URL) ? picture() : data()));

const client = (send: unknown, extra: Partial<Parameters<typeof createTmdb>[0]> = {}) =>
  createTmdb({ apiKey: KEY, fetch: send as typeof fetch, baseUrl: 'https://tmdb.test/3', imageUrl: IMAGE_URL, spacingMs: 0, cacheDir: tempCacheDir(), ...extra });

// Each call of tmdb() makes a new client on the same folder, so only the disk can hold an answer.
function cached(data?: () => Response) {
  const cacheDir = tempCacheDir();
  const send = fake(data);
  return { cacheDir, send, tmdb: (extra: Partial<Parameters<typeof createTmdb>[0]> = {}) => client(send, { cacheDir, ...extra }) };
}

const keys = async (cacheDir: string, kind: 'images' | 'data') => Object.keys(await cacache.ls(join(cacheDir, kind))).sort();

// Only the date is fake, so the timers and the files operate as usual.
function freezeDate() {
  vi.useFakeTimers({ toFake: ['Date'] });
  return Date.now();
}
afterEach(() => void vi.useRealTimers());

describe('tmdb data cache', () => {
  it('answers a second client with the same folder from disk, without a request', async () => {
    const { cacheDir, send, tmdb } = cached();
    const first = await tmdb().details('movie', 603);
    // The key of an entry does not hold the API key.
    expect(await tmdb({ apiKey: 'other-key' }).details('movie', 603)).toEqual(first);
    expect(send).toHaveBeenCalledTimes(1);
    const entries = await cacache.ls(join(cacheDir, 'data'));
    expect(Object.keys(entries)).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(KEY);
  });

  it.each<[string, number, (tmdb: Tmdb) => Promise<unknown>]>([
    ['movie details', DAY, (tmdb) => tmdb.details('movie', 1)],
    ['series details', DAY, (tmdb) => tmdb.details('tv', 1)],
    ['title details of a search', DAY, (tmdb) => tmdb.discoverySearch.details('movie', 1)],
    ['raw details', DAY, (tmdb) => tmdb.detailsRaw('movie', 1)],
    ['a season', DAY, (tmdb) => tmdb.season(1, 1)],
    ['the cast', DAY, (tmdb) => tmdb.cast('movie', 1)],
    ['recommendations', DAY, (tmdb) => tmdb.recommendations('movie', 1)],
    ['a page of recommendations', DAY, (tmdb) => tmdb.recommendationsPage('movie', 1)],
    ['similar titles', DAY, (tmdb) => tmdb.similar('movie', 1)],
    ['a person', DAY, (tmdb) => tmdb.person(1)],
    ['person credits', DAY, (tmdb) => tmdb.personCredits(1)],
    ['watch providers of a title', DAY, (tmdb) => tmdb.discoverySearch.providers('movie', 1, 'US')],
    ['a TVDB ID result', DAY, (tmdb) => tmdb.findSeriesByTvdb(1)],
    ['a TVDB ID result of a search', DAY, (tmdb) => tmdb.discoverySearch.findSeriesByTvdb(1)],
    ['the genre list', DAY, (tmdb) => tmdb.genreList('movie')],
    ['the Seerr genres', DAY, (tmdb) => tmdb.genres('movie')],
    ['the countries', DAY, (tmdb) => tmdb.watchRegions()],
    ['watch providers of a country', DAY, (tmdb) => tmdb.watchProviders('movie', 'US')],
    ['a search', 10 * MINUTE, (tmdb) => tmdb.search('matrix')],
    ['a search page', 10 * MINUTE, (tmdb) => tmdb.searchPage('matrix')],
    ['a discovery search', 10 * MINUTE, (tmdb) => tmdb.discoverySearch.page('matrix', 1)],
    ['discover results', 5 * MINUTE, (tmdb) => tmdb.discoverResults('movie')],
    ['a raw discover page', 5 * MINUTE, (tmdb) => tmdb.discover('movie', {})],
    ['trending', 5 * MINUTE, (tmdb) => tmdb.trending('all', 'day')],
  ])('keeps %s for %i ms', async (_name, age, call) => {
    const { send, tmdb } = cached();
    const start = freezeDate();
    await call(tmdb());
    const requests = send.mock.calls.length;
    vi.setSystemTime(start + age - 1_000);
    await call(tmdb());
    expect(send).toHaveBeenCalledTimes(requests);
    vi.setSystemTime(start + age + 1_000);
    await call(tmdb());
    expect(send).toHaveBeenCalledTimes(requests * 2);
  });

  it('keeps discover and trending no longer than a shorter ttlMs', async () => {
    const { send, tmdb } = cached();
    const read = async () => {
      await tmdb({ ttlMs: MINUTE }).discover('movie', {});
      await tmdb({ ttlMs: MINUTE }).trending('all', 'day');
    };
    const start = freezeDate();
    await read();
    vi.setSystemTime(start + MINUTE + 1_000);
    await read();
    expect(send).toHaveBeenCalledTimes(4);
  });

  it.each<[string, (tmdb: Tmdb, ttl?: number) => Promise<unknown>]>([
    ['a movie refresh', (tmdb, ttl) => tmdb.details('movie', 1, ttl)],
    ['a series refresh', (tmdb, ttl) => tmdb.details('tv', 1, ttl)],
    ['a season refresh', (tmdb, ttl) => tmdb.season(1, 1, ttl)],
    ['a key check', (tmdb) => tmdb.check()],
  ])('always sends a request for %s', async (_name, call) => {
    const { send, tmdb } = cached();
    // The first call fills the folder.
    await call(tmdb());
    const requests = send.mock.calls.length;
    await call(tmdb(), 0);
    expect(send).toHaveBeenCalledTimes(requests * 2);
  });

  it('gives an old entry while TMDB does not answer, but not one that is older than 180 days', async () => {
    let down = false;
    const { tmdb } = cached(() => (down ? json({}, 503) : answer()));
    const start = freezeDate();
    await tmdb().details('movie', 603);
    down = true;
    vi.setSystemTime(start + 179 * DAY);
    expect((await tmdb().details('movie', 603)).title).toBe('The Matrix');
    await expect(tmdb().details('movie', 603, 0)).rejects.toMatchObject({ code: 'unavailable' });
    vi.setSystemTime(start + 181 * DAY);
    await expect(tmdb().details('movie', 603)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('answers without the cache when the folder cannot be used, and logs a warning', async () => {
    const dir = tempCacheDir();
    // A file takes the place of the folder, so no read and no write of the cache operates.
    const cacheDir = join(dir, 'file');
    writeFileSync(cacheDir, '');
    logToFile(join(dir, 'ladarr.log'));
    try {
      const tmdb = client(fake(), { cacheDir });
      expect((await tmdb.details('movie', 603)).title).toBe('The Matrix');
      expect(await tmdb.image('w185', 'poster.jpg')).toEqual({ type: 'image/jpeg', data: IMAGE });
      await closeLog();
      expect(await recentLogs(100)).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'warn' })]));
    } finally {
      await closeLog();
    }
  });
});

describe('tmdb image cache', () => {
  it('downloads an image on the first call only', async () => {
    const { cacheDir, send, tmdb } = cached();
    // A request that waits for this spacing would not end in the time of the test. An image does not wait for it.
    const first = tmdb({ spacingMs: DAY });
    const image = { type: 'image/jpeg', data: IMAGE };
    expect(await first.image('w185', 'poster.jpg')).toEqual(image);
    expect(await first.image('w185', 'poster.jpg')).toEqual(image);
    expect(await tmdb().image('w185', 'poster.jpg')).toEqual(image);
    expect(send.mock.calls.map(([url]) => String(url))).toEqual([`${IMAGE_URL}/w185/poster.jpg`]);
    // Another size is another entry.
    await first.image('w92', 'poster.jpg');
    expect(send).toHaveBeenCalledTimes(2);
    expect(await keys(cacheDir, 'images')).toEqual(['w185/poster.jpg', 'w92/poster.jpg']);
    // An image does not change the health state.
    expect(first.status().ok).toBeNull();
  });

  it('downloads from the TMDB image host by default', async () => {
    const send = vi.fn(async (_url: URL | string) => picture());
    await client(send, { imageUrl: undefined }).image('original', 'logo.png');
    expect(send.mock.calls.map(([url]) => String(url))).toEqual(['https://image.tmdb.org/t/p/original/logo.png']);
  });

  it('rejects an image that TMDB does not have', async () => {
    const error = await client(async () => picture('text/html', 404)).image('w92', 'none.jpg').catch((e) => e);
    expect(error).toBeInstanceOf(TmdbError);
    expect(error.code).toBe('not_found');
  });

  it('downloads an image again after 180 days', async () => {
    const { send, tmdb } = cached();
    const start = freezeDate();
    await tmdb().image('w185', 'poster.jpg');
    vi.setSystemTime(start + 179 * DAY);
    await tmdb().image('w185', 'poster.jpg');
    expect(send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 181 * DAY);
    await tmdb().image('w185', 'poster.jpg');
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('a cache that is off', () => {
  it.each(['images', 'data'] as const)('neither reads nor writes the %s cache, and the other cache operates', async (kind) => {
    const { cacheDir, send, tmdb } = cached();
    let off = true;
    const one = tmdb({ enabled: (asked) => !(off && asked === kind) });
    // Reads one image and one answer, and returns the requests that this read sent to each host.
    const read = async () => {
      send.mockClear();
      await one.image('w92', 'poster.jpg');
      await one.cast('movie', 603);
      const images = send.mock.calls.filter(([url]) => String(url).startsWith(IMAGE_URL)).length;
      return { images, data: send.mock.calls.length - images };
    };
    const none = { images: 0, data: 0 };
    // Only the cache that is off needs a request again.
    const again = { ...none, [kind]: 1 };
    const start = freezeDate();
    expect(await read()).toEqual({ images: 1, data: 1 });
    expect(await read()).toEqual(again);
    expect(await keys(cacheDir, kind)).toEqual([]);
    // The client asks on each use.
    off = false;
    expect(await read()).toEqual(again);
    expect(await read()).toEqual(none);
    // The files stay, and the client does not change them while the cache is off.
    const saved = await cacache.ls(join(cacheDir, kind));
    off = true;
    vi.setSystemTime(start + 1_000);
    expect(await read()).toEqual(again);
    expect(await cacache.ls(join(cacheDir, kind))).toEqual(saved);
    off = false;
    expect(await read()).toEqual(none);
  });

  it('gives no old answer while TMDB does not answer, if the data cache is off', async () => {
    let down = false;
    let on = true;
    const { tmdb } = cached(() => (down ? json({}, 503) : answer()));
    const one = tmdb({ enabled: () => on });
    const start = freezeDate();
    await one.details('movie', 603);
    down = true;
    vi.setSystemTime(start + 2 * DAY);
    on = false;
    await expect(one.details('movie', 603)).rejects.toMatchObject({ code: 'unavailable' });
    on = true;
    expect((await one.details('movie', 603)).title).toBe('The Matrix');
  });
});

describe('cache sizes', () => {
  // The bytes of the blocks of the files, as du counts them. du also adds the blocks of the folders. Some file systems
  // give blocks to a folder, so a size can be in the range from the files to the files with the folders.
  function onDisk(folder: string) {
    const blocks = (path: string) => lstatSync(path).blocks * 512;
    let files = 0;
    let folders = blocks(folder);
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      const bytes = blocks(join(entry.parentPath, entry.name));
      if (entry.isDirectory()) folders += bytes;
      else files += bytes;
    }
    return { least: files, most: files + folders };
  }

  it('gives 0 for a folder that does not exist', async () => {
    expect(await client(fake(), { cacheDir: join(tempCacheDir(), 'none') }).sizes()).toEqual({ images: 0, data: 0 });
  });

  it('gives the bytes that the files of each cache take on disk', async () => {
    const { cacheDir, tmdb } = cached();
    const one = tmdb();
    // A different number of entries gives each cache a different size.
    await one.image('w92', 'poster.jpg');
    for (const id of [1, 2, 3]) await one.cast('movie', id);
    const sizes = await one.sizes();
    for (const kind of ['images', 'data'] as const) {
      const { least, most } = onDisk(join(cacheDir, kind));
      expect(least).toBeGreaterThan(0);
      expect(sizes[kind], kind).toBeGreaterThanOrEqual(least);
      expect(sizes[kind], kind).toBeLessThanOrEqual(most);
    }
  });
});

describe('image route', () => {
  const cacheDir = tempCacheDir();
  let fixed = false;
  // The name of the file selects the answer of the image host.
  const send = vi.fn(async (input: URL | string) => {
    const name = String(input).split('/').at(-1)!;
    if (name === 'down.jpg') throw new Error('offline');
    if (name === 'missing.jpg') return picture('text/html', 404);
    if (name === 'error.jpg') return picture('image/jpeg', 500);
    if (name === 'page.jpg' && !fixed) return picture('text/html');
    return picture(name.endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg');
  });
  let app: Awaited<ReturnType<typeof startTestApp>>;
  beforeAll(async () => {
    app = await startTestApp({ tmdb: client(send, { cacheDir }) });
  });
  afterAll(() => app.close());

  const image = (path: string) => fetch(`${app.base}/images/${path}`, { headers: { cookie: app.cookie } });

  it('requires a session', async () => {
    send.mockClear();
    expect((await fetch(`${app.base}/images/w92/poster.jpg`)).status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['w185/poster.jpg', 'image/jpeg'],
    ['w185/logo.svg', 'image/svg+xml'],
  ])('sends %s with its type and its headers', async (path, type) => {
    const res = await image(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(type);
    expect(res.headers.get('cache-control')).toBe('private, max-age=15552000, immutable');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(IMAGE);
  });

  it.each(['w92/a.jpg', 'w185/A-b_1.jpeg', 'w342/a.png', 'w1280/a.svg', 'h632/a.jpg', 'original/a.jpg'])('accepts %s', async (path) => {
    expect((await image(path)).status).toBe(200);
  });

  it.each([
    'w500/a.jpg',
    'W92/a.jpg',
    'w92/a.gif',
    'w92/a.JPG',
    'w92/a',
    'w92/.jpg',
    'w92/a.b.jpg',
    'w92/a%20b.jpg',
    'w92/..%2Fa.jpg',
    'w92/a.jpg%2F..',
  ])('answers 404 for %s, without a download', async (path) => {
    send.mockClear();
    expect((await image(path)).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['an image that TMDB does not have', 'missing.jpg', 404],
    ['a download that does not operate', 'down.jpg', 502],
    ['an error of the image host', 'error.jpg', 502],
    ['an answer that is not an image', 'page.jpg', 502],
  ])('answers an error for %s and does not save it', async (_name, file, status) => {
    expect((await image(`w92/${file}`)).status).toBe(status);
    expect(await keys(cacheDir, 'images')).not.toContain(`w92/${file}`);
  });

  it('downloads again after a bad answer, and saves the correct image', async () => {
    expect((await image('w342/page.jpg')).status).toBe(502);
    fixed = true;
    send.mockClear();
    expect((await image('w342/page.jpg')).status).toBe(200);
    expect((await image('w342/page.jpg')).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('image log', () => {
  it.each(['', '/ladarr'])('adds no inbound entry for an image request, with the URL base "%s"', async (urlBase) => {
    const db = await open('unused.json');
    db.data.apiKey = 'secret';
    const server = createApp({ urlBase, tmdb: client(fake()) }).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${urlBase}/api`;
    logToFile(join(tempCacheDir(), 'ladarr.log'));
    try {
      const get = async (path: string) => {
        const res = await fetch(`${base}${path}`, { headers: { 'x-api-key': 'secret' } });
        await res.arrayBuffer();
        return res.status;
      };
      expect(await get('/images/w92/poster.jpg')).toBe(200);
      // Another request shows that the log operates.
      expect(await get('/auth/status')).toBe(200);
      await closeLog();
      const entries = await recentLogs(100, { kind: 'requests' });
      const urls = entries.filter((entry) => entry.direction === 'inbound').map((entry) => (entry.request as { url: string }).url);
      expect(urls).toEqual([expect.stringContaining('/api/auth/status')]);
    } finally {
      server.closeAllConnections();
      server.close();
      await closeLog();
    }
  });
});

describe('cache route', () => {
  let app: Awaited<ReturnType<typeof startTestApp>>;
  let folder: ReturnType<typeof cached>;
  let fill: () => Promise<void>;
  beforeEach(async () => {
    folder = cached();
    const tmdb = folder.tmdb();
    fill = async () => {
      await tmdb.image('w92', 'poster.jpg');
      await tmdb.cast('movie', 603);
    };
    app = await startTestApp({ tmdb });
    await fill();
    folder.send.mockClear();
  });
  afterEach(() => app.close());

  const count = async () => ({ images: (await keys(folder.cacheDir, 'images')).length, data: (await keys(folder.cacheDir, 'data')).length });

  it.each([
    ['images', { images: 0, data: 1 }, `${IMAGE_URL}/w92/poster.jpg`],
    ['data', { images: 1, data: 0 }, 'https://tmdb.test/3/movie/603/credits'],
  ])('clears the %s cache only', async (kind, left, again) => {
    expect(await app.del(`/cache/${kind}`)).toEqual({ status: 200, body: { ok: true } });
    expect(await count()).toEqual(left);
    // Only the cache that is empty now needs a request.
    await fill();
    expect(folder.send.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([again]);
  });

  it('answers 403 to a session request without a CSRF token', async () => {
    const res = await fetch(`${app.base}/cache/images`, { method: 'DELETE', headers: { cookie: app.cookie } });
    expect(res.status).toBe(403);
    expect(await count()).toEqual({ images: 1, data: 1 });
  });

  it('answers 404 for an unknown kind', async () => {
    expect((await app.del('/cache/other')).status).toBe(404);
    expect(await count()).toEqual({ images: 1, data: 1 });
  });

  it('gives the size of each cache', async () => {
    const sizes = await folder.tmdb().sizes();
    expect(await app.get('/cache')).toEqual({ status: 200, body: sizes });
    expect(Math.min(sizes.images, sizes.data)).toBeGreaterThan(0);
    await app.del('/cache/images');
    expect((await app.get('/cache')).body).toEqual({ images: 0, data: sizes.data });
  });

  it('requires a session for the sizes', async () => {
    expect((await fetch(`${app.base}/cache`)).status).toBe(401);
  });
});

describe('cache routes without a TMDB client', () => {
  it('answer 503', async () => {
    const app = await startTestApp();
    try {
      const unavailable = { status: 503, body: { error: 'metadata_unavailable' } };
      expect(await app.get('/images/w92/poster.jpg')).toEqual(unavailable);
      expect(await app.del('/cache/images')).toEqual(unavailable);
      expect(await app.get('/cache')).toEqual(unavailable);
    } finally {
      app.close();
    }
  });
});

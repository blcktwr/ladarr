import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { entryOf } from '../helpers/test-queue.ts';
import type { MediaFile, Title } from '../../src/types.ts';
import type { SearchResult } from '@ladarr/shared/types';

const KEY = 'secret-key-1234';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The fake answers by path, like TMDB. It records every URL it gets.
function fakeTmdb(routes: Record<string, (url: URL) => Response | Promise<Response>>) {
  const calls: URL[] = [];
  const send = vi.fn(async (input: URL | string) => {
    const url = new URL(String(input));
    calls.push(url);
    const route = routes[url.pathname.replace('/3', '')];
    return route ? route(url) : json({ status_code: 34 }, 404);
  }) as unknown as typeof fetch;
  return { send, calls };
}

// The watch providers of the titles of the library in each region. TMDB no longer has movie 5, so it answers 404.
const SERVICES: Record<string, Record<string, number>> = {
  'movie/1': { ES: 8 },
  'movie/2': { US: 8 },
  'tv/3': { ES: 9 },
  'tv/4': { ES: 3 },
};

// The library lists answer from the library. Only the genre and the service filters need TMDB.
const libraryFake = () =>
  fakeTmdb({
    ...Object.fromEntries(
      Object.entries(SERVICES).map(([path, regions]) => [
        `/${path}/watch/providers`,
        () => json({ results: Object.fromEntries(Object.entries(regions).map(([region, id]) => [region, { link: 'https://tmdb.test', flatrate: [{ provider_id: id }] }])) }),
      ]),
    ),
    '/genre/movie/list': () =>
      json({
        genres: [
          { id: 28, name: 'Action' },
          { id: 12, name: 'Adventure' },
          { id: 878, name: 'Science Fiction' },
          { id: 35, name: 'Comedy' },
        ],
      }),
    '/genre/tv/list': () =>
      json({
        genres: [
          { id: 10759, name: 'Action & Adventure' },
          { id: 35, name: 'Comedy' },
          { id: 10762, name: 'Kids' },
          { id: 10765, name: 'Sci-Fi & Fantasy' },
        ],
      }),
  });

const client = (send: typeof fetch) =>
  createTmdb({ apiKey: KEY, fetch: send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, cacheDir: tempCacheDir() });

type DiscoveryBody = { page: number; totalPages: number; rows: { id: string; results: SearchResult[] }[] };

const apps: Awaited<ReturnType<typeof startTestApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
});

// A new app with these titles in its library. It has a TMDB client, unless the test says no.
async function start(titles: Title[] = [], { tmdb = true, banned = [] as string[], files = [] as MediaFile[] } = {}) {
  const fake = libraryFake();
  const app = await startTestApp(tmdb ? { tmdb: client(fake.send) } : {});
  apps.push(app);
  app.db.data.titles = Object.fromEntries(titles.map((item) => [item.key, item]));
  app.db.data.files = Object.fromEntries(files.map((file) => [file.id, file]));
  Object.assign(app.db.data.settings, { bannedLanguages: banned });
  const list = async (query = '') => {
    const { status, body } = await app.get(`/discovery?library=1${query ? `&${query}` : ''}`);
    return { status, body: body as DiscoveryBody };
  };
  return { ...app, calls: fake.calls, list };
}

// A title of the library. The key gives the media type and the TMDB ID.
function entry(key: string, meta: Partial<Title['meta']> = {}, extra: Partial<Title> = {}): Title {
  const [mediaType, id] = key.split(':') as ['movie' | 'tv', string];
  const make = mediaType === 'movie' ? movie : title;
  return make({ key, tmdbId: Number(id), ...extra, meta: { ...make().meta, tmdbId: Number(id), ...meta } });
}

// A file of a title. The date is the one of its download.
const file = (titleKey: string, addedAt: number, missing = false): MediaFile => ({
  id: `${titleKey}-${addedAt}`,
  titleKey,
  path: `/media/${titleKey}-${addedAt}.mkv`,
  sizeBytes: 1,
  mtimeMs: addedAt,
  episodes: [],
  missing,
  addedAt,
});

const resultsOf = (body: DiscoveryBody) => body.rows.flatMap((row) => row.results);
const keysOf = (body: DiscoveryBody) => resultsOf(body).map((result) => `${result.mediaType}:${result.tmdbId}`);
const titlesOf = (body: DiscoveryBody) => resultsOf(body).map((result) => result.title);

// The titles of most tests. Movie 5 has no date, no rating, no genres, and no country, as a title of an older version.
// Genre Kids is a genre of series only.
const LIBRARY = [
  entry('movie:1', { title: 'Alpha Movie', date: '1999-03-31', rating: 8.4, genres: ['Action', 'Science Fiction'], aliases: ['Alfa Film'], countries: ['US'] }, { addedAt: 1000 }),
  entry('movie:2', { title: 'Bravo Movie', date: '2005-06-01', rating: 6.2, genres: ['Comedy', 'Kids'], countries: ['ES'] }, { addedAt: 2000 }),
  entry('tv:3', { title: 'Charlie Show', date: '2010-01-20', rating: 9, genres: ['Action & Adventure', 'Kids'], countries: ['US', 'ES'] }, { addedAt: 3000 }),
  entry('tv:4', { title: 'Delta Show', date: '2020-02-08', rating: 7.3, genres: ['Comedy', 'Sci-Fi & Fantasy'], countries: ['JP'] }, { addedAt: 4000, seriesType: 'anime' }),
  entry('movie:5', { title: 'Echo Movie', date: null, rating: null }, { addedAt: 5000 }),
];
const ALL = ['movie:1', 'movie:2', 'movie:5', 'tv:3', 'tv:4'];

describe('discovery of the library', () => {
  it('answers one row with the titles of the library, and asks TMDB for no list', async () => {
    const app = await start(LIBRARY);
    const { status, body } = await app.list();
    expect(status).toBe(200);
    expect(body.page).toBe(1);
    expect(body.totalPages).toBe(1);
    expect(body.rows.map((row) => row.id)).toEqual(['titles']);
    expect(Object.keys(body).sort()).toEqual(['page', 'rows', 'totalPages']);
    expect(keysOf(body).sort()).toEqual(ALL);
    expect(resultsOf(body).find((result) => result.tmdbId === 1)).toMatchObject({ mediaType: 'movie', tmdbId: 1, title: 'Alpha Movie', libraryKey: 'movie:1' });
    expect(app.calls.filter((url) => /discover|search/.test(url.pathname))).toEqual([]);
  });

  it('carries the state of the queue and the availability of each title', async () => {
    const released = { date: '1999-03-31', releaseDates: [{ region: 'US', kind: 'digital' as const, date: '2019-06-01' }] };
    const app = await start([
      entry('movie:1', { title: 'In queue', ...released }),
      entry('movie:2', { title: 'Out of queue', ...released }),
      entry('tv:3', { title: 'Anime Show' }, { seriesType: 'anime', episodes: [episode(1, 1), episode(1, 2)] }),
    ]);
    app.db.data.queue['movie:1'] = entryOf({ id: 'movie:1', titleKey: 'movie:1', stage: 'downloading' }) as never;
    const results = resultsOf((await app.list()).body);
    const of = (key: string) => results.find((result) => `${result.mediaType}:${result.tmdbId}` === key);
    expect(of('movie:1')).toMatchObject({ libraryKey: 'movie:1', seriesType: null, queueStatus: 'downloading', availability: 'missing', counts: null });
    expect(of('movie:2')).toMatchObject({ libraryKey: 'movie:2', queueStatus: null, availability: 'missing' });
    expect(of('tv:3')).toMatchObject({
      libraryKey: 'tv:3',
      seriesType: 'anime',
      queueStatus: null,
      availability: 'missing',
      counts: { total: 2, eligible: 2, available: 0, upcoming: 0 },
    });
  });
});

describe('discovery of the library with filters', () => {
  it.each([
    ['type=movie', ['movie:1', 'movie:2', 'movie:5']],
    ['type=tv', ['tv:3', 'tv:4']],
    ['type=anime', ['tv:4']],
    ['type=none', ALL],
  ])('keeps the titles that match %s', async (query, expected) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body).sort()).toEqual(expected);
  });

  it.each([
    ['q=alpha', ['movie:1']],
    ['q=ALFA', ['movie:1']],
    ['q=%20charlie%20', ['tv:3']],
    ['q=show', ['tv:3', 'tv:4']],
    ['q=movie', ['movie:1', 'movie:2', 'movie:5']],
    ['q=nothing', []],
  ])('keeps the titles with a name or an alias that has the text of %s', async (query, expected) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body).sort()).toEqual(expected);
  });

  it.each([
    ['from=2005-06-01', ['movie:2', 'tv:3', 'tv:4']],
    ['to=2005-06-01', ['movie:1', 'movie:2']],
    ['from=2000-01-01&to=2015-12-31', ['movie:2', 'tv:3']],
    ['from=none&to=2010', ALL],
  ])('keeps the titles with a date that matches %s, and drops a title with no date when a bound is set', async (query, expected) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body).sort()).toEqual(expected);
  });

  it.each([
    ['ratingMin=6.2&ratingMax=8.4', [2, 3, 4]],
    ['ratingMin=8.4&ratingMax=8.4', [4]],
    ['ratingMin=8.4', [4, 5, 9]],
    ['ratingMax=8.4', [1, 2, 3, 4]],
    ['ratingMax=0', []],
    ['ratingMin=0&ratingMax=10', [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ['ratingMin=8.4&ratingMax=6.2', [1, 2, 3, 4, 5, 6, 7, 8, 9]],
  ] as const)('keeps the titles with a rating that matches %s', async (query, expected) => {
    // Movie 6 and movie 7 have no rating, and movie 8 has a rating of 0.
    const ratings = [6.19, 6.2, 7.3, 8.4, 8.41, null, null, 0, 10];
    const app = await start(ratings.map((rating, index) => entry(`movie:${index + 1}`, { title: `Rated ${index + 1}`, rating })));
    expect(keysOf((await app.list(query)).body).sort()).toEqual(expected.map((id) => `movie:${id}`).sort());
  });

  it.each([
    ['Action', ['movie:1', 'tv:3']],
    ['Adventure', ['tv:3']],
    ['Science%20Fiction', ['movie:1', 'tv:4']],
    ['Comedy', ['movie:2', 'tv:4']],
  ])('keeps the titles of the genre %s, with the name of the genre of each media type', async (genre, expected) => {
    const app = await start(LIBRARY);
    const { status, body } = await app.list(`genre=${genre}`);
    expect(status).toBe(200);
    expect(keysOf(body).sort()).toEqual(expected);
  });

  it('matches a genre only for the media type that has it', async () => {
    // Movie 2 has the text Kids, but TMDB has no genre Kids for movies. Series 3 has it.
    const app = await start(LIBRARY);
    expect(keysOf((await app.list('genre=Kids')).body)).toEqual(['tv:3']);
  });

  it('keeps a title with no genres in the list, and never in a genre filter', async () => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list()).body)).toContain('movie:5');
    for (const genre of ['Action', 'Adventure', 'Science%20Fiction', 'Comedy', 'Kids']) {
      expect(keysOf((await app.list(`genre=${genre}`)).body), genre).not.toContain('movie:5');
    }
  });

  it.each([
    ['type=tv&from=2015-01-01&genre=Comedy', ['tv:4']],
    ['q=movie&ratingMin=7&genre=Action', ['movie:1']],
  ])('keeps the titles that match all the filters of %s', async (query, expected) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body)).toEqual(expected);
  });

  it.each([
    ['country=ES', ['movie:2', 'tv:3']],
    ['country=es', ['movie:2', 'tv:3']],
    ['country=US', ['movie:1', 'tv:3']],
    ['country=FR', []],
    ['country=Spain', ALL],
    ['country=US&type=movie', ['movie:1']],
  ])('keeps the titles with a country of origin that matches %s, with no request to TMDB', async (query, expected) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body).sort()).toEqual(expected);
    expect(app.calls).toEqual([]);
  });

  it.each([
    ['region=ES&providers=8', ['movie:1']],
    ['region=ES&providers=8,9', ['movie:1', 'tv:3']],
    ['region=US&providers=8', ['movie:2']],
    ['region=US&providers=9', []],
    ['region=ES&providers=8,9&country=ES', ['tv:3']],
    ['region=ES&providers=3&country=JP', ['tv:4']],
  ])('keeps the titles with a watch provider that matches %s, and drops a title that TMDB no longer has', async (query, expected) => {
    const app = await start(LIBRARY);
    const { status, body } = await app.list(query);
    expect(status).toBe(200);
    expect(keysOf(body).sort()).toEqual(expected);
  });

  it.each(['providers=8,9', 'region=ES'])('has no effect from %s alone', async (query) => {
    const app = await start(LIBRARY);
    expect(keysOf((await app.list(query)).body).sort()).toEqual(ALL);
    expect(app.calls).toEqual([]);
  });
});

describe('discovery of the library with a sort', () => {
  // Movie 4 has no date, no rating, and no popularity. The insertion order is not the order of any sort.
  const a = entry('movie:1', { title: 'A', date: '2001-01-01', rating: 5, popularity: 30 }, { addedAt: 3000 });
  const b = entry('movie:2', { title: 'B', date: '1999-01-01', rating: 9, popularity: 10 }, { addedAt: 2000 });
  const c = entry('movie:3', { title: 'C', date: '2010-01-01', rating: 7, popularity: 20 }, { addedAt: 1000 });
  const d = entry('movie:4', { title: 'D', date: null, rating: null }, { addedAt: 500 });
  const SORTABLE = [c, a, d, b];
  const order = (...ids: number[]) => ids.map((id) => `movie:${id}`);

  it.each([
    ['popularity.asc', order(2, 3, 1, 4)],
    ['popularity.desc', order(1, 3, 2, 4)],
    ['release.asc', order(2, 1, 3, 4)],
    ['release.desc', order(3, 1, 2, 4)],
    ['rating.asc', order(1, 3, 2, 4)],
    ['rating.desc', order(2, 3, 1, 4)],
  ])('sorts by %s, with a title that has no value last', async (sort, expected) => {
    const app = await start(SORTABLE);
    expect(keysOf((await app.list(`sort=${sort}`)).body)).toEqual(expected);
    expect(app.calls).toEqual([]);
  });

  it.each(['popularity.asc', 'popularity.desc'])('puts a popularity of null last for %s', async (sort) => {
    const app = await start([entry('movie:1', { popularity: 0 }), entry('movie:2', { popularity: null })]);
    expect(keysOf((await app.list(`sort=${sort}`)).body)).toEqual(order(1, 2));
  });

  it('sorts by popularity, the highest first, when the query has no sort', async () => {
    const app = await start(SORTABLE);
    expect(keysOf((await app.list()).body)).toEqual(order(1, 3, 2, 4));
  });

  it.each(['added.asc', 'added.desc', 'none'])('sorts by popularity, the highest first, for the sort %s', async (sort) => {
    const app = await start(SORTABLE);
    expect(keysOf((await app.list(`sort=${sort}`)).body)).toEqual(order(1, 3, 2, 4));
  });

  it.each([
    ['available.asc', ['movie:2', 'movie:1', 'tv:3']],
    ['available.desc', ['tv:3', 'movie:1', 'movie:2']],
  ])('sorts by %s, the newest download of each title, with a title that has no file last', async (sort, expected) => {
    // The order of addition of the titles is not the order of their downloads.
    const titles = [
      entry('movie:1', {}, { addedAt: 1000 }),
      entry('movie:2', {}, { addedAt: 5000 }),
      entry('tv:3', {}, { addedAt: 2000 }),
      entry('movie:4', {}, { addedAt: 4000 }),
      entry('movie:5', {}, { addedAt: 3000 }),
    ];
    const files = [
      file('movie:1', 3000),
      // A file that is missing does not count.
      file('movie:2', 1000), file('movie:2', 9000, true),
      // A series takes its newest episode file.
      file('tv:3', 500), file('tv:3', 4000),
      file('movie:4', 9500, true),
    ];
    const app = await start(titles, { files });
    const keys = keysOf((await app.list(`sort=${sort}`)).body);
    expect(keys.slice(0, 3)).toEqual(expected);
    expect(keys.slice(3).sort()).toEqual(['movie:4', 'movie:5']);
  });
});

describe('discovery of the library with pages', () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => entry(`movie:${index + 1}`, { title: `Title ${index + 1}`, popularity: index + 1 }));
  // The names of the titles from the most popular one, as the page shows them.
  const names = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => `Title ${from - index}`);

  it('cuts pages of 48 titles, most popular first, and the last page is not full', async () => {
    const app = await start(many(100));
    const first = (await app.list()).body;
    expect(first).toMatchObject({ page: 1, totalPages: 3 });
    expect(titlesOf(first)).toEqual(names(100, 53));
    const second = (await app.list('page=2')).body;
    expect(second).toMatchObject({ page: 2, totalPages: 3 });
    expect(titlesOf(second)).toEqual(names(52, 5));
    const third = (await app.list('page=3')).body;
    expect(third).toMatchObject({ page: 3, totalPages: 3 });
    expect(titlesOf(third)).toEqual(names(4, 1));
  });

  it('reads the first page for a page that is not a number', async () => {
    const app = await start(many(100));
    const { body } = await app.list('page=none');
    expect(body.page).toBe(1);
    expect(titlesOf(body)).toEqual(names(100, 53));
  });

  it.each([
    [48, 1, 48],
    [49, 2, 1],
  ])('puts %s titles in %s pages, and %s titles in the last page', async (count, pages, last) => {
    const app = await start(many(count));
    const { body } = await app.list(`page=${pages}`);
    expect(body).toMatchObject({ page: pages, totalPages: pages });
    expect(titlesOf(body)).toHaveLength(last);
  });
});

describe('discovery of the library with a banned language', () => {
  const titles = [
    entry('movie:1', { title: 'Open Movie', originalLanguage: 'en' }),
    entry('movie:2', { title: 'Hindi Movie', originalLanguage: 'hi' }),
    entry('tv:3', { title: 'Chinese Show', originalLanguage: 'zh' }),
    entry('movie:4', { title: 'Silent Movie', originalLanguage: '' }),
  ];

  it('leaves out the titles in a banned language', async () => {
    const app = await start(titles, { banned: ['hi', 'zh'] });
    expect(keysOf((await app.list()).body).sort()).toEqual(['movie:1', 'movie:4']);
    expect(keysOf((await app.list('q=movie')).body).sort()).toEqual(['movie:1', 'movie:4']);
  });

  it('shows every title when no language is banned', async () => {
    const app = await start(titles);
    expect(keysOf((await app.list()).body).sort()).toEqual(['movie:1', 'movie:2', 'movie:4', 'tv:3']);
  });

  it('does not count a banned title in the pages', async () => {
    // 50 titles, and 3 of them are banned: 47 titles are in 1 page.
    const all = Array.from({ length: 50 }, (_, index) => entry(`movie:${index + 1}`, { title: `Title ${index + 1}`, originalLanguage: index < 3 ? 'hi' : 'en' }, { addedAt: index + 1 }));
    const app = await start(all, { banned: ['hi'] });
    const { body } = await app.list();
    expect(body.totalPages).toBe(1);
    expect(titlesOf(body)).toHaveLength(47);
  });
});

describe('discovery of the library without a TMDB client', () => {
  it('answers 200 with the titles and the filters that need no client', async () => {
    const app = await start(LIBRARY, { tmdb: false });
    const plain = await app.list();
    expect(plain.status).toBe(200);
    expect(plain.body.rows.map((row) => row.id)).toEqual(['titles']);
    expect(keysOf(plain.body).sort()).toEqual(ALL);
    const filtered = await app.list('type=tv&q=show&from=2015-01-01&ratingMin=7&sort=release.desc');
    expect(filtered.status).toBe(200);
    expect(keysOf(filtered.body)).toEqual(['tv:4']);
  });

  it.each([
    ['country=ES', ['movie:2', 'tv:3']],
    ['sort=popularity.desc', ALL],
    ['region=ES', ALL],
    ['providers=8', ALL],
  ])('answers 200 for %s', async (query, expected) => {
    const app = await start(LIBRARY, { tmdb: false });
    const { status, body } = await app.list(query);
    expect(status).toBe(200);
    expect(keysOf(body).sort()).toEqual(expected);
  });

  it.each(['genre=Action', 'region=ES&providers=8'])('answers 503 for the filter %s', async (query) => {
    const app = await start(LIBRARY, { tmdb: false });
    const { status, body } = await app.list(query);
    expect(status).toBe(503);
    expect(body).toEqual({ error: 'metadata_unavailable' });
  });
});

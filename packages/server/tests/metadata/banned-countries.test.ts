import { statSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// With these two countries, the movies 101 and 103 are banned.
const BANNED = ['IN', 'CN'];

// TMDB has no details for movie 104, so its detail request answers 404. Movie 100 is not in a list: it is the source
// of the related lists.
const DETAILS: Record<number, { origin: string[]; production: string[] }> = {
  100: { origin: ['US'], production: ['US'] },
  101: { origin: ['IN'], production: ['US'] },
  102: { origin: ['US'], production: ['IN'] },
  103: { origin: ['US', 'CN'], production: ['US'] },
};

// A list answer of TMDB has no country for a movie.
const listMovie = (id: number) => ({ id, media_type: 'movie', title: `Movie ${id}`, original_title: `Movie ${id}`, original_language: 'en', overview: '', release_date: `2020-01-0${id - 99}`, poster_path: null, genre_ids: [], vote_average: 7 });
const MOVIES = [101, 102, 103, 104].map(listMovie);
// The series and the person are from a banned country, and each one has the ID of a banned movie.
const SERIES = { id: 101, media_type: 'tv', name: 'Show Name', original_name: 'Show Name', original_language: 'en', overview: '', first_air_date: '2019-01-01', poster_path: null, genre_ids: [], origin_country: ['IN'] };
const PERSON = { id: 103, media_type: 'person', name: 'Actor One', known_for_department: 'Acting', profile_path: null, origin_country: ['IN'], known_for: [...MOVIES, SERIES] };

const COUNTRIES = [
  { iso_3166_1: 'US', english_name: 'United States of America', native_name: 'United States' },
  { iso_3166_1: 'CN', english_name: 'China', native_name: 'China' },
  { iso_3166_1: 'AQ', native_name: 'Antarctica' },
  { english_name: 'Nowhere' },
  { iso_3166_1: '', english_name: 'Blank Code' },
  { iso_3166_1: 'ZZ', english_name: '' },
  { iso_3166_1: 'IN', english_name: 'India', native_name: 'India' },
  { iso_3166_1: 'ES', english_name: 'Spain', native_name: 'España' },
];

// The answers go by path, like TMDB. A path in `failures` answers with that status.
function fakeTmdb() {
  const calls: string[] = [];
  const failures = new Map<string, number>();
  const page = (results: unknown[]) => ({ page: 1, total_pages: 1, total_results: results.length, results });
  const credits = {
    cast: [...MOVIES, SERIES].map((item) => ({ ...item, character: 'Lead' })),
    crew: [...MOVIES, SERIES].map((item) => ({ ...item, job: 'Director', department: 'Directing' })),
  };
  const routes: Record<string, unknown> = {
    '/search/multi': page([...MOVIES, SERIES, PERSON]),
    '/discover/movie': page(MOVIES),
    '/discover/tv': page([SERIES]),
    '/trending/all/day': page([...MOVIES, SERIES]),
    '/movie/100/similar': page(MOVIES),
    '/movie/100/recommendations': page(MOVIES),
    '/person/103': { id: 103, name: 'Actor One', combined_credits: credits },
    '/person/103/combined_credits': { id: 103, ...credits },
    '/tv/101': { ...SERIES, status: 'Ended', external_ids: {}, seasons: [] },
    '/configuration/countries': COUNTRIES,
  };
  for (const [id, { origin, production }] of Object.entries(DETAILS)) {
    routes[`/movie/${id}`] = {
      ...listMovie(Number(id)),
      status: 'Released',
      runtime: 100,
      external_ids: {},
      release_dates: { results: [] },
      alternative_titles: { titles: [] },
      origin_country: origin,
      production_countries: production.map((code) => ({ iso_3166_1: code, name: code })),
    };
  }
  const send = (async (input: URL | string) => {
    const path = new URL(String(input)).pathname.replace(/^\/3/, '');
    calls.push(path);
    const failure = failures.get(path);
    if (failure) return json({ status_message: 'Failure' }, failure);
    return path in routes ? json(routes[path]) : json({ status_code: 34 }, 404);
  }) as typeof fetch;
  return { send, calls, failures };
}

const apps: Awaited<ReturnType<typeof startTestApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
});

async function startApp(options: Parameters<typeof startTestApp>[0] = {}) {
  const app = await startTestApp(options);
  apps.push(app);
  return app;
}

// A new app, fake, and cache for each call, so no answer comes from an earlier test.
async function start(banned: string[] = BANNED) {
  const fake = fakeTmdb();
  const app = await startApp({ tmdb: createTmdb({ apiKey: 'k', fetch: fake.send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, cacheDir: tempCacheDir() }) });
  Object.assign(app.db.data.settings, { bannedCountries: banned });
  const root = app.base.replace(/\/api$/, '');
  // A call to a bridge, with the API key.
  async function bridge(method: string, path: string, body?: unknown) {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: { 'x-api-key': app.db.data.apiKey!, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
  }
  const seerr = (path: string) => bridge('GET', `/seerr/api/v1${path}`);
  return { ...app, fake, bridge, seerr };
}

const ALL_MOVIES = ['movie:101', 'movie:102', 'movie:103', 'movie:104'];
const OPEN_MOVIES = ['movie:102', 'movie:104'];
const SHOW = 'tv:101';

const keysOf = (results: any[]) => results.map((result) => `${result.mediaType}:${result.tmdbId}`).sort();
const rowsOf = (body: any) => body.rows.flatMap((row: any) => row.results);
const seerrKeys = (results: any[]) => results.map((result) => `${result.mediaType}:${result.id}`).sort();
const requestKeys = (body: any) => body.results.map((request: any) => `${request.type}:${request.media.tmdbId}`).sort();

describe('the banned countries setting', () => {
  it('starts with an empty list', async () => {
    const app = await startApp();
    expect((await app.get('/settings')).body.settings.bannedCountries).toEqual([]);
  });

  it('gives an empty list to a database file without the field', () => {
    const data = emptyData();
    delete (data.settings as unknown as Record<string, unknown>).bannedCountries;
    expect(withDefaults(data).settings).toMatchObject({ bannedCountries: [] });
  });

  it('keeps the saved list of a database file', () => {
    const data = emptyData();
    Object.assign(data.settings, { bannedCountries: ['IN'] });
    expect(withDefaults(data).settings).toMatchObject({ bannedCountries: ['IN'] });
  });

  it('saves the list and clears it', async () => {
    const app = await startApp();
    for (const bannedCountries of [['IN', 'CN'], []]) {
      const res = await app.patch('/settings', { bannedCountries });
      expect(res.status).toBe(200);
      expect(res.body.settings.bannedCountries).toEqual(bannedCountries);
      expect((await app.get('/settings')).body.settings.bannedCountries).toEqual(bannedCountries);
    }
  });

  it.each(['IN', null, true, 5, {}, ['in'], ['In'], ['IND'], ['I'], [''], [' IN'], ['IN '], ['I1'], ['ÑA'], [3], [null], [['IN']], ['CN', 'in']].map((value) => ({ value })))(
    'rejects $value and keeps the saved list',
    async ({ value }) => {
      const app = await startApp();
      expect((await app.patch('/settings', { bannedCountries: ['IN'] })).status).toBe(200);
      const res = await app.patch('/settings', { bannedCountries: value });
      expect(res).toEqual({ status: 400, body: { error: 'invalid_setting', field: 'bannedCountries' } });
      expect((await app.get('/settings')).body.settings.bannedCountries).toEqual(['IN']);
    },
  );
});

describe('the countries of the setting', () => {
  it('lists the countries of TMDB by name, without an item that lacks a code or a name', async () => {
    const { get } = await start([]);
    expect(await get('/settings/countries')).toEqual({
      status: 200,
      body: [
        { code: 'CN', name: 'China' },
        { code: 'IN', name: 'India' },
        { code: 'ES', name: 'Spain' },
        { code: 'US', name: 'United States of America' },
      ],
    });
  });

  it('answers 503 without TMDB', async () => {
    const app = await startApp();
    expect(await app.get('/settings/countries')).toEqual({ status: 503, body: { error: 'metadata_unavailable' } });
  });
});

const WEB_LISTS: { name: string; path: string; read: (body: any) => any[]; series: string[]; tmdb: string[] }[] = [
  { name: 'a search by name', path: '/search?query=Movie', read: (body) => body.results, series: [SHOW], tmdb: ['/search/multi'] },
  { name: 'the discovery lists', path: '/discovery', read: rowsOf, series: [SHOW], tmdb: ['/discover/movie', '/discover/tv'] },
  { name: 'a discovery search', path: '/discovery?q=Movie', read: rowsOf, series: [SHOW], tmdb: ['/search/multi'] },
  { name: 'the credits of a person', path: '/search/person/103', read: (body) => body.credits, series: [SHOW], tmdb: ['/person/103'] },
  { name: 'the recommendations of a movie', path: '/search/movie/100/recommendations', read: (body) => body.results, series: [], tmdb: ['/movie/100/recommendations'] },
];

describe('banned countries in the web API', () => {
  // Movie 102 has a banned production country only, and TMDB has no details for movie 104. Both stay.
  it.each(WEB_LISTS)('leaves the banned movies out of $name', async ({ path, read, series }) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(read(res.body))).toEqual([...OPEN_MOVIES, ...series]);
  });

  it.each(WEB_LISTS)('sends no detail request for $name while no country is banned', async ({ path, read, series, tmdb }) => {
    const { get, fake } = await start([]);
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(read(res.body))).toEqual([...ALL_MOVIES, ...series]);
    expect([...fake.calls].sort()).toEqual(tmdb);
  });

  describe.each([
    [503, 503, 'metadata_unavailable'],
    [401, 502, 'metadata_key_rejected'],
  ])('when TMDB answers %i for the details of a banned movie', (failure, status, error) => {
    it.each(WEB_LISTS)('fails $name', async ({ path }) => {
      const { get, fake } = await start();
      fake.failures.set('/movie/101', failure);
      expect(await get(path)).toEqual({ status, body: { error } });
    });
  });

  it.each([
    '/search?query=101',
    '/search?query=103',
    '/search?query=tmdb:101&type=movie',
    '/discovery?q=101',
    '/discovery?q=103',
    '/discovery?q=tmdb:101&type=movie',
  ])('does not find a banned movie with %s', async (path) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    const found = keysOf(res.body.results ?? rowsOf(res.body));
    expect(found).not.toContain('movie:101');
    expect(found).not.toContain('movie:103');
  });

  it.each([
    ['/search?query=102', 'movie:102'],
    ['/search?query=tmdb:102&type=movie', 'movie:102'],
    ['/discovery?q=102', 'movie:102'],
    ['/search?query=tmdb:101&type=tv', SHOW],
    ['/discovery?q=tmdb:101&type=tv', SHOW],
  ])('still answers %s with %s', async (path, key) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(res.body.results ?? rowsOf(res.body))).toEqual([key]);
  });

  it('keeps a person of a banned country', async () => {
    const { get } = await start();
    expect((await get('/discovery?q=Movie')).body.people).toEqual([{ id: 103, name: 'Actor One', profilePath: null }]);
    expect((await get('/search/person/103')).body.person).toMatchObject({ id: 103, name: 'Actor One' });
  });

  it.each([101, 103])('answers 404 for the page of banned movie %i', async (id) => {
    const { get } = await start();
    expect(await get(`/search/movie/${id}`)).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('shows the page of a movie with a banned production country, and the page of a series', async () => {
    const { get } = await start();
    expect(await get('/search/movie/102')).toMatchObject({ status: 200, body: { title: { mediaType: 'movie', tmdbId: 102 } } });
    expect(await get('/search/tv/101')).toMatchObject({ status: 200, body: { title: { mediaType: 'tv', tmdbId: 101 } } });
  });

  it.each(['/search/movie/101', '/search?query=101', '/search?query=tmdb:101&type=movie', '/discovery?q=101', '/discovery?q=tmdb:101&type=movie'])(
    'sends one detail request for %s while no country is banned',
    async (path) => {
      const { get, fake } = await start([]);
      expect((await get(path)).status).toBe(200);
      expect(fake.calls).toEqual(['/movie/101']);
    },
  );
});

const SEERR_LISTS: { name: string; path: string; read: (body: any) => any[]; others: string[]; tmdb: string[] }[] = [
  { name: 'the search', path: '/search?query=Movie', read: (body) => body.results, others: ['person:103', SHOW], tmdb: ['/search/multi'] },
  { name: 'the discover movies', path: '/discover/movies', read: (body) => body.results, others: [], tmdb: ['/discover/movie'] },
  { name: 'the upcoming movies', path: '/discover/movies/upcoming', read: (body) => body.results, others: [], tmdb: ['/discover/movie'] },
  { name: 'the trending list', path: '/discover/trending', read: (body) => body.results, others: [SHOW], tmdb: ['/trending/all/day'] },
  { name: 'the similar movies', path: '/movie/100/similar', read: (body) => body.results, others: [], tmdb: ['/movie/100/similar'] },
  { name: 'the recommended movies', path: '/movie/100/recommendations', read: (body) => body.results, others: [], tmdb: ['/movie/100/recommendations'] },
  { name: 'the cast credits of a person', path: '/person/103/combined_credits', read: (body) => body.cast, others: [SHOW], tmdb: ['/person/103/combined_credits'] },
  { name: 'the crew credits of a person', path: '/person/103/combined_credits', read: (body) => body.crew, others: [SHOW], tmdb: ['/person/103/combined_credits'] },
];

// One request for each movie of the fake, and one for the series.
function addRequests(db: Awaited<ReturnType<typeof start>>['db']) {
  const wanted = [['movie', 101], ['movie', 102], ['movie', 103], ['movie', 104], ['tv', 101]] as const;
  db.data.seerr.requests = Object.fromEntries(
    wanted.map(([mediaType, tmdbId], index) => [index + 1, { id: index + 1, mediaType, tmdbId, seasons: mediaType === 'tv' ? [1] : [], createdAt: 1, updatedAt: 1 }]),
  );
  db.data.seerr.requestSeq = wanted.length;
}

describe('banned countries in the Seerr bridge', () => {
  it.each(SEERR_LISTS)('leaves the banned movies out of $name', async ({ path, read, others }) => {
    const { seerr } = await start();
    const res = await seerr(path);
    expect(res.status).toBe(200);
    expect(seerrKeys(read(res.body))).toEqual([...OPEN_MOVIES, ...others]);
  });

  it.each(SEERR_LISTS)('sends no detail request for $name while no country is banned', async ({ path, read, others, tmdb }) => {
    const { seerr, fake } = await start([]);
    const res = await seerr(path);
    expect(res.status).toBe(200);
    expect(seerrKeys(read(res.body))).toEqual([...ALL_MOVIES, ...others]);
    expect(fake.calls).toEqual(tmdb);
  });

  describe.each([503, 401])('when TMDB answers %i for the details of a banned movie', (failure) => {
    it.each(SEERR_LISTS)('fails $name', async ({ path }) => {
      const { seerr, fake } = await start();
      fake.failures.set('/movie/101', failure);
      expect((await seerr(path)).status).toBe(503);
    });

    // The request list asked TMDB for nothing before, so it has no earlier answer for a failure.
    it('fails the request list', async () => {
      const { db, seerr, fake } = await start();
      addRequests(db);
      fake.failures.set('/movie/101', failure);
      expect((await seerr('/request')).status).toBeGreaterThanOrEqual(500);
    });
  });

  it('leaves the banned movies out of the known titles of a person', async () => {
    const { seerr } = await start();
    const person = (await seerr('/search?query=Movie')).body.results.find((result: any) => result.mediaType === 'person');
    expect(seerrKeys(person.knownFor)).toEqual([...OPEN_MOVIES, SHOW]);
  });

  it('leaves the requests for banned movies out, and counts the requests that it returns', async () => {
    const { db, seerr } = await start();
    addRequests(db);
    const res = await seerr('/request');
    expect(res.status).toBe(200);
    expect(requestKeys(res.body)).toEqual([...OPEN_MOVIES, SHOW]);
    expect(res.body.pageInfo.results).toBe(3);
    // A ban only hides, so the saved requests stay.
    expect(Object.keys(db.data.seerr.requests)).toHaveLength(5);
  });

  it('answers the request list without a TMDB request while no country is banned', async () => {
    const { db, seerr, fake } = await start([]);
    addRequests(db);
    const res = await seerr('/request');
    expect(requestKeys(res.body)).toEqual([...ALL_MOVIES, SHOW]);
    expect(res.body.pageInfo.results).toBe(5);
    expect(fake.calls).toEqual([]);
  });

  it.each([101, 103])('answers 404 for banned movie %i', async (id) => {
    const { seerr } = await start();
    expect((await seerr(`/movie/${id}`)).status).toBe(404);
  });

  it('shows a movie with a banned production country, and the series of a banned country', async () => {
    const { seerr } = await start();
    expect(await seerr('/movie/102')).toMatchObject({ status: 200, body: { id: 102 } });
    expect(await seerr('/tv/101')).toMatchObject({ status: 200, body: { id: 101 } });
    expect(seerrKeys((await seerr('/discover/tv')).body.results)).toEqual([SHOW]);
  });

  it('sends one detail request for a movie while no country is banned', async () => {
    const { seerr, fake } = await start([]);
    expect((await seerr('/movie/101')).status).toBe(200);
    expect(fake.calls).toEqual(['/movie/101']);
  });
});

describe('a change of the banned countries', () => {
  it('acts on the next request', async () => {
    const { db, get, patch, seerr } = await start([]);
    addRequests(db);
    const read = async () => ({
      search: keysOf((await get('/search?query=Movie')).body.results),
      page: (await get('/search/movie/101')).status,
      seerrPage: (await seerr('/movie/101')).status,
      requests: requestKeys((await seerr('/request')).body),
    });
    const shown = (movies: string[], status: number) => ({ search: [...movies, SHOW], page: status, seerrPage: status, requests: [...movies, SHOW] });

    expect(await read()).toEqual(shown(ALL_MOVIES, 200));
    expect((await patch('/settings', { bannedCountries: ['IN'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:102', 'movie:103', 'movie:104'], 404));
    expect((await patch('/settings', { bannedCountries: ['CN'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:101', 'movie:102', 'movie:104'], 200));
    expect((await patch('/settings', { bannedCountries: [] })).status).toBe(200);
    expect(await read()).toEqual(shown(ALL_MOVIES, 200));
  });
});

describe('a ban only hides', () => {
  async function startWithFolder() {
    const rig = await start();
    // The root can be any empty folder, and this one is removed after the tests.
    const path = tempCacheDir();
    rig.db.data.roots = { movie: { id: 'movie', path, mediaType: 'movie', dev: statSync(path).dev } };
    rig.db.data.settings.defaultRoots = { movie: 'movie', tv: null };
    return { ...rig, path };
  }

  it('adds a banned movie that the Seerr bridge requests', async () => {
    const { db, bridge } = await startWithFolder();
    const res = await bridge('POST', '/seerr/api/v1/request', { mediaType: 'movie', mediaId: 101 });
    expect(res).toMatchObject({ status: 201, body: { type: 'movie', media: { tmdbId: 101 } } });
    expect(db.data.titles['movie:101']).toBeDefined();
  });

  it('looks up and adds a banned movie on the Radarr bridge', async () => {
    const { db, bridge, path } = await startWithFolder();
    expect(await bridge('GET', '/radarr/api/v3/movie/lookup?term=tmdb:101')).toMatchObject({ status: 200, body: [{ tmdbId: 101, title: 'Movie 101' }] });
    const res = await bridge('POST', '/radarr/api/v3/movie', { tmdbId: 101, qualityProfileId: 1, rootFolderPath: path, monitored: true });
    expect(res).toMatchObject({ status: 201, body: { tmdbId: 101 } });
    expect(db.data.titles['movie:101']).toBeDefined();
  });

  it('adds and shows a banned movie in the library', async () => {
    const { get, post } = await startWithFolder();
    expect((await post('/library', { mediaType: 'movie', tmdbId: 101, add: 'paused' })).status).toBe(201);
    expect((await get('/library')).body).toMatchObject({ total: 1, items: [{ key: 'movie:101' }] });
    expect((await get('/library/movie:101')).status).toBe(200);
  });
});

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { COUNTRIES } from '@ladarr/shared/countries';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { emptyData, set, withDefaults } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { createRottenTomatoes } from '../../src/metadata/rotten-tomatoes.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { seerr as seerrPort } from '../../src/proxy/seerr.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';
import { movie, title } from '../helpers/test-fixtures.ts';
import { blockOutside, createRtFixture } from '../helpers/test-rotten-tomatoes.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// With these two languages, the movies 101 and 103 and the series 101 are banned.
const BANNED = ['hi', 'zh'];

// The original language and the country of each movie. The country has no effect, and movie 104 has no language.
// Movie 100 and series 100 are not in a list: they are the sources of the related lists.
const FACTS: Record<number, { language?: string; country: string }> = {
  100: { language: 'en', country: 'US' },
  101: { language: 'hi', country: 'US' },
  102: { language: 'en', country: 'IN' },
  103: { language: 'zh', country: 'CN' },
  104: { country: 'IN' },
};

// A list answer of TMDB has the original language of a movie. A list of one media type does not give the type of its
// items, and a mixed list does.
const listMovie = (id: number) => ({ id, title: `Movie ${id}`, original_title: `Movie ${id}`, original_language: FACTS[id]!.language, overview: '', release_date: `2020-01-0${id - 99}`, poster_path: null, genre_ids: [], vote_average: 7 });
const MOVIES = [101, 102, 103, 104].map(listMovie);
const MIXED_MOVIES = MOVIES.map((item) => ({ ...item, media_type: 'movie' }));
// Series 101 is in a banned language, and it has the ID of a banned movie. Series 106 is open.
const listShow = (id: number, name: string, language: string, country: string) => ({ id, name, original_name: name, original_language: language, overview: '', first_air_date: '2019-01-01', poster_path: null, genre_ids: [], origin_country: [country] });
const SERIES = listShow(101, 'Show Name', 'hi', 'IN');
const OPEN_SERIES = listShow(106, 'Open Show', 'en', 'IN');
const SOURCE_SERIES = listShow(100, 'Source Show', 'en', 'US');
const ALL_SERIES = [SERIES, OPEN_SERIES];
const MIXED_SERIES = ALL_SERIES.map((item) => ({ ...item, media_type: 'tv' }));
// TMDB gives no language for a person. This one has a banned language, so an answer must go by the media type.
const PERSON = { id: 103, media_type: 'person', name: 'Actor One', original_language: 'zh', known_for_department: 'Acting', profile_path: null, known_for: [...MIXED_MOVIES, ...MIXED_SERIES] };

// The name of a language in its own script is not the name that ladarr shows.
const LANGUAGES = [
  { iso_639_1: 'zh', english_name: 'Mandarin', name: '普通话' },
  { iso_639_1: 'es', english_name: 'Spanish', name: 'Español' },
  { iso_639_1: 'ab', name: 'Native Name Only' },
  { english_name: 'No Code', name: 'No Code' },
  { iso_639_1: '', english_name: 'Blank Code', name: 'Blank Code' },
  { iso_639_1: 'zz', english_name: '', name: 'Blank English Name' },
  { iso_639_1: 'hi', english_name: 'Hindi', name: 'हिन्दी' },
  { iso_639_1: 'en', english_name: 'English', name: 'English' },
];

// The answers go by path, like TMDB.
function fakeTmdb() {
  const calls: string[] = [];
  const page = (results: unknown[]) => ({ page: 1, total_pages: 1, total_results: results.length, results });
  const credits = {
    cast: [...MIXED_MOVIES, ...MIXED_SERIES].map((item) => ({ ...item, character: 'Lead' })),
    crew: [...MIXED_MOVIES, ...MIXED_SERIES].map((item) => ({ ...item, job: 'Director', department: 'Directing' })),
  };
  const routes: Record<string, unknown> = {
    '/search/multi': page([...MIXED_MOVIES, ...MIXED_SERIES, PERSON]),
    '/discover/movie': page(MOVIES),
    '/discover/tv': page(ALL_SERIES),
    '/trending/all/day': page([...MIXED_MOVIES, ...MIXED_SERIES]),
    '/person/103': { id: 103, name: 'Actor One', combined_credits: credits },
    '/person/103/combined_credits': { id: 103, ...credits },
    '/find/5501': { tv_results: [SERIES] },
    '/find/5506': { tv_results: [OPEN_SERIES] },
    '/configuration/languages': LANGUAGES,
  };
  for (const show of [...ALL_SERIES, SOURCE_SERIES]) {
    routes[`/tv/${show.id}`] = { ...show, status: 'Ended', external_ids: {}, seasons: [{ season_number: 1, episode_count: 1, air_date: '2019-01-01' }] };
    routes[`/tv/${show.id}/season/1`] = { episodes: [{ id: show.id * 10, episode_number: 1, name: 'One', air_date: '2019-01-01', runtime: 45 }] };
  }
  // Each title has its related lists and its cast, so a route of a banned title has an answer to give.
  for (const id of [100, 101, 102]) {
    for (const kind of ['similar', 'recommendations']) routes[`/movie/${id}/${kind}`] = page(MOVIES);
    routes[`/movie/${id}/credits`] = { cast: [{ id: 11, name: 'Actor Two', character: 'Lead' }] };
  }
  for (const id of [100, 101, 106]) {
    for (const kind of ['similar', 'recommendations']) routes[`/tv/${id}/${kind}`] = page(ALL_SERIES);
    routes[`/tv/${id}/credits`] = { cast: [{ id: 11, name: 'Actor Two', character: 'Lead' }] };
  }
  for (const [id, { country }] of Object.entries(FACTS)) {
    routes[`/movie/${id}`] = {
      ...listMovie(Number(id)),
      status: 'Released',
      runtime: 100,
      external_ids: {},
      release_dates: { results: [] },
      alternative_titles: { titles: [] },
      origin_country: [country],
    };
  }
  const send = (async (input: URL | string) => {
    const path = new URL(String(input)).pathname.replace(/^\/3/, '');
    calls.push(path);
    return path in routes ? json(routes[path]) : json({ status_code: 34 }, 404);
  }) as typeof fetch;
  return { send, calls };
}

const apps: Awaited<ReturnType<typeof startTestApp>>[] = [];
const servers: Server[] = [];
beforeAll(blockOutside);
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function startApp(options: Parameters<typeof startTestApp>[0] = {}) {
  const app = await startTestApp(options);
  apps.push(app);
  return app;
}

// The Seerr bridge has two addresses: the path of the app, and a port of its own.
const MOUNTS = ['path', 'port'] as const;
type Mount = (typeof MOUNTS)[number];

// The hits of the Rotten Tomatoes fake, so a title of the fake has scores to give.
const hit = (title: string, releaseYear: number) => ({ title, releaseYear, vanity: 'vanity', rottenTomatoes: { criticsScore: 90, audienceScore: 80, certifiedFresh: true } });

// A new app, fake, and cache for each call, so no answer comes from an earlier test.
async function start(banned: string[] = BANNED, { withTmdb = true, mount = 'path' as Mount } = {}) {
  const fake = fakeTmdb();
  const tmdb = createTmdb({ apiKey: 'k', fetch: fake.send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, cacheDir: tempCacheDir() });
  const rt = createRtFixture();
  rt.state.hits = [hit('Movie 101', 2020), hit('Movie 102', 2020), hit('Show Name', 2019), hit('Open Show', 2019)];
  const rottenTomatoes = createRottenTomatoes({ fetch: rt.fetch, url: 'https://rt.test/queries', cacheDir: tempCacheDir() });
  const options = { ...(withTmdb ? { tmdb } : {}), rottenTomatoes };
  const app = await startApp(options);
  Object.assign(app.db.data.settings, { bannedLanguages: banned });
  let seerrBase = `${app.base.replace(/\/api$/, '')}/seerr/api/v1`;
  if (mount === 'port') {
    const server = seerrPort({ events: createEvents(), enqueue: (input) => enqueue(input), ...options }).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    servers.push(server);
    seerrBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  }
  async function seerr(path: string) {
    set(app.db);
    const res = await fetch(`${seerrBase}${path}`, { headers: { 'x-api-key': app.db.data.apiKey! } });
    return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
  }
  return { ...app, fake, seerr };
}

const ALL_MOVIES = ['movie:101', 'movie:102', 'movie:103', 'movie:104'];
const OPEN_MOVIES = ['movie:102', 'movie:104'];
const SHOW = 'tv:101';
const OPEN_SHOW = 'tv:106';
// A movie with a request, and without a title in the library.
const UNSAVED = 'movie:105';

const keysOf = (results: any[]) => results.map((result) => `${result.mediaType}:${result.tmdbId}`).sort();
const rowsOf = (body: any) => body.rows.flatMap((row: any) => row.results);
const seerrKeys = (results: any[]) => results.map((result) => `${result.mediaType}:${result.id}`).sort();
const requestKeys = (body: any) => body.results.map((request: any) => `${request.type}:${request.media.tmdbId}`).sort();

describe('the banned languages setting', () => {
  it('starts with an empty list, and has no list of countries', async () => {
    const app = await startApp();
    const { settings } = (await app.get('/settings')).body;
    expect(settings.bannedLanguages).toEqual([]);
    expect(settings).not.toHaveProperty('bannedCountries');
  });

  it('gives an empty list to a database file without the field', () => {
    const data = emptyData();
    delete (data.settings as unknown as Record<string, unknown>).bannedLanguages;
    expect(withDefaults(data).settings).toMatchObject({ bannedLanguages: [] });
  });

  it('keeps the saved list of a database file', () => {
    const data = emptyData();
    Object.assign(data.settings, { bannedLanguages: ['hi'] });
    expect(withDefaults(data).settings).toMatchObject({ bannedLanguages: ['hi'] });
  });

  it('removes the banned countries of an older database file', () => {
    const data = emptyData();
    delete (data.settings as unknown as Record<string, unknown>).bannedLanguages;
    Object.assign(data.settings, { bannedCountries: ['IN'] });
    const { settings } = withDefaults(data);
    expect(settings).toMatchObject({ bannedLanguages: [] });
    expect(settings).not.toHaveProperty('bannedCountries');
  });

  it('saves the list and clears it', async () => {
    const app = await startApp();
    for (const bannedLanguages of [['hi', 'zh'], []]) {
      const res = await app.patch('/settings', { bannedLanguages });
      expect(res.status).toBe(200);
      expect(res.body.settings.bannedLanguages).toEqual(bannedLanguages);
      expect((await app.get('/settings')).body.settings.bannedLanguages).toEqual(bannedLanguages);
    }
  });

  it.each(['hi', null, true, 5, {}, ['HI'], ['Hi'], ['hin'], ['h'], [''], [' hi'], ['hi '], ['h1'], ['ñé'], ['zh-CN'], [3], [null], [['hi']], ['zh', 'HI']].map((value) => ({ value })))(
    'rejects $value and keeps the saved list',
    async ({ value }) => {
      const app = await startApp();
      expect((await app.patch('/settings', { bannedLanguages: ['hi'] })).status).toBe(200);
      const res = await app.patch('/settings', { bannedLanguages: value });
      expect(res).toEqual({ status: 400, body: { error: 'invalid_setting', field: 'bannedLanguages' } });
      expect((await app.get('/settings')).body.settings.bannedLanguages).toEqual(['hi']);
    },
  );

  it.each([[['IN']], [[]]])('rejects the banned countries %j as an unknown field', async (bannedCountries) => {
    const app = await startApp();
    expect(await app.patch('/settings', { bannedCountries })).toEqual({ status: 400, body: { error: 'invalid_setting', field: 'bannedCountries' } });
    expect((await app.get('/settings')).body.settings).not.toHaveProperty('bannedCountries');
  });
});

describe('the countries of the banned languages', () => {
  it('starts with an empty list', async () => {
    const app = await startApp();
    expect((await app.get('/settings')).body.settings.languageCountries).toEqual([]);
  });

  it('gives an empty list of countries to a database file without the field', () => {
    const data = emptyData();
    delete (data.settings as unknown as Record<string, unknown>).languageCountries;
    expect(withDefaults(data).settings).toMatchObject({ languageCountries: [] });
  });

  it('saves known countries and clears them', async () => {
    const app = await startApp();
    // The countries go first, so the server must read the languages of the same save.
    for (const changes of [{ languageCountries: ['IN', 'LK'], bannedLanguages: ['hi', 'si'] }, { languageCountries: ['LK'] }, { languageCountries: [] }]) {
      const res = await app.patch('/settings', changes);
      expect(res.status).toBe(200);
      expect(res.body.settings).toMatchObject(changes);
      expect((await app.get('/settings')).body.settings).toMatchObject(changes);
    }
  });

  it.each(['IN', null, true, 5, {}, ['XX'], ['US'], ['in'], ['IND'], [''], ['toString'], [3], [null], [['IN']], ['IN', 'XX']].map((value) => ({ value })))(
    'rejects the countries $value and keeps the saved list',
    async ({ value }) => {
      const app = await startApp();
      const saved = { bannedLanguages: ['hi'], languageCountries: ['IN'] };
      expect((await app.patch('/settings', saved)).status).toBe(200);
      const res = await app.patch('/settings', { languageCountries: value });
      expect(res).toEqual({ status: 400, body: { error: 'invalid_setting', field: 'languageCountries' } });
      expect((await app.get('/settings')).body.settings).toMatchObject(saved);
    },
  );

  it('removes each country that a save leaves with no banned language', async () => {
    const app = await startApp();
    const save = async (changes: object) => {
      const res = await app.patch('/settings', changes);
      expect(res.status).toBe(200);
      expect((await app.get('/settings')).body.settings).toEqual(res.body.settings);
      return res.body.settings.languageCountries;
    };
    // Bangladesh has no banned language.
    expect(await save({ bannedLanguages: ['hi', 'si'], languageCountries: ['IN', 'BD', 'LK'] })).toEqual(['IN', 'LK']);
    // India and Sri Lanka share ta.
    expect(await save({ bannedLanguages: ['ta'] })).toEqual(['IN', 'LK']);
    expect(await save({ bannedLanguages: ['hi'] })).toEqual(['IN']);
    expect(await save({ bannedLanguages: [] })).toEqual([]);
    // A removed country does not come back with its language.
    expect(await save({ bannedLanguages: ['hi'] })).toEqual([]);
  });

  it('gives each country valid language codes, without English and French', () => {
    // With this fallback, a code that no language has gets no name.
    const names = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });
    const countries = Object.entries(COUNTRIES);
    expect(countries).not.toEqual([]);
    for (const [country, codes] of countries) {
      expect(codes, country).not.toEqual([]);
      for (const code of codes) {
        expect(code, country).toMatch(/^[a-z]{2}$/);
        expect(names.of(code), `${country} ${code}`).toBeDefined();
        expect(['en', 'fr'], country).not.toContain(code);
      }
    }
  });
});

describe('the languages of the setting', () => {
  it('lists the languages of TMDB by English name, without an item that lacks a code or a name', async () => {
    const { get, fake } = await start([]);
    expect(await get('/settings/languages')).toEqual({
      status: 200,
      body: [
        { code: 'en', name: 'English' },
        { code: 'hi', name: 'Hindi' },
        { code: 'zh', name: 'Mandarin' },
        { code: 'es', name: 'Spanish' },
      ],
    });
    expect(fake.calls).toEqual(['/configuration/languages']);
  });

  it('answers 503 without TMDB', async () => {
    const app = await startApp();
    expect(await app.get('/settings/languages')).toEqual({ status: 503, body: { error: 'metadata_unavailable' } });
  });

  it('has no list of countries', async () => {
    const { get, fake } = await start([]);
    expect((await get('/settings/countries')).status).toBe(404);
    expect(fake.calls).toEqual([]);
  });
});

// `source` is the detail request of the title that a related list comes from. ladarr can need it for the language.
const WEB_LISTS: { name: string; path: string; read: (body: any) => any[]; keys: string[]; tmdb: string[]; source?: string }[] = [
  { name: 'a search by name', path: '/search?query=Movie', read: (body) => body.results, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/search/multi'] },
  { name: 'the discovery lists', path: '/discovery', read: rowsOf, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/discover/movie', '/discover/tv'] },
  { name: 'the discovery list of the series', path: '/discovery?type=tv', read: rowsOf, keys: [OPEN_SHOW], tmdb: ['/discover/tv'] },
  { name: 'a discovery search', path: '/discovery?q=Movie', read: rowsOf, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/search/multi'] },
  { name: 'a discovery search for series', path: '/discovery?q=Movie&type=tv', read: rowsOf, keys: [OPEN_SHOW], tmdb: ['/search/multi'] },
  { name: 'the credits of a person', path: '/search/person/103', read: (body) => body.credits, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/person/103'] },
  { name: 'the recommendations of a movie', path: '/search/movie/100/recommendations', read: (body) => body.results, keys: OPEN_MOVIES, tmdb: ['/movie/100/recommendations'], source: '/movie/100' },
  { name: 'the recommendations of a series', path: '/search/tv/100/recommendations', read: (body) => body.results, keys: [OPEN_SHOW], tmdb: ['/tv/100/recommendations'], source: '/tv/100' },
];

// The routes that address one title.
const TITLE_ROUTES = [
  ...['', '/cast', '/ratings', '/recommendations'].map((rest) => ({ mediaType: 'movie', banned: 101, open: 102, rest })),
  ...['', '/seasons', '/cast', '/ratings', '/recommendations'].map((rest) => ({ mediaType: 'tv', banned: 101, open: 106, rest })),
];

describe('banned languages in the web API', () => {
  // Movie 102 is from a country that speaks a banned language, and movie 104 has no language. Both stay.
  it.each(WEB_LISTS)('leaves the banned titles out of $name, with no other TMDB request', async ({ path, read, keys, tmdb, source }) => {
    const { get, fake } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(read(res.body))).toEqual(keys);
    expect(fake.calls.filter((call) => call !== source).sort()).toEqual(tmdb);
  });

  it.each(['/search?query=101', '/search?query=103', '/discovery?q=101', '/discovery?q=103'])('does not find a banned title with the bare ID of %s', async (path) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    const keys = keysOf(res.body.results ?? rowsOf(res.body));
    for (const key of ['movie:101', 'movie:103', SHOW]) expect(keys).not.toContain(key);
  });

  it.each([
    '/search?query=tmdb:101&type=movie',
    '/search?query=tmdb:101&type=tv',
    '/search?query=tvdb:5501',
    '/discovery?q=tmdb:101&type=movie',
    '/discovery?q=tmdb:101&type=tv',
    '/discovery?q=tvdb:5501',
  ])('does not find a banned title with %s', async (path) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(res.body.results ?? rowsOf(res.body))).toEqual([]);
  });

  it.each([
    ['/search?query=102', 'movie:102'],
    ['/search?query=tmdb:102&type=movie', 'movie:102'],
    ['/discovery?q=102', 'movie:102'],
    ['/search?query=104', 'movie:104'],
    ['/search?query=tmdb:106&type=tv', OPEN_SHOW],
    ['/search?query=tvdb:5506', OPEN_SHOW],
    ['/discovery?q=tmdb:106&type=tv', OPEN_SHOW],
  ])('still answers %s with %s', async (path, key) => {
    const { get } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(res.body.results ?? rowsOf(res.body))).toEqual([key]);
  });

  it('keeps a person', async () => {
    const { get } = await start();
    expect((await get('/discovery?q=Actor')).body.people).toEqual([{ id: 103, name: 'Actor One', profilePath: null }]);
    expect((await get('/search/person/103')).body.person).toMatchObject({ id: 103, name: 'Actor One' });
  });

  it.each([
    ['movie', 101],
    ['movie', 103],
    ['tv', 101],
  ])('answers 404 for the page of banned %s %i, after the detail request only', async (mediaType, id) => {
    const { get, fake } = await start();
    expect(await get(`/search/${mediaType}/${id}`)).toEqual({ status: 404, body: { error: 'not_found' } });
    expect([...new Set(fake.calls)]).toEqual([`/${mediaType}/${id}`]);
  });

  it.each(TITLE_ROUTES)('answers the search route of the banned $mediaType with "$rest" like a title that does not exist', async ({ mediaType, banned, open, rest }) => {
    const { get } = await start();
    const unknown = await get(`/search/${mediaType}/999${rest}`);
    expect(unknown.status).toBe(404);
    expect(await get(`/search/${mediaType}/${banned}${rest}`)).toEqual(unknown);
    expect((await get(`/search/${mediaType}/${open}${rest}`)).status).toBe(200);
  });

  it.each([
    ['movie', 102],
    ['movie', 104],
    ['tv', 106],
  ])('shows the page of %s %i', async (mediaType, tmdbId) => {
    const { get } = await start();
    expect(await get(`/search/${mediaType}/${tmdbId}`)).toMatchObject({ status: 200, body: { title: { mediaType, tmdbId } } });
  });
});

const SEERR_LISTS: { name: string; path: string; read: (body: any) => any[]; keys: string[]; tmdb: string[]; source?: string }[] = [
  { name: 'the search', path: '/search?query=Movie', read: (body) => body.results, keys: [...OPEN_MOVIES, 'person:103', OPEN_SHOW], tmdb: ['/search/multi'] },
  { name: 'the discover movies', path: '/discover/movies', read: (body) => body.results, keys: OPEN_MOVIES, tmdb: ['/discover/movie'] },
  { name: 'the upcoming movies', path: '/discover/movies/upcoming', read: (body) => body.results, keys: OPEN_MOVIES, tmdb: ['/discover/movie'] },
  { name: 'the discover series', path: '/discover/tv', read: (body) => body.results, keys: [OPEN_SHOW], tmdb: ['/discover/tv'] },
  { name: 'the upcoming series', path: '/discover/tv/upcoming', read: (body) => body.results, keys: [OPEN_SHOW], tmdb: ['/discover/tv'] },
  { name: 'the trending list', path: '/discover/trending', read: (body) => body.results, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/trending/all/day'] },
  { name: 'the similar movies', path: '/movie/100/similar', read: (body) => body.results, keys: OPEN_MOVIES, tmdb: ['/movie/100/similar'], source: '/movie/100' },
  { name: 'the recommended movies', path: '/movie/100/recommendations', read: (body) => body.results, keys: OPEN_MOVIES, tmdb: ['/movie/100/recommendations'], source: '/movie/100' },
  { name: 'the similar series', path: '/tv/100/similar', read: (body) => body.results, keys: [OPEN_SHOW], tmdb: ['/tv/100/similar'], source: '/tv/100' },
  { name: 'the recommended series', path: '/tv/100/recommendations', read: (body) => body.results, keys: [OPEN_SHOW], tmdb: ['/tv/100/recommendations'], source: '/tv/100' },
  { name: 'the cast credits of a person', path: '/person/103/combined_credits', read: (body) => body.cast, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/person/103/combined_credits'] },
  { name: 'the crew credits of a person', path: '/person/103/combined_credits', read: (body) => body.crew, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/person/103/combined_credits'] },
  { name: 'the known titles of a person', path: '/search?query=Movie', read: (body) => body.results.find((result: any) => result.mediaType === 'person').knownFor, keys: [...OPEN_MOVIES, OPEN_SHOW], tmdb: ['/search/multi'] },
];

const SEERR_TITLE_ROUTES = [
  ...['', '/ratings', '/similar', '/recommendations'].map((rest) => ({ mediaType: 'movie', banned: 101, open: 102, rest })),
  ...['', '/ratings', '/similar', '/recommendations'].map((rest) => ({ mediaType: 'tv', banned: 101, open: 106, rest })),
];

// A request for each title of the fake. Each one has a title in the library, but the request for movie 105.
function addRequests(db: Awaited<ReturnType<typeof start>>['db']) {
  const saved = [
    ...[101, 102, 103, 104].map((id) => movie({ key: `movie:${id}`, tmdbId: id, meta: { ...movie().meta, tmdbId: id, originalLanguage: FACTS[id]!.language ?? '' } })),
    ...ALL_SERIES.map(({ id, original_language }) => title({ key: `tv:${id}`, tmdbId: id, meta: { ...title().meta, tmdbId: id, originalLanguage: original_language } })),
  ];
  db.data.titles = Object.fromEntries(saved.map((item) => [item.key, item]));
  const wanted = [...saved, { mediaType: 'movie' as const, tmdbId: 105 }];
  db.data.seerr.requests = Object.fromEntries(
    wanted.map(({ mediaType, tmdbId }, index) => [index + 1, { id: index + 1, mediaType, tmdbId, seasons: mediaType === 'tv' ? [1] : [], createdAt: 1, updatedAt: 1 }]),
  );
  db.data.seerr.requestSeq = wanted.length;
}

describe.each(MOUNTS)('banned languages in the Seerr bridge on its %s', (mount) => {
  const startSeerr = (options: { withTmdb?: boolean; banned?: string[] } = {}) => start(options.banned ?? BANNED, { withTmdb: options.withTmdb ?? true, mount });

  it.each(SEERR_LISTS)('leaves the banned titles out of $name, with no other TMDB request', async ({ path, read, keys, tmdb, source }) => {
    const { seerr, fake } = await startSeerr();
    const res = await seerr(path);
    expect(res.status).toBe(200);
    expect(seerrKeys(read(res.body))).toEqual(keys);
    expect(fake.calls.filter((call) => call !== source)).toEqual(tmdb);
  });

  it.each(SEERR_TITLE_ROUTES)('answers the route of the banned $mediaType with "$rest" like a title that does not exist', async ({ mediaType, banned, open, rest }) => {
    const { seerr } = await startSeerr();
    const unknown = await seerr(`/${mediaType}/999${rest}`);
    // A caller reads the ratings of a title with no scores as an empty object.
    expect(unknown).toMatchObject(rest === '/ratings' ? { status: 200, body: {} } : { status: 404 });
    expect(await seerr(`/${mediaType}/${banned}${rest}`)).toEqual(unknown);
    const answer = await seerr(`/${mediaType}/${open}${rest}`);
    expect(answer.status).toBe(200);
    expect(answer.body).not.toEqual({});
  });

  it.each([
    { name: 'with TMDB', withTmdb: true },
    { name: 'without TMDB', withTmdb: false },
  ])('leaves the requests for banned titles out $name, and counts the requests that it returns', async ({ withTmdb }) => {
    const { db, seerr, fake } = await startSeerr({ withTmdb });
    addRequests(db);
    const res = await seerr('/request');
    expect(res.status).toBe(200);
    expect(requestKeys(res.body)).toEqual([...OPEN_MOVIES, UNSAVED, OPEN_SHOW]);
    expect(res.body.pageInfo).toEqual({ page: 1, pages: 1, results: 4 });
    expect(fake.calls).toEqual([]);
    // A ban only hides, so the saved requests stay.
    expect(Object.keys(db.data.seerr.requests)).toHaveLength(7);
  });

  it('leaves the banned titles out of the request count of the user', async () => {
    const { db, seerr, patch } = await startSeerr();
    addRequests(db);
    const counts = async () => [
      (await seerr('/auth/me')).body.requestCount,
      ...new Set((await seerr('/request')).body.results.map((request: any) => request.requestedBy.requestCount)),
    ];
    expect(await counts()).toEqual([4, 4]);
    expect((await patch('/settings', { bannedLanguages: [] })).status).toBe(200);
    expect(await counts()).toEqual([7, 7]);
  });

  it('takes the language of a request from the title in the library', async () => {
    const { db, seerr, fake } = await startSeerr();
    addRequests(db);
    // The saved languages differ from the answers of TMDB.
    db.data.titles['movie:101']!.meta.originalLanguage = 'en';
    db.data.titles['movie:102']!.meta.originalLanguage = 'hi';
    db.data.titles[SHOW]!.meta.originalLanguage = '';
    db.data.titles[OPEN_SHOW]!.meta.originalLanguage = 'zh';
    expect(requestKeys((await seerr('/request')).body)).toEqual(['movie:101', 'movie:104', UNSAVED, SHOW]);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['movie', 102],
    ['movie', 104],
    ['tv', 106],
  ])('shows the details of %s %i', async (mediaType, id) => {
    const { seerr } = await startSeerr();
    expect(await seerr(`/${mediaType}/${id}`)).toMatchObject({ status: 200, body: { id } });
  });

  it('acts on the next request after a change of the banned languages', async () => {
    const { db, get, patch, seerr } = await startSeerr({ banned: [] });
    addRequests(db);
    const read = async () => ({
      search: keysOf((await get('/search?query=Movie')).body.results),
      page: (await get('/search/movie/101')).status,
      seriesPage: (await get('/search/tv/101')).status,
      seerrPage: (await seerr('/movie/101')).status,
      seerrSeriesPage: (await seerr('/tv/101')).status,
      requests: requestKeys((await seerr('/request')).body),
    });
    const shown = (movies: string[], series: string[], movieStatus: number, seriesStatus: number) => ({
      search: [...movies, ...series],
      page: movieStatus,
      seriesPage: seriesStatus,
      seerrPage: movieStatus,
      seerrSeriesPage: seriesStatus,
      requests: [...movies, UNSAVED, ...series],
    });
    const every = shown(ALL_MOVIES, [SHOW, OPEN_SHOW], 200, 200);

    expect(await read()).toEqual(every);
    expect((await patch('/settings', { bannedLanguages: ['hi'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:102', 'movie:103', 'movie:104'], [OPEN_SHOW], 404, 404));
    expect((await patch('/settings', { bannedLanguages: ['zh'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:101', 'movie:102', 'movie:104'], [SHOW, OPEN_SHOW], 200, 200));
    expect((await patch('/settings', { bannedLanguages: [] })).status).toBe(200);
    expect(await read()).toEqual(every);
  });
});

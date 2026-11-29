import { statSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';
import { movie, title } from '../helpers/test-fixtures.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// With these two languages, the movies 101 and 103 are banned.
const BANNED = ['hi', 'zh'];

// The original language and the country of each movie. The country has no effect, and movie 104 has no language.
// Movie 100 is not in a list: it is the source of the related lists.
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
// The series is in a banned language, and it has the ID of a banned movie.
const SERIES = { id: 101, name: 'Show Name', original_name: 'Show Name', original_language: 'hi', overview: '', first_air_date: '2019-01-01', poster_path: null, genre_ids: [], origin_country: ['IN'] };
const MIXED_SERIES = { ...SERIES, media_type: 'tv' };
// TMDB gives no language for a person. This one has a banned language, so an answer must go by the media type.
const PERSON = { id: 103, media_type: 'person', name: 'Actor One', original_language: 'zh', known_for_department: 'Acting', profile_path: null, known_for: [...MIXED_MOVIES, MIXED_SERIES] };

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
    cast: [...MIXED_MOVIES, MIXED_SERIES].map((item) => ({ ...item, character: 'Lead' })),
    crew: [...MIXED_MOVIES, MIXED_SERIES].map((item) => ({ ...item, job: 'Director', department: 'Directing' })),
  };
  const routes: Record<string, unknown> = {
    '/search/multi': page([...MIXED_MOVIES, MIXED_SERIES, PERSON]),
    '/discover/movie': page(MOVIES),
    '/discover/tv': page([SERIES]),
    '/trending/all/day': page([...MIXED_MOVIES, MIXED_SERIES]),
    '/movie/100/similar': page(MOVIES),
    '/movie/100/recommendations': page(MOVIES),
    '/tv/101/similar': page([SERIES]),
    '/tv/101/recommendations': page([SERIES]),
    '/person/103': { id: 103, name: 'Actor One', combined_credits: credits },
    '/person/103/combined_credits': { id: 103, ...credits },
    '/tv/101': { ...SERIES, status: 'Ended', external_ids: {}, seasons: [] },
    '/configuration/languages': LANGUAGES,
  };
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
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
});

async function startApp(options: Parameters<typeof startTestApp>[0] = {}) {
  const app = await startTestApp(options);
  apps.push(app);
  return app;
}

// A new app, fake, and cache for each call, so no answer comes from an earlier test.
async function start(banned: string[] = BANNED, { withTmdb = true } = {}) {
  const fake = fakeTmdb();
  const tmdb = createTmdb({ apiKey: 'k', fetch: fake.send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, cacheDir: tempCacheDir() });
  const app = await startApp(withTmdb ? { tmdb } : {});
  Object.assign(app.db.data.settings, { bannedLanguages: banned });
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

const WEB_LISTS: { name: string; path: string; read: (body: any) => any[]; series: string[]; tmdb: string[] }[] = [
  { name: 'a search by name', path: '/search?query=Movie', read: (body) => body.results, series: [SHOW], tmdb: ['/search/multi'] },
  { name: 'the discovery lists', path: '/discovery', read: rowsOf, series: [SHOW], tmdb: ['/discover/movie', '/discover/tv'] },
  { name: 'a discovery search', path: '/discovery?q=Movie', read: rowsOf, series: [SHOW], tmdb: ['/search/multi'] },
  { name: 'the credits of a person', path: '/search/person/103', read: (body) => body.credits, series: [SHOW], tmdb: ['/person/103'] },
  { name: 'the recommendations of a movie', path: '/search/movie/100/recommendations', read: (body) => body.results, series: [], tmdb: ['/movie/100/recommendations'] },
];

describe('banned languages in the web API', () => {
  // Movie 102 is from a country that speaks a banned language, and movie 104 has no language. Both stay.
  it.each(WEB_LISTS)('leaves the banned movies out of $name, with no other TMDB request', async ({ path, read, series, tmdb }) => {
    const { get, fake } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(read(res.body))).toEqual([...OPEN_MOVIES, ...series]);
    expect([...fake.calls].sort()).toEqual(tmdb);
  });

  it('keeps the recommendations of a series', async () => {
    const { get } = await start();
    const res = await get('/search/tv/101/recommendations');
    expect(res.status).toBe(200);
    expect(keysOf(res.body.results)).toEqual([SHOW]);
  });

  it.each([
    ['/search?query=101', 101],
    ['/search?query=103', 103],
    ['/search?query=tmdb:101&type=movie', 101],
    ['/discovery?q=101', 101],
    ['/discovery?q=103', 103],
    ['/discovery?q=tmdb:101&type=movie', 101],
  ])('does not find a banned movie with %s, after one detail request', async (path, id) => {
    const { get, fake } = await start();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(keysOf(res.body.results ?? rowsOf(res.body))).not.toContain(`movie:${id}`);
    expect(fake.calls).toEqual([`/movie/${id}`]);
  });

  it.each([
    ['/search?query=102', 'movie:102'],
    ['/search?query=tmdb:102&type=movie', 'movie:102'],
    ['/discovery?q=102', 'movie:102'],
    ['/search?query=104', 'movie:104'],
    ['/search?query=tmdb:101&type=tv', SHOW],
    ['/discovery?q=tmdb:101&type=tv', SHOW],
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

  it.each([101, 103])('answers 404 for the page of banned movie %i, after one detail request', async (id) => {
    const { get, fake } = await start();
    expect(await get(`/search/movie/${id}`)).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(fake.calls).toEqual([`/movie/${id}`]);
  });

  it.each([
    ['movie', 102],
    ['movie', 104],
    ['tv', 101],
  ])('shows the page of %s %i', async (mediaType, tmdbId) => {
    const { get } = await start();
    expect(await get(`/search/${mediaType}/${tmdbId}`)).toMatchObject({ status: 200, body: { title: { mediaType, tmdbId } } });
  });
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
  { name: 'the known titles of a person', path: '/search?query=Movie', read: (body) => body.results.find((result: any) => result.mediaType === 'person').knownFor, others: [SHOW], tmdb: ['/search/multi'] },
];

// A request for each title of the fake. Each one has a title in the library, but the request for movie 105.
function addRequests(db: Awaited<ReturnType<typeof start>>['db']) {
  const saved = [
    ...[101, 102, 103, 104].map((id) => movie({ key: `movie:${id}`, tmdbId: id, meta: { ...movie().meta, tmdbId: id, originalLanguage: FACTS[id]!.language ?? '' } })),
    title({ key: SHOW, tmdbId: 101, meta: { ...title().meta, tmdbId: 101, originalLanguage: 'hi' } }),
  ];
  db.data.titles = Object.fromEntries(saved.map((item) => [item.key, item]));
  const wanted = [...saved, { mediaType: 'movie' as const, tmdbId: 105 }];
  db.data.seerr.requests = Object.fromEntries(
    wanted.map(({ mediaType, tmdbId }, index) => [index + 1, { id: index + 1, mediaType, tmdbId, seasons: mediaType === 'tv' ? [1] : [], createdAt: 1, updatedAt: 1 }]),
  );
  db.data.seerr.requestSeq = wanted.length;
}

describe('banned languages in the Seerr bridge', () => {
  it.each(SEERR_LISTS)('leaves the banned movies out of $name, with no other TMDB request', async ({ path, read, others, tmdb }) => {
    const { seerr, fake } = await start();
    const res = await seerr(path);
    expect(res.status).toBe(200);
    expect(seerrKeys(read(res.body))).toEqual([...OPEN_MOVIES, ...others]);
    expect(fake.calls).toEqual(tmdb);
  });

  it.each(['/discover/tv', '/discover/tv/upcoming', '/tv/101/similar', '/tv/101/recommendations'])('keeps the series of %s', async (path) => {
    const { seerr } = await start();
    const res = await seerr(path);
    expect(res.status).toBe(200);
    expect(seerrKeys(res.body.results)).toEqual([SHOW]);
  });

  it.each([
    { name: 'with TMDB', withTmdb: true },
    { name: 'without TMDB', withTmdb: false },
  ])('leaves the requests for banned movies out $name, and counts the requests that it returns', async ({ withTmdb }) => {
    const { db, seerr, fake } = await start(BANNED, { withTmdb });
    addRequests(db);
    const res = await seerr('/request');
    expect(res.status).toBe(200);
    expect(requestKeys(res.body)).toEqual([...OPEN_MOVIES, UNSAVED, SHOW]);
    expect(res.body.pageInfo).toEqual({ page: 1, pages: 1, results: 4 });
    expect(fake.calls).toEqual([]);
    // A ban only hides, so the saved requests stay.
    expect(Object.keys(db.data.seerr.requests)).toHaveLength(6);
  });

  it('takes the language of a request from the title in the library', async () => {
    const { db, seerr, fake } = await start();
    addRequests(db);
    // The saved languages differ from the answers of TMDB.
    db.data.titles['movie:101']!.meta.originalLanguage = 'en';
    db.data.titles['movie:102']!.meta.originalLanguage = 'hi';
    expect(requestKeys((await seerr('/request')).body)).toEqual(['movie:101', 'movie:104', UNSAVED, SHOW]);
    expect(fake.calls).toEqual([]);
  });

  it.each([101, 103])('answers 404 for banned movie %i, after one detail request', async (id) => {
    const { seerr, fake } = await start();
    expect((await seerr(`/movie/${id}`)).status).toBe(404);
    expect(fake.calls).toEqual([`/movie/${id}`]);
  });

  it.each([
    ['movie', 102],
    ['movie', 104],
    ['tv', 101],
  ])('shows the details of %s %i', async (mediaType, id) => {
    const { seerr } = await start();
    expect(await seerr(`/${mediaType}/${id}`)).toMatchObject({ status: 200, body: { id } });
  });
});

describe('a change of the banned languages', () => {
  it('acts on the next request', async () => {
    const { db, get, patch, seerr } = await start([]);
    addRequests(db);
    const read = async () => ({
      search: keysOf((await get('/search?query=Movie')).body.results),
      page: (await get('/search/movie/101')).status,
      seerrPage: (await seerr('/movie/101')).status,
      requests: requestKeys((await seerr('/request')).body),
    });
    const shown = (movies: string[], status: number) => ({ search: [...movies, SHOW], page: status, seerrPage: status, requests: [...movies, UNSAVED, SHOW] });

    expect(await read()).toEqual(shown(ALL_MOVIES, 200));
    expect((await patch('/settings', { bannedLanguages: ['hi'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:102', 'movie:103', 'movie:104'], 404));
    expect((await patch('/settings', { bannedLanguages: ['zh'] })).status).toBe(200);
    expect(await read()).toEqual(shown(['movie:101', 'movie:102', 'movie:104'], 200));
    expect((await patch('/settings', { bannedLanguages: [] })).status).toBe(200);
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

  it('adds a banned movie that the Seerr bridge requests, and leaves the request out of the list', async () => {
    const { db, bridge, seerr } = await startWithFolder();
    const res = await bridge('POST', '/seerr/api/v1/request', { mediaType: 'movie', mediaId: 101 });
    expect(res).toMatchObject({ status: 201, body: { type: 'movie', media: { tmdbId: 101 } } });
    expect(db.data.titles['movie:101']).toBeDefined();
    expect((await seerr('/request')).body).toMatchObject({ pageInfo: { results: 0 }, results: [] });
    expect(Object.keys(db.data.seerr.requests)).toHaveLength(1);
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

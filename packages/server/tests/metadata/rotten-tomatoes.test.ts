import { join } from 'node:path';
import cacache from 'cacache';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRottenTomatoes, jaro } from '../../src/metadata/rotten-tomatoes.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import type { RottenTomatoesOptions, TitleMeta } from '../../src/types.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';
import { blockOutside, createRtFixture, MOVIE_RATINGS, RT_MOVIE, SHOW_RATINGS } from '../helpers/test-rotten-tomatoes.ts';
import { createTmdbFixture, MOVIE_ID, SERIES_ID } from '../helpers/test-wholphin.ts';

const HOUR = 60 * 60_000;
const MOVIE = { mediaType: 'movie', title: 'Movie Name', year: 2019 } as const;
const SHOW = { mediaType: 'tv', title: 'Show Name', year: 2020 } as const;

type Query = Pick<TitleMeta, 'mediaType' | 'title' | 'year'>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answering = (body: unknown) => (async () => json(body)) as typeof fetch;
const answerOf = (hits: unknown[]) => ({ results: [{ index: 'content_rt', hits }] });

// Each client has its own cache folder, so no test reads the answer of another test.
const client = (send: typeof fetch, extra: Partial<RottenTomatoesOptions> = {}) =>
  createRottenTomatoes({ fetch: send, url: 'https://rt.test/queries', cacheDir: tempCacheDir(), ...extra });

// A hit that fits MOVIE. Its vanity names it in the result.
const hit = (vanity: string, extra: Record<string, unknown> = {}) => ({ ...RT_MOVIE, vanity, ...extra });

// The vanity of the hit that the client selects, or null.
async function pick(hits: unknown[], query: Query = MOVIE) {
  const result = await client(answering(answerOf(hits))).ratings(query);
  return result && result.url.split('/').at(-1);
}

// The result for the movie, with some values of the scores of its hit replaced.
const scored = (scores: Record<string, unknown>) =>
  client(answering(answerOf([{ ...RT_MOVIE, rottenTomatoes: { ...RT_MOVIE.rottenTomatoes, ...scores } }]))).ratings(MOVIE);

const searchOf = (query: string, type: 'movie' | 'tv') => ({
  requests: [{ indexName: 'content_rt', query, params: `filters=${encodeURIComponent(`isEmsSearchable=1 AND type:"${type}"`)}&hitsPerPage=20` }],
});

beforeAll(blockOutside);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('jaro', () => {
  it.each([
    ['martha', 'marhta', 0.944444],
    ['dixon', 'dicksonx', 0.766667],
    ['abc', 'xyz', 0],
    ['a', 'a', 1],
    ['', 'a', 0],
  ])('compares "%s" with "%s"', (a, b, expected) => {
    expect(jaro(a, b)).toBeCloseTo(expected, 6);
  });
});

describe('rotten tomatoes request', () => {
  it('searches a movie at the default URL, without the word "the"', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const rt = createRtFixture();
    await createRottenTomatoes({ fetch: rt.fetch, cacheDir: tempCacheDir() }).ratings({ ...MOVIE, title: 'The Theory of the Name' });
    expect(rt.calls).toHaveLength(1);
    const { url, init } = rt.calls[0]!;
    expect(url).toBe('https://79frdp12pn-dsn.algolia.net/1/indexes/*/queries');
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      'content-type': 'application/json',
      'x-algolia-application-id': '79FRDP12PN',
      'x-algolia-api-key': '175588f6e5f8319b27702e4cc4013561',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(JSON.parse(String(init.body))).toEqual(searchOf('Theory of Name', 'movie'));
  });

  it('searches a series with its full title', async () => {
    const rt = createRtFixture();
    await client(rt.fetch).ratings({ ...SHOW, title: 'The Show Name' });
    expect(JSON.parse(String(rt.calls[0]!.init.body))).toEqual(searchOf('The Show Name', 'tv'));
  });
});

describe('rotten tomatoes result', () => {
  it('gives the scores of a movie', async () => {
    expect(await client(createRtFixture().fetch).ratings(MOVIE)).toEqual(MOVIE_RATINGS);
  });

  it('gives the scores of a series, which is never certified', async () => {
    expect(await client(createRtFixture().fetch).ratings(SHOW)).toEqual(SHOW_RATINGS);
  });

  it.each([
    [59, 'Rotten', 60, 'Upright'],
    [60, 'Fresh', 59, 'Spilled'],
  ])('rates the critics score %i as %s and the audience score %i as %s', async (criticsScore, criticsRating, audienceScore, audienceRating) => {
    expect(await scored({ certifiedFresh: false, criticsScore, audienceScore })).toMatchObject({ criticsRating, criticsScore, audienceRating, audienceScore });
  });
});

// The scores in the comments are the totals of the plan: title × year × scores.
describe('rotten tomatoes match', () => {
  it('selects the best of many hits', async () => {
    const hits = [
      hit('unrelated', { title: 'Quiet Harbor' }),
      hit('near', { title: 'Movie Names' }),
      hit('one-year', { releaseYear: 2018 }),
      hit('exact'),
      hit('two-years', { releaseYear: 2021 }),
    ];
    expect(await pick(hits)).toBe('exact');
  });

  it.each([2017, 2021])('accepts the release year %i for a title of 2019', async (releaseYear) => {
    expect(await pick([hit('movie', { releaseYear })])).toBe('movie');
  });

  it.each([2016, 2022])('rejects the release year %i for a title of 2019', async (releaseYear) => {
    expect(await pick([hit('movie', { releaseYear })])).toBeNull();
  });

  it('ignores the release year for a title with no year', async () => {
    expect(await pick([hit('old', { releaseYear: 1950 })], { ...MOVIE, year: null })).toBe('old');
  });

  it.each(['aka', 'titles'])('matches a title that only %s holds', async (field) => {
    const alias = hit('alias', { title: 'Quiet Harbor', [field]: ['Movie Name'] });
    expect(await pick([alias])).toBe('alias');
    // An alias counts 0.8, so two years of difference give 0.16, which is under the limit of 0.175.
    expect(await pick([{ ...alias, releaseYear: 2021 }])).toBeNull();
  });

  it('prefers a primary title to an alias', async () => {
    expect(await pick([hit('alias', { title: 'Quiet Harbor', aka: ['Movie Name'] }), hit('primary')])).toBe('primary');
  });

  it('compares titles without case and punctuation', async () => {
    const hits = [hit('near', { title: 'Movie Names' }), hit('same', { title: 'MOVIE: NAME!' })];
    expect(await pick(hits, { ...MOVIE, title: 'movie, name.' })).toBe('same');
    // The letters of every script stay.
    expect(await pick([hit('other', { title: 'もののけ姫' })], { ...MOVIE, title: '千と千尋' })).toBeNull();
  });

  // Movie Names 0.242 and Home Alone 0.176 are above the limit of 0.175. Mime 0.171 and Quiet Harbor 0.144 are not.
  it.each([
    ['Movie Names', 'inexact'],
    ['Home Alone', 'inexact'],
    ['Mime', null],
    ['Quiet Harbor', null],
  ])('selects an inexact title only above the limit: %s', async (title, expected) => {
    expect(await pick([hit('inexact', { title })])).toBe(expected);
  });

  it('gives null when the best hit has no scores', async () => {
    const bare = hit('bare', { rottenTomatoes: undefined });
    expect(await pick([bare])).toBeNull();
    // A hit without scores counts half. That is 0.5 here, which is more than the 0.242 of the near title.
    expect(await pick([bare, hit('near', { title: 'Movie Names' })])).toBeNull();
    expect(await pick([bare, hit('scored')])).toBe('scored');
  });
});

describe('rotten tomatoes answer checks', () => {
  it.each([
    ['no title', { title: undefined }],
    ['a title that is not a text', { title: 5 }],
    ['no vanity', { vanity: undefined }],
    ['a vanity that is not a text', { vanity: 5 }],
    ['no release year', { releaseYear: undefined }],
    ['a release year that is not a number', { releaseYear: '2019' }],
  ])('ignores a hit with %s', async (_name, fault) => {
    // The alias, and a search with no year, would make the faulty hit the best one.
    const faulty = { ...hit('faulty', { aka: ['Movie Name'] }), ...fault };
    const query = { ...MOVIE, year: null };
    expect(await pick([faulty], query)).toBeNull();
    expect(await pick([faulty, hit('near', { title: 'Movie Names' })], query)).toBe('near');
  });

  it('ignores a hit that is not an object', async () => {
    expect(await pick([null, 'Movie Name', 5, hit('good')])).toBe('good');
  });

  it('ignores an alias that is not a text', async () => {
    const query = { ...MOVIE, title: '1917' };
    const alias = (names: Record<string, unknown>) => hit('alias', { title: 'Quiet Harbor', ...names });
    expect(await pick([alias({ aka: [1917, null, {}], titles: [1917] })], query)).toBeNull();
    expect(await pick([alias({ aka: [1917, null, {}, '1917'] })], query)).toBe('alias');
    expect(await pick([alias({ titles: [null, '1917'] })], query)).toBe('alias');
  });

  describe.each([
    ['criticsScore', 'criticsRating'],
    ['audienceScore', 'audienceRating'],
  ])('%s', (score, rating) => {
    it.each([101, -1, '91', null, undefined])('omits the value %j and its rating', async (value) => {
      const expected: Record<string, unknown> = { ...MOVIE_RATINGS };
      delete expected[score];
      delete expected[rating];
      expect(await scored({ [score]: value })).toEqual(expected);
    });
  });

  it('keeps the scores 0 and 100', async () => {
    expect(await scored({ certifiedFresh: false, criticsScore: 0, audienceScore: 100 })).toMatchObject({ criticsRating: 'Rotten', criticsScore: 0, audienceRating: 'Upright', audienceScore: 100 });
    expect(await scored({ certifiedFresh: false, criticsScore: 100, audienceScore: 0 })).toMatchObject({ criticsRating: 'Fresh', criticsScore: 100, audienceRating: 'Spilled', audienceScore: 0 });
  });

  it('encodes the vanity in the URL', async () => {
    const result = await client(answering(answerOf([hit('a b/c?d#e')]))).ratings(MOVIE);
    expect(result?.url).toBe('https://www.rottentomatoes.com/m/a%20b%2Fc%3Fd%23e');
  });

  it('reads the hits of the content index only', async () => {
    const people = { index: 'people_rt', hits: [hit('person')] };
    expect(await client(answering({ results: [people] })).ratings(MOVIE)).toBeNull();
    expect(await client(answering({ results: [people, ...answerOf([RT_MOVIE]).results] })).ratings(MOVIE)).toEqual(MOVIE_RATINGS);
  });

  it.each([
    ['no results', {}],
    ['an empty list of results', { results: [] }],
    ['no hits', { results: [{ index: 'content_rt' }] }],
    ['an empty list of hits', answerOf([])],
  ])('gives null for an answer with %s', async (_name, body) => {
    expect(await client(answering(body)).ratings(MOVIE)).toBeNull();
  });

  it('sends no request for an empty title', async () => {
    const rt = createRtFixture();
    expect(await client(rt.fetch).ratings({ ...MOVIE, title: '' })).toBeNull();
    expect(rt.calls).toEqual([]);
  });
});

describe('rotten tomatoes errors', () => {
  it.each<[string, typeof fetch]>([
    [
      'a fetch that throws',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['an answer 403', async () => json(answerOf([RT_MOVIE]), 403)],
    ['an answer that is not JSON', async () => new Response('<html></html>')],
    // This request ends only when its signal stops it.
    ['a timeout', (_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))],
  ])('gives null for %s, and sends a new request the next time', async (_name, failure) => {
    const send = vi.fn(createRtFixture().fetch).mockImplementationOnce(failure);
    const rt = client(send, { timeoutMs: 20 });
    expect(await rt.ratings(MOVIE)).toBeNull();
    expect(await rt.ratings(MOVIE)).toEqual(MOVIE_RATINGS);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('rotten tomatoes cache', () => {
  // Only the date is fake, so the timers and the files operate as usual.
  function freezeDate() {
    vi.useFakeTimers({ toFake: ['Date'] });
    return Date.now();
  }

  it.each([
    ['a result', [RT_MOVIE], MOVIE_RATINGS],
    ['no match', [], null],
  ])('answers a second client with the same folder from disk for %s', async (_name, hits, expected) => {
    const fixture = createRtFixture();
    fixture.state.hits = hits;
    const cacheDir = tempCacheDir();
    expect(await client(fixture.fetch, { cacheDir }).ratings(MOVIE)).toEqual(expected);
    expect(await client(fixture.fetch, { cacheDir }).ratings(MOVIE)).toEqual(expected);
    expect(fixture.calls).toHaveLength(1);
  });

  it('keeps an answer for 12 hours', async () => {
    const fixture = createRtFixture();
    const rt = client(fixture.fetch);
    const start = freezeDate();
    await rt.ratings(MOVIE);
    vi.setSystemTime(start + 12 * HOUR - 1_000);
    await rt.ratings(MOVIE);
    expect(fixture.calls).toHaveLength(1);
    vi.setSystemTime(start + 12 * HOUR + 1_000);
    await rt.ratings(MOVIE);
    expect(fixture.calls).toHaveLength(2);
  });

  it('reads and writes nothing while the cache is off', async () => {
    const fixture = createRtFixture();
    const cacheDir = tempCacheDir();
    let on = false;
    const rt = client(fixture.fetch, { cacheDir, enabled: () => on });
    // The number of requests after one more call.
    const read = async () => {
      await rt.ratings(MOVIE);
      return fixture.calls.length;
    };
    expect([await read(), await read()]).toEqual([1, 2]);
    expect(await cacache.ls(join(cacheDir, 'data'))).toEqual({});
    on = true;
    expect([await read(), await read()]).toEqual([3, 3]);
    on = false;
    expect(await read()).toBe(4);
  });

  it('keeps one entry for each media type and year', async () => {
    const fixture = createRtFixture();
    const cacheDir = tempCacheDir();
    const rt = client(fixture.fetch, { cacheDir });
    const start = freezeDate();
    const queries: Query[] = [MOVIE, { ...MOVIE, mediaType: 'tv' }, { ...MOVIE, year: 2020 }];
    for (const query of [...queries, ...queries]) await rt.ratings(query);
    expect(fixture.calls).toHaveLength(3);
    const entries = await cacache.ls(join(cacheDir, 'data'));
    expect(Object.keys(entries).sort()).toEqual(['rt:movie:2019:Movie Name', 'rt:movie:2020:Movie Name', 'rt:tv:2019:Movie Name']);
    for (const entry of Object.values(entries)) expect(entry.metadata).toEqual({ at: start });
  });
});

describe('ratings route', () => {
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  afterEach(() => {
    app?.close();
    app = undefined;
  });

  async function start({ tmdb: withTmdb = true, rottenTomatoes = true } = {}) {
    const tmdb = createTmdbFixture();
    const rt = createRtFixture();
    app = await startTestApp({
      tmdb: withTmdb ? createTmdb({ apiKey: 'k', fetch: tmdb.fetch, baseUrl: 'https://tmdb.test/3', spacingMs: 0, ttlMs: 0, cacheDir: tempCacheDir() }) : undefined,
      rottenTomatoes: rottenTomatoes ? client(rt.fetch) : undefined,
    });
    return { app, tmdb, rt };
  }

  const none = { status: 200, body: { ratings: null } };

  it.each([
    ['movie', MOVIE_ID, MOVIE_RATINGS],
    ['tv', SERIES_ID, SHOW_RATINGS],
  ])('gives the scores of a title of the type %s', async (mediaType, id, ratings) => {
    const { app } = await start();
    expect(await app.get(`/search/${mediaType}/${id}/ratings`)).toEqual({ status: 200, body: { ratings } });
  });

  it('gives null when no title matches', async () => {
    const { app, rt } = await start();
    rt.state.hits = [];
    expect(await app.get(`/search/movie/${MOVIE_ID}/ratings`)).toEqual(none);
    expect(rt.calls).toHaveLength(1);
  });

  it('gives null without a Rotten Tomatoes client', async () => {
    const { app } = await start({ rottenTomatoes: false });
    expect(await app.get(`/search/movie/${MOVIE_ID}/ratings`)).toEqual(none);
  });

  it('gives null when Rotten Tomatoes fails', async () => {
    const { app, rt } = await start();
    rt.state.outage = true;
    expect(await app.get(`/search/movie/${MOVIE_ID}/ratings`)).toEqual(none);
    expect(rt.calls).toHaveLength(1);
  });

  // The cast route and the ratings route give the same error.
  async function expectBoth(target: string, status: number, error: string) {
    for (const route of ['cast', 'ratings']) expect(await app!.get(`/search/${target}/${route}`), route).toEqual({ status, body: { error } });
  }

  it('answers as the cast route without TMDB', async () => {
    await start({ tmdb: false });
    await expectBoth(`movie/${MOVIE_ID}`, 503, 'metadata_unavailable');
  });

  it.each(['book/603', 'movie/0', 'movie/abc'])('answers as the cast route for the target %s', async (target) => {
    await start();
    await expectBoth(target, 404, 'not_found');
  });

  it('answers as the cast route for a title that TMDB does not have', async () => {
    await start();
    await expectBoth('movie/999', 404, 'not_found');
  });

  it('answers as the cast route while TMDB is down', async () => {
    const { tmdb } = await start();
    tmdb.state.outage = true;
    await expectBoth(`movie/${MOVIE_ID}`, 503, 'metadata_unavailable');
  });

  it('requires a session', async () => {
    const { app, rt } = await start();
    expect((await fetch(`${app.base}/search/movie/${MOVIE_ID}/ratings`)).status).toBe(401);
    expect(rt.calls).toEqual([]);
  });
});

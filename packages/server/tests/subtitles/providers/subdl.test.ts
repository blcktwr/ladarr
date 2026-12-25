import { expect, test } from 'vitest';
// The index first: it has QuotaError, and it imports the providers.
import { QuotaError } from '../../../src/subtitles/providers/index.ts';
import { subdl } from '../../../src/subtitles/providers/subdl.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { carries, context, episode, fakeFetch, found, json, kind, load, movedTo, movie, read, subtitle, subtitles, zip, type Call } from './fake.ts';

const KEY = 'fixture-key';
const RESET = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();

const quota = () => json({ status: false, error: 'daily_limit', message: 'Daily limit reached.', resetAt: RESET }, 429);
const archive = () => zip({ 'The.Matrix.1999.srt': read('subdl/subtitle.srt') });

function api({ host, path, url }: Call) {
  if (host === 'dl.subdl.com' && path.startsWith('/subtitle/')) return archive();
  if (host !== 'api.subdl.com' || path !== '/api/v1/subtitles') return;
  const series = url.searchParams.get('type') === 'tv';
  return json(load(series ? 'subdl/episode.json' : 'subdl/movie.json'));
}

async function search(query: SubtitleQuery, settings: Record<string, string | boolean> = {}, route: (call: Call) => Response | undefined = api) {
  const web = fakeFetch(route);
  return { web, results: await subdl.search(query, context(web.fetch, { api_key: KEY, ...settings })) };
}

const searched = (web: ReturnType<typeof fakeFetch>) => web.calls.filter((call) => call.host === 'api.subdl.com').map((call) => call.url.searchParams);
const codes = (value: string | null) => value?.toUpperCase().split(',').sort();

test('declares what it needs', () => {
  expect(kind(subdl)).toEqual({
    id: 'subdl',
    name: 'SubDL',
    media: ['movie', 'tv'],
    interval: 1000,
    fields: ['api_key secret', 'include_ai_translated switch'],
  });
});

test('searches a movie by its IMDb id with the key', async () => {
  const { web, results } = await search(movie({ languages: ['en', 'es'] }));
  const params = searched(web)[0];

  expect(params.get('api_key')).toBe(KEY);
  expect(params.get('imdb_id')).toBe('tt0133093');
  expect(params.get('type')).toBe('movie');
  expect(codes(params.get('languages'))).toEqual(['EN', 'ES']);
  expect(results).toHaveLength(3);
  expect(found(results, 'SPARKS')).toMatchObject({ language: 'en', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'SiNNERS')).toMatchObject({ language: 'en', hearingImpaired: true });
  expect(found(results, 'FLUX').language).toBe('es');
});

test('gives AI translations only when the option is on', async () => {
  const { results } = await search(movie(), { include_ai_translated: true });

  expect(found(results, 'AITEXT').machine).toBe(true);
});

test('searches an episode by its season and its number', async () => {
  const { web, results } = await search(episode());
  const params = searched(web)[0];

  expect(params.get('type')).toBe('tv');
  expect(params.get('season_number')).toBe('1');
  expect(params.get('episode_number')).toBe('1');
  expect(found(results, 'S01E01')).toMatchObject({ language: 'en', season: 1, episode: 1 });
  expect(results.every((result) => !result.release.includes('S01E02') || result.episode === 2)).toBe(true);
});

test('downloads from the download host with the key', async () => {
  const { web, results } = await search(movie());
  const bytes = await found(results, 'SPARKS').download();

  const call = web.calls.at(-1)!;
  expect(call.host).toBe('dl.subdl.com');
  expect(call.path).toBe('/subtitle/100-200.zip');
  expect([call.headers.get('x-api-key'), call.url.searchParams.get('api_key')]).toContain(KEY);
  expect(subtitles(bytes)).toContain(subtitle('subdl/subtitle.srt'));
});

test('reports a quota error from a search', async () => {
  const error = await search(movie(), {}, quota).then(() => null, (reason) => reason);

  expect(error).toBeInstanceOf(QuotaError);
  expect(error.until).toBe(Date.parse(RESET));
});

test('reports a quota error from a download', async () => {
  const { results } = await search(movie(), {}, (call) => (call.host === 'dl.subdl.com' ? quota() : api(call)));
  const error = await results[0].download().then(() => null, (reason) => reason);

  expect(error).toBeInstanceOf(QuotaError);
  expect(error.until).toBe(Date.parse(RESET));
});

// The hosts that each step asks.
const STEPS = [['search', 'api.subdl.com'], ['download', 'dl.subdl.com']];

test.each(STEPS)('sends no key to another origin when a %s is redirected there', async (_step, host) => {
  const web = fakeFetch(movedTo(api, 'https://elsewhere.example', (call) => call.host === host));
  // The provider can follow with no key, or it can fail.
  await subdl.search(movie(), context(web.fetch, { api_key: KEY })).then((results) => results[0]?.download()).catch(() => {});

  expect(web.calls.some((call) => call.host === host)).toBe(true);
  expect(web.calls.filter((call) => call.host === 'elsewhere.example' && carries(call, KEY)).map((call) => call.url.href)).toEqual([]);
});

test.each(STEPS)('keeps the key when a %s is redirected on the same origin', async (_step, host) => {
  const web = fakeFetch(movedTo(api, null, (call) => call.host === host));
  const results = await subdl.search(movie(), context(web.fetch, { api_key: KEY }));
  const bytes = await found(results, 'SPARKS').download();

  const followed = web.calls.filter((call) => call.path.startsWith('/moved/'));
  expect(followed.length).toBeGreaterThan(0);
  for (const call of followed) expect(carries(call, KEY)).toBe(true);
  expect(subtitles(bytes)).toContain(subtitle('subdl/subtitle.srt'));
});

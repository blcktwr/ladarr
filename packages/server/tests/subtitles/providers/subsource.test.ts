import { expect, test } from 'vitest';
// The index first: it has QuotaError, and it imports the providers.
import { QuotaError } from '../../../src/subtitles/providers/index.ts';
import { subsource } from '../../../src/subtitles/providers/subsource.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { carries, context, episode, fakeFetch, found, json, kind, load, movedTo, movie, read, subtitle, subtitles, zip, type Call } from './fake.ts';

const KEY = 'fixture-key';

function api({ host, path, url }: Call) {
  if (host !== 'api.subsource.net') return;
  const params = url.searchParams;
  if (path === '/api/v1/movies/search') {
    const asked = `${params.get('imdb')} ${params.get('q')}`;
    if (/tt0903747|breaking/i.test(asked)) return json(load('subsource/search-series.json'));
    if (/tt0133093|matrix/i.test(asked)) return json(load('subsource/search-movie.json'));
    return json({ success: true, data: [] });
  }
  if (path === '/api/v1/subtitles') {
    const name = { '1200': 'movie.json', '2200': 'episode.json' }[params.get('movieId') ?? ''];
    if (!name) return;
    const answer = load<{ data: { language: string }[] }>(`subsource/${name}`);
    const wanted = params.get('language')?.split(',');
    if (wanted) answer.data = answer.data.filter((item) => wanted.includes(item.language));
    return json(answer);
  }
  if (/^\/api\/v1\/subtitles\/\d+\/download$/.test(path)) return zip({ 'subtitle.srt': read('subsource/subtitle.srt') });
}

async function search(query: SubtitleQuery, route: (call: Call) => Response | undefined = api) {
  const web = fakeFetch(route);
  return { web, results: await subsource.search(query, context(web.fetch, { apikey: KEY })) };
}

test('declares what it needs', () => {
  expect(kind(subsource)).toEqual({ id: 'subsource', name: 'SubSource', media: ['movie', 'tv'], interval: 1000, fields: ['apikey secret'] });
});

test('finds the movie by its IMDb id and lists its subtitles, with the key on every request', async () => {
  const { web, results } = await search(movie({ languages: ['en', 'es'] }));

  expect(web.calls[0].path).toBe('/api/v1/movies/search');
  expect(web.calls[0].url.searchParams.get('imdb')).toBe('tt0133093');
  expect(web.calls.find((call) => call.path === '/api/v1/subtitles')?.url.searchParams.get('movieId')).toBe('1200');
  for (const call of web.calls) expect(call.headers.get('x-api-key')).toBe(KEY);
  // The forced subtitle is not in the list.
  expect(results).toHaveLength(3);
  expect(found(results, 'SPARKS')).toMatchObject({ language: 'en', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'SiNNERS')).toMatchObject({ language: 'en', hearingImpaired: true });
  expect(found(results, 'FLUX').language).toBe('es');
});

test('gives only the wanted languages', async () => {
  const { results } = await search(movie({ languages: ['es'] }));

  expect(results.map((result) => result.language)).toEqual(['es']);
});

test('lists the subtitles of the season of an episode', async () => {
  const { web, results } = await search(episode());

  expect(web.calls[0].url.searchParams.get('imdb')).toBe('tt0903747');
  expect(web.calls[0].url.searchParams.get('season')).toBe('1');
  expect(web.calls.find((call) => call.path === '/api/v1/subtitles')?.url.searchParams.get('movieId')).toBe('2200');
  expect(found(results, 'S01E01').episode ?? 1).toBe(1);
  expect(found(results, 'ROVERS').season ?? 1).toBe(1);
  expect(results.every((result) => !result.release.includes('S01E02') || (result.episode ?? 2) === 2)).toBe(true);
});

test('downloads the archive of the subtitle with the key', async () => {
  const { web, results } = await search(movie());
  const bytes = await found(results, 'SPARKS').download();

  const call = web.calls.at(-1)!;
  expect(call.path).toBe('/api/v1/subtitles/501/download');
  expect(call.headers.get('x-api-key')).toBe(KEY);
  expect(subtitles(bytes)).toContain(subtitle('subsource/subtitle.srt'));
});

test('reports a quota error until the limit resets', async () => {
  const reset = Date.now() + 60 * 60 * 1000;
  const limited = () =>
    json({ success: false, error: 'Rate limit exceeded', retryAfter: 3600 }, 429, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': new Date(reset).toISOString(),
    });
  const error = await search(movie(), limited).then(() => null, (reason) => reason);

  expect(error).toBeInstanceOf(QuotaError);
  expect(Math.abs(error.until - reset)).toBeLessThan(5000);
});

// The requests of each step.
const STEPS: [string, (call: Call) => boolean][] = [
  ['search', (call) => !call.path.endsWith('/download')],
  ['download', (call) => call.path.endsWith('/download')],
];

test.each(STEPS)('sends no key to another origin when a %s is redirected there', async (_step, asked) => {
  const web = fakeFetch(movedTo(api, 'https://elsewhere.example', asked));
  // The provider can follow with no key, or it can fail.
  await subsource.search(movie(), context(web.fetch, { apikey: KEY })).then((results) => results[0]?.download()).catch(() => {});

  expect(web.calls.some(asked)).toBe(true);
  expect(web.calls.filter((call) => call.host === 'elsewhere.example' && carries(call, KEY)).map((call) => call.url.href)).toEqual([]);
});

test.each(STEPS)('keeps the key when a %s is redirected on the same origin', async (_step, asked) => {
  const web = fakeFetch(movedTo(api, null, asked));
  const results = await subsource.search(movie(), context(web.fetch, { apikey: KEY }));
  const bytes = await found(results, 'SPARKS').download();

  const followed = web.calls.filter((call) => call.path.startsWith('/moved/'));
  expect(followed.length).toBeGreaterThan(0);
  for (const call of followed) expect(carries(call, KEY)).toBe(true);
  expect(subtitles(bytes)).toContain(subtitle('subsource/subtitle.srt'));
});

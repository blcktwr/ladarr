import { expect, test } from 'vitest';
// The index first: it has QuotaError, and it imports the providers.
import { QuotaError } from '../../../src/subtitles/providers/index.ts';
import { subx } from '../../../src/subtitles/providers/subx.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, found, json, kind, load, movie, read, subtitle, subtitles, zip, type Call } from './fake.ts';

const KEY = 'fixture-key';

function api({ host, path, url, headers }: Call) {
  if (host !== 'subx-api.duckdns.org') return;
  if (headers.get('authorization') !== `Bearer ${KEY}`) return json({ detail: 'Missing bearer token' }, 401);
  if (path === '/api/subtitles/search') {
    const params = url.searchParams;
    const series = params.get('video_type') === 'episode';
    // As the service: the season and the episode are only for an episode search.
    if (!series && (params.has('season') || params.has('episode'))) return json({ detail: 'Invalid parameters' }, 422);
    const answer = load<{ items: { season: number | null; episode: number | null }[]; total: number }>(series ? 'subx/episode.json' : 'subx/movie.json');
    for (const key of ['season', 'episode'] as const) {
      if (params.has(key)) answer.items = answer.items.filter((item) => item[key] === Number(params.get(key)));
    }
    return json({ ...answer, total: answer.items.length });
  }
  if (/^\/api\/subtitles\/[0-9a-f-]{36}\/download$/.test(path)) return zip({ 'subtitle.srt': read('subx/subtitle.srt') });
}

async function search(query: SubtitleQuery, route: (call: Call) => Response | undefined = api) {
  const web = fakeFetch(route);
  return { web, results: await subx.search(query, context(web.fetch, { api_key: KEY })) };
}

const spanish = () => movie({ languages: ['es'] });

test('declares what it needs', () => {
  expect(kind(subx)).toEqual({ id: 'subx', name: 'SubX', media: ['movie', 'tv'], interval: 1000, fields: ['api_key secret'] });
});

test('searches a movie with the key', async () => {
  const { web, results } = await search(spanish());
  const call = web.calls[0];

  expect(call.path).toBe('/api/subtitles/search');
  expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  expect(call.url.searchParams.get('video_type')).toBe('movie');
  expect(call.url.searchParams.get('imdb_id') ?? call.url.searchParams.get('title')).toMatch(/tt0133093|The Matrix/);
  expect(results).toHaveLength(2);
  for (const result of results) expect(result).toMatchObject({ language: 'es', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'SPARKS').release).toContain('1080p');
  expect(found(results, 'SiNNERS').release).toContain('720p');
});

test('gives Spanish only', async () => {
  const { results } = await search(movie({ languages: ['en'] }));

  expect(results).toEqual([]);
});

test('searches an episode by its season and its number', async () => {
  const { web, results } = await search(episode({ languages: ['es'] }));
  const params = web.calls[0].url.searchParams;

  expect(params.get('video_type')).toBe('episode');
  expect(params.get('season')).toBe('1');
  expect(params.get('episode')).toBe('1');
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'es', release: expect.stringContaining('S01E01'), season: 1, episode: 1 });
});

test('downloads the file of the subtitle with the key', async () => {
  const { web, results } = await search(spanish());
  const bytes = await found(results, 'SPARKS').download();

  const call = web.calls.at(-1)!;
  expect(call.path).toBe('/api/subtitles/550e8400-e29b-41d4-a716-446655440001/download');
  expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  expect(subtitles(bytes)).toContain(subtitle('subx/subtitle.srt'));
});

test('reports a quota error until the limit resets', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const limited = () =>
    json({ detail: 'Too many requests' }, 429, { 'retry-after': '3600', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) });
  const error = await search(spanish(), limited).then(() => null, (reason) => reason);

  expect(error).toBeInstanceOf(QuotaError);
  expect(Math.abs(error.until - reset * 1000)).toBeLessThan(5000);
});

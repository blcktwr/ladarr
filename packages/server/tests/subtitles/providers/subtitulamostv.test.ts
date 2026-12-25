import { expect, test } from 'vitest';
import { subtitulamostv } from '../../../src/subtitles/providers/subtitulamostv.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, file, found, json, kind, load, page, read, redirect, subtitle, subtitles, type Call } from './fake.ts';

function site({ host, path, url }: Call) {
  if (host !== 'subtitulamos.tv') return;
  if (path === '/search/query') return json(url.searchParams.get('q')?.includes('Thrones') ? load('subtitulamostv/query.json') : []);
  if (path === '/shows/7') return redirect('/episodes/4810');
  if (path.startsWith('/episodes/4810')) return page('subtitulamostv/episodes-4810.html');
  if (path.startsWith('/episodes/4524')) return page('subtitulamostv/episodes-4524.html');
  // The service says UTF-8 and sends Latin-1.
  if (/^\/subtitles\/\d+\/download$/.test(path)) return file(read('subtitulamostv/subtitle.srt'), 'text/srt;charset=UTF-8');
}

async function search(over: Partial<SubtitleQuery> = {}) {
  const web = fakeFetch(site);
  const query = episode({
    title: 'Game of Thrones',
    year: 2011,
    imdbId: 'tt0944947',
    tmdbId: 1399,
    season: 8,
    episode: 1,
    languages: ['es'],
    fileName: 'Game.of.Thrones.S08E01.1080p.WEB.H264-MEMENTO',
    ...over,
  });
  return { web, results: await subtitulamostv.search(query, context(web.fetch)) };
}

// One subtitle can have some releases, so this counts the files and not the results.
async function files(web: ReturnType<typeof fakeFetch>, results: { download: () => Promise<Uint8Array> }[]) {
  for (const result of results) await result.download();
  return [...new Set(web.calls.filter((call) => call.path.endsWith('/download')).map((call) => call.path.split('/')[2]))].sort();
}

test('declares what it needs', () => {
  expect(kind(subtitulamostv)).toEqual({ id: 'subtitulamostv', name: 'Subtitulamos', media: ['tv'], interval: 1000, fields: [] });
});

test('searches the show by name and reads the page of the episode', async () => {
  const { web, results } = await search();

  expect(web.calls.find((call) => call.path === '/search/query')?.url.searchParams.get('q')).toContain('Game of Thrones');
  expect(web.calls.map((call) => call.path)).toContain('/shows/7');
  for (const result of results) expect(result).toMatchObject({ language: 'es', season: 8, episode: 1, hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'ION10').language).toBe('es');
  expect(found(results, 'MEMENTO').language).toBe('es');
  expect(await files(web, results)).toEqual(['11323', '11324', '11326']);
});

test('gives only the wanted languages', async () => {
  const { web, results } = await search({ languages: ['en'] });

  expect(results[0]).toMatchObject({ language: 'en', release: expect.stringContaining('MEMENTO') });
  expect(await files(web, results)).toEqual(['11322']);
});

test('downloads the bytes as the service sends them', async () => {
  const { web, results } = await search();
  const bytes = await found(results, 'ION10').download();

  expect(web.calls.at(-1)?.path).toBe('/subtitles/11324/download');
  expect(subtitles(bytes)).toContain(subtitle('subtitulamostv/subtitle.srt'));
});

test('gives nothing for a show that the site does not have', async () => {
  const { results } = await search({ title: 'Better Call Saul' });

  expect(results).toEqual([]);
});

test('gives nothing for a season that the site does not have', async () => {
  const { results } = await search({ season: 1 });

  expect(results).toEqual([]);
});

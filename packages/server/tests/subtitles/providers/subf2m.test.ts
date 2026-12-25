import { expect, test } from 'vitest';
import { subf2m } from '../../../src/subtitles/providers/subf2m.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, found, html, kind, movie, page, read, redirect, subtitle, subtitles, zip, type Call } from './fake.ts';

const AGENT = 'Mozilla/5.0 (X11; Linux x86_64) Test/1.0';

function site({ host, path, url }: Call) {
  if (host === 'isubcdn.com') {
    if (path === '/matrix.zip') return zip({ 'The.Matrix.1999.WEBRip.iTunes.srt': read('subf2m/subtitle.srt') });
    return zip({
      'Breaking_Bad_s01e06_720p.BRrip.Sujaidr.srt': read('subf2m/pack-e06.srt'),
      'Breaking_Bad_s01e01_720p.BRrip.Sujaidr.srt': read('subf2m/pack-e01.srt'),
    });
  }
  if (host !== 'subf2m.co') return;
  if (path === '/subtitles/searchbytitle') {
    const term = url.searchParams.get('query')?.toLowerCase() ?? '';
    if (term.includes('matrix')) return page('subf2m/search-movie.html');
    if (term.includes('breaking')) return page('subf2m/search-series.html');
    return html('<div class="search-result"></div>');
  }
  if (path === '/subtitles/the-matrix/spanish') return page('subf2m/matrix-spanish.html');
  if (path === '/subtitles/the-matrix-1999/spanish') return page('subf2m/matrix-1999-spanish.html');
  if (path === '/subtitles/breaking-bad-first-season/spanish') return page('subf2m/breaking-bad-spanish.html');
  if (path === '/subtitles/the-matrix/spanish/351151') return page('subf2m/subtitle-351151.html');
  if (path === '/subtitles/breaking-bad-first-season/spanish/920495') return page('subf2m/subtitle-920495.html');
  if (path === '/subtitles/the-matrix/spanish/351151/download') return redirect('https://isubcdn.com/matrix.zip');
  if (path === '/subtitles/breaking-bad-first-season/spanish/920495/download') return redirect('https://isubcdn.com/pack.zip');
}

async function search(query: SubtitleQuery, settings: Record<string, string | boolean> = { user_agent: AGENT }) {
  const web = fakeFetch(site);
  return { web, results: await subf2m.search(query, context(web.fetch, settings)) };
}

test('declares what it needs', () => {
  expect(kind(subf2m)).toEqual({ id: 'subf2m', name: 'Subf2m', media: ['movie', 'tv'], interval: 1000, fields: ['user_agent', 'verify_ssl switch on'] });
});

test('searches a movie by its title and reads the page of the language', async () => {
  const { web, results } = await search(movie({ languages: ['es'] }));

  expect(web.calls[0].path).toBe('/subtitles/searchbytitle');
  expect(web.calls[0].url.searchParams.get('query')?.toLowerCase()).toContain('the matrix');
  expect(web.calls.map((call) => call.path)).toContain('/subtitles/the-matrix/spanish');
  // Another movie of the search is not read.
  expect(web.calls.some((call) => call.path.startsWith('/subtitles/the-matrix-revolutions'))).toBe(false);
  for (const result of results) expect(result).toMatchObject({ language: 'es', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'The.Matrix.1999.WEBRip.iTunes').language).toBe('es');
  expect(found(results, 'SecretMyth').language).toBe('es');
});

test('reads the page of the season of an episode', async () => {
  const { web, results } = await search(episode({ languages: ['es'] }));

  expect(web.calls.map((call) => call.path)).toContain('/subtitles/breaking-bad-first-season/spanish');
  expect(found(results, 'Sujaidr').language).toBe('es');
  for (const result of results) {
    expect(result.season ?? 1).toBe(1);
    expect(result.episode ?? 1).toBe(1);
  }
});

test('sends the User-Agent of the settings with every request', async () => {
  const { web, results } = await search(movie({ languages: ['es'] }));
  await found(results, 'SecretMyth').download();

  expect(web.calls.filter((call) => call.host === 'subf2m.co').map((call) => call.headers.get('user-agent'))).toEqual(
    web.calls.filter((call) => call.host === 'subf2m.co').map(() => AGENT),
  );
});

test('downloads the archive behind the download button', async () => {
  const { web, results } = await search(movie({ languages: ['es'] }));
  const bytes = await found(results, 'SecretMyth').download();

  expect(web.calls.map((call) => call.path)).toContain('/subtitles/the-matrix/spanish/351151/download');
  expect(subtitles(bytes)).toContain(subtitle('subf2m/subtitle.srt'));
});

test('gives the file of the episode from a season pack', async () => {
  const { results } = await search(episode({ languages: ['es'] }));
  const bytes = await found(results, 'Sujaidr').download();

  expect(subtitles(bytes)).toContain(subtitle('subf2m/pack-e01.srt'));
});

test('gives nothing for a title that the site does not have', async () => {
  const { results } = await search(movie({ title: 'Unknown Film', year: 2000, imdbId: 'tt0000001', languages: ['es'] }));

  expect(results).toEqual([]);
});

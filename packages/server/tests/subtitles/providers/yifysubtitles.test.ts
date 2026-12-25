import { expect, test } from 'vitest';
import { yifysubtitles } from '../../../src/subtitles/providers/yifysubtitles.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, fakeFetch, found, kind, movie, page, read, subtitle, subtitles, zip, type Call } from './fake.ts';

function site({ host, path }: Call) {
  if (host !== 'yifysubtitles.ch') return;
  if (path === '/movie-imdb/tt0133093') return page('yifysubtitles/movie-tt0133093.html');
  if (path === '/subtitles/the-matrix-1999-spanish-yify-246558') return page('yifysubtitles/subtitle-246558.html');
  if (path === '/subtitle/the-matrix-1999-spanish-yify-246558.zip') {
    return zip({ 'The.Matrix.1999.1080p.720p.BluRay.x264. YTS.MX-Spanish.srt': read('yifysubtitles/subtitle.srt') });
  }
}

async function search(over: Partial<SubtitleQuery> = {}) {
  const web = fakeFetch(site);
  return { web, results: await yifysubtitles.search(movie(over), context(web.fetch)) };
}

test('declares what it needs', () => {
  expect(kind(yifysubtitles)).toEqual({ id: 'yifysubtitles', name: 'YIFY', media: ['movie'], interval: 1000, fields: [] });
});

test('reads the page of the movie by its IMDb id', async () => {
  const { web, results } = await search({ languages: ['es'] });

  expect(web.calls[0].path).toBe('/movie-imdb/tt0133093');
  expect(results).toHaveLength(2);
  for (const result of results) expect(result).toMatchObject({ language: 'es', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'YTS.AG').release).toContain('The.Matrix.1999.1080p.720p.BluRay.x264');
  expect(found(results, 'SecretMyth').release).toContain('BDRip');
});

test('gives only the wanted languages', async () => {
  const { results } = await search({ languages: ['en'] });

  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'en', release: expect.stringContaining('REMASTERED.720p.BluRay.X264-AMIABLE') });
});

test('marks a subtitle for the hearing impaired', async () => {
  const { results } = await search({ languages: ['ar'] });

  expect(results).toHaveLength(2);
  expect(found(results, 'NeZu').hearingImpaired).toBe(true);
  expect(results.filter((result) => result.hearingImpaired)).toHaveLength(1);
});

test('gives Brazilian Portuguese as Portuguese', async () => {
  const { results } = await search({ languages: ['pt'] });

  expect(results).toHaveLength(1);
  expect(results[0].language).toBe('pt');
});

test('downloads the archive of the subtitle', async () => {
  const { web, results } = await search({ languages: ['es'] });
  const bytes = await found(results, 'YTS.AG').download();

  expect(web.calls.at(-1)?.path).toBe('/subtitle/the-matrix-1999-spanish-yify-246558.zip');
  expect(subtitles(bytes)).toContain(subtitle('yifysubtitles/subtitle.srt'));
});

test('gives nothing for a movie that the site does not have', async () => {
  const { results } = await search({ imdbId: 'tt0000001' });

  expect(results).toEqual([]);
});

test('gives nothing for a movie with no IMDb id', async () => {
  const { results } = await search({ imdbId: null });

  expect(results).toEqual([]);
});

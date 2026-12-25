import { expect, test } from 'vitest';
import { tvsubtitles } from '../../../src/subtitles/providers/tvsubtitles.ts';
import { context, episode, fakeFetch, found, kind, page, read, subtitle, subtitles, zip, type Call } from './fake.ts';

function site({ host, path }: Call) {
  if (host !== 'tvsubtitles.net') return;
  if (path === '/tvshows.html') return page('tvsubtitles/tvshows.html');
  if (path === '/tvshow-133-1.html') return page('tvsubtitles/tvshow-133-1.html');
  if (path === '/episode-8080.html') return page('tvsubtitles/episode-8080.html');
  if (path === '/download-72819.html') return page('tvsubtitles/download-72819.html');
  if (path === '/files/Breaking Bad_1x01_es.zip') return zip({ 'Breaking Bad - 1x01 - Pilot.es.srt': read('tvsubtitles/subtitle.srt') });
}

async function search(languages: string[], title?: string) {
  const web = fakeFetch(site);
  const results = await tvsubtitles.search(episode({ languages, ...(title && { title }) }), context(web.fetch));
  return { web, results };
}

test('declares what it needs', () => {
  expect(kind(tvsubtitles)).toEqual({ id: 'tvsubtitles', name: 'TVSubtitles', media: ['tv'], interval: 1000, fields: [] });
});

test('reads the show list, the season, and the episode', async () => {
  const { web, results } = await search(['es']);

  expect(web.calls.map((call) => call.path)).toEqual(expect.arrayContaining(['/tvshows.html', '/tvshow-133-1.html', '/episode-8080.html']));
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'es', season: 1, episode: 1, hashMatch: false, hearingImpaired: false, machine: false });
});

test('gives only the wanted languages, with the rip and the release of each subtitle', async () => {
  const { results } = await search(['en']);

  expect(results.map((result) => result.language)).toEqual(['en', 'en']);
  expect(found(results, 'ORPHEUS').release).toContain('DVDRip');
  expect(found(results, '0TV').release).toContain('DSR');
});

test('gives ISO 639-1 codes for the codes of the site', async () => {
  const { results } = await search(['el', 'pt']);

  expect(results.map((result) => result.language).sort()).toEqual(['el', 'pt']);
});

test('downloads through the download page', async () => {
  const { web, results } = await search(['es']);
  const bytes = await results[0].download();

  expect(web.calls.map((call) => call.path)).toEqual(expect.arrayContaining(['/download-72819.html', '/files/Breaking Bad_1x01_es.zip']));
  expect(subtitles(bytes)).toContain(subtitle('tvsubtitles/subtitle.srt'));
});

test('gives nothing for a series that the site does not have', async () => {
  const { results } = await search(['en'], 'Better Call Saul');

  expect(results).toEqual([]);
});

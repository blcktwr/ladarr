import { expect, test } from 'vitest';
import { subtitlecat } from '../../../src/subtitles/providers/subtitlecat.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, file, found, html, kind, movie, page, read, subtitle, subtitles, type Call } from './fake.ts';

const MACHINE = { include_machine_translated: true };

function site({ host, path, url }: Call) {
  if (host !== 'subtitlecat.com') return;
  if (path.endsWith('.srt')) return file(read('subtitlecat/subtitle.srt'));
  if (path === '/index.php') {
    const term = url.searchParams.get('search')?.toLowerCase() ?? '';
    if (term.includes('matrix')) return page('subtitlecat/search-movie.html');
    if (term.includes('breaking')) return page('subtitlecat/search-episode.html');
    return html('<table class="table sub-table"><tbody></tbody></table>');
  }
  if (path.startsWith('/subs/1687/')) return page('subtitlecat/subs-1687.html');
  if (path.startsWith('/subs/950/')) return page('subtitlecat/subs-950.html');
  // 753 is a different show that the search also answers.
  if (path.startsWith('/subs/1027/') || path.startsWith('/subs/753/')) return page('subtitlecat/subs-1027.html');
  if (path.startsWith('/subs/13/')) return page('subtitlecat/subs-13.html');
}

async function search(query: SubtitleQuery, settings: Record<string, boolean> = {}) {
  const web = fakeFetch(site);
  return { web, results: await subtitlecat.search(query, context(web.fetch, settings)) };
}

const terms = (web: ReturnType<typeof fakeFetch>) => web.calls.filter((call) => call.path === '/index.php').map((call) => call.url.searchParams.get('search'));

test('declares what it needs', () => {
  expect(kind(subtitlecat)).toEqual({
    id: 'subtitlecat',
    name: 'Subtitlecat',
    media: ['movie', 'tv'],
    interval: 1000,
    fields: ['include_machine_translated switch'],
  });
});

test('gives the subtitle that was uploaded in the wanted language', async () => {
  const { web, results } = await search(movie());

  expect(terms(web)[0]).toContain('The Matrix');
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    language: 'en',
    release: expect.stringContaining('The.Matrix.1999.1080p.BluRay.DDP5.1.x265.10bit-GalaxyRG265'),
    hashMatch: false,
    hearingImpaired: false,
    machine: false,
  });
});

test('gives no machine translation when the option is off', async () => {
  const { results } = await search(movie({ languages: ['es'] }));

  expect(results).toEqual([]);
});

test('marks a machine translation when the option is on', async () => {
  const spanish = await search(movie({ languages: ['es'] }), MACHINE);
  expect(spanish.results).toEqual([expect.objectContaining({ language: 'es', machine: true })]);

  const english = await search(movie(), MACHINE);
  expect(english.results).toHaveLength(2);
  expect(found(english.results, 'GalaxyRG265').machine).toBe(false);
  expect(found(english.results, 'Tigole').machine).toBe(true);
});

test('searches an episode by its number and gives only that show', async () => {
  const { web, results } = await search(episode());

  expect(terms(web)[0]).toContain('Breaking Bad S01E01');
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'en', release: expect.stringContaining('Breaking.Bad.S01E01.1080p.BluRay.x265-RARBG'), machine: false });
  expect(results[0].season ?? 1).toBe(1);
  expect(results[0].episode ?? 1).toBe(1);
});

test('knows the language of the upload from the search page', async () => {
  const { results } = await search(episode({ languages: ['tr'] }));

  expect(found(results, 'Sujaidr')).toMatchObject({ language: 'tr', machine: false });
});

test('downloads the file of the language', async () => {
  const { web, results } = await search(movie());
  const bytes = await results[0].download();

  expect(web.calls.at(-1)?.path).toBe('/subs/1699/The.Matrix.1999.1080p.BluRay.DDP5.1.x265.10bit-GalaxyRG265-en.srt');
  expect(subtitles(bytes)).toContain(subtitle('subtitlecat/subtitle.srt'));
});

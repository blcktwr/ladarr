import { expect, test } from 'vitest';
import { supersubtitles } from '../../../src/subtitles/providers/supersubtitles.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, file, found, html, json, kind, load, movie, page, read, redirect, subtitle, subtitles, text, zip, type Call } from './fake.ts';

// The IMDb id on the information page of each subtitle.
const TITLES: Record<string, string> = {
  '1742252962': 'tt0242653',
  '1540662241': 'tt0242653',
  '1645530425': 'tt10838180',
  '1713255119': 'tt0133093',
  '1713255108': 'tt0133093',
  '1589391236': 'tt0133093',
  '1589391221': 'tt0133093',
  '1241678001': 'tt0903747',
  '1241678002': 'tt0903747',
  '1241678130': 'tt0903747',
  '1571491608': 'tt0903747',
};
const PACKS = ['1241678130', '1571491608'];

function site({ url, host, path }: Call) {
  if (host !== 'feliratok.eu') return;
  // The service answers on the address without www.
  if (url.hostname.startsWith('www.')) return redirect(`https://feliratok.eu${url.pathname}${url.search}`, 301);
  if (path !== '/index.php' && path !== '/') return;
  const params = url.searchParams;
  const action = params.get('action');
  const id = params.get('felirat') ?? '';
  if (action === 'autoname') return json(params.get('term')?.toLowerCase().includes('breaking') ? load('supersubtitles/autoname.json') : []);
  if (action === 'xbmc') {
    if (params.get('sid') !== '252' || params.get('ev') !== '1') return json([]);
    const number = params.get('rtol');
    if (!number) return json(load('supersubtitles/series-season.json'));
    return json(number === '1' ? load('supersubtitles/series-episode.json') : []);
  }
  if (action === 'letolt') {
    if (PACKS.includes(id)) {
      return zip({
        'Breaking.Bad.S01E01.srt': read('supersubtitles/pack-e01.srt'),
        'Breaking.Bad.S01E02.srt': read('supersubtitles/pack-e02.srt'),
      });
    }
    return file(read('supersubtitles/subtitle.srt'), 'application/text');
  }
  if (params.get('tipus') === 'adatlap') {
    const imdbId = TITLES[params.get('azon')?.replace('a_', '') ?? ''];
    return html(text('supersubtitles/adatlap.html').replaceAll('tt0133093', imdbId ?? 'tt0000000'));
  }
  if (params.has('search')) return page('supersubtitles/search-movie.html');
}

async function search(query: SubtitleQuery) {
  const web = fakeFetch(site);
  return { web, results: await supersubtitles.search(query, context(web.fetch)) };
}

const asked = (web: ReturnType<typeof fakeFetch>, action: string) =>
  web.calls.filter((call) => call.url.searchParams.get('action') === action).map((call) => Object.fromEntries(call.url.searchParams));

// One subtitle can have some releases, so this counts the files and not the results.
async function files(web: ReturnType<typeof fakeFetch>, results: { download: () => Promise<Uint8Array> }[]) {
  for (const result of results) await result.download();
  return [...new Set(asked(web, 'letolt').map((params) => params.felirat))].sort();
}

test('declares what it needs', () => {
  expect(kind(supersubtitles)).toEqual({ id: 'supersubtitles', name: 'SuperSubtitles', media: ['movie', 'tv'], interval: 1000, fields: [] });
});

test('gives the subtitles of the movie, and not of another movie with a similar name', async () => {
  const { web, results } = await search(movie());

  expect(web.calls.some((call) => call.url.searchParams.get('search')?.includes('The Matrix'))).toBe(true);
  for (const result of results) expect(result).toMatchObject({ language: 'en', hashMatch: false, hearingImpaired: false, machine: false });
  expect(found(results, 'NF').release).toContain('WEB');
  expect(results.some((result) => result.release.includes('1080p') && result.release.includes('REMASTERED'))).toBe(true);
  expect(await files(web, results)).toEqual(['1589391221', '1713255108']);
});

test('gives Hungarian and English, and no other language', async () => {
  const hungarian = await search(movie({ languages: ['hu'] }));
  for (const result of hungarian.results) expect(result.language).toBe('hu');
  expect(await files(hungarian.web, hungarian.results)).toEqual(['1589391236', '1713255119']);

  const spanish = await search(movie({ languages: ['es'] }));
  expect(spanish.results).toEqual([]);
});

test('downloads the file of a movie subtitle', async () => {
  const { web, results } = await search(movie());
  const bytes = await found(results, 'NF').download();

  expect(asked(web, 'letolt').at(-1)?.felirat).toBe('1713255108');
  expect(subtitles(bytes)).toContain(subtitle('supersubtitles/subtitle.srt'));
});

test('asks for the episode of a series by the id of the show', async () => {
  const { web, results } = await search(episode());

  expect(asked(web, 'autoname')[0].term).toContain('Breaking Bad');
  expect(asked(web, 'xbmc')).toContainEqual(expect.objectContaining({ sid: '252', ev: '1', rtol: '1' }));
  expect(found(results, '0TV')).toMatchObject({ language: 'en', season: 1, episode: 1, hashMatch: false, hearingImpaired: false, machine: false });
  for (const result of results) expect(result.language).toBe('en');
});

test('gives a season pack when the episode has no subtitle of its own', async () => {
  const { web, results } = await search(episode({ episode: 2 }));
  const pack = found(results, 'ORPHEUS');

  expect(pack.season ?? 1).toBe(1);
  expect(pack.episode ?? 2).toBe(2);
  // No result of another episode can be chosen.
  expect(results.every((result) => !result.release.includes('0TV') || result.episode === 1)).toBe(true);

  const bytes = await pack.download();
  expect(asked(web, 'letolt').at(-1)?.felirat).toBe('1241678130');
  expect(subtitles(bytes)).toContain(subtitle('supersubtitles/pack-e02.srt'));
});

test('gives nothing for a series that the service does not have', async () => {
  const { results } = await search(episode({ title: 'Better Call Saul', imdbId: 'tt3032476' }));

  expect(results).toEqual([]);
});

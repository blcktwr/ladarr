import { afterEach, expect, test, vi } from 'vitest';
// The index first: it has QuotaError, and it imports the providers.
import { QuotaError } from '../../../src/subtitles/providers/index.ts';
import { addic7ed } from '../../../src/subtitles/providers/addic7ed.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, episode, fakeFetch, file, found, html, kind, movie, page, read, redirect, subtitle, subtitles, text, type Call } from './fake.ts';

const SESSION = 'PHPSESSID=fixture';
const COOKIES = { cookies: `${SESSION}; wikisubtitlesuser=1` };
const INTERSTELLAR = { title: 'Interstellar', year: 2014, imdbId: 'tt0816692', tmdbId: 157336, fileName: 'Interstellar.2014.1080p.BluRay.x264-GROUP' };
const DAY_MS = 24 * 60 * 60 * 1000;

const srt = () => file(read('addic7ed/subtitle.srt'), 'text/srt; charset=');

function site({ host, path, url, method, headers }: Call, download = srt) {
  if (host !== 'addic7ed.com') return;
  const signedIn = headers.get('cookie')?.includes(SESSION);
  if (path === '/panel.php') return signedIn ? html('<html></html>') : redirect('/login.php');
  if (path === '/shows.php') return signedIn ? page('addic7ed/shows.html') : redirect('/login.php');
  if (path === '/login.php') return page('addic7ed/login.html');
  if (path === '/dologin.php' && method === 'POST') {
    return new Response(null, { status: 302, headers: { location: '/index.php', 'set-cookie': `${SESSION}; path=/` } });
  }
  if (path === '/index.php') return html('<html></html>');
  if (path === '/ajax_loadShow.php') {
    const asked = url.searchParams.get('show') === '240' && url.searchParams.get('season') === '1';
    return asked ? page('addic7ed/season-240-1.html') : html('<div id="season"></div>');
  }
  if (path === '/search.php' || path === '/srch.php') {
    return url.searchParams.get('search')?.includes('Interstellar') ? page('addic7ed/search-interstellar.html') : html('<b>Sorry, your search returned no results</b>');
  }
  if (path === '/movie/94292') return page('addic7ed/movie-94292.html');
  if (path.startsWith('/updated/') || path.startsWith('/original/')) return download();
}

async function search(query: SubtitleQuery, settings: Record<string, string | boolean> = COOKIES, download = srt) {
  const web = fakeFetch((call) => site(call, download));
  return { web, results: await addic7ed.search(query, context(web.fetch, settings)) };
}

const spanish = () => episode({ languages: ['es'] });

afterEach(() => void vi.useRealTimers());

test('declares what it needs', () => {
  expect(kind(addic7ed)).toEqual({
    id: 'addic7ed',
    name: 'Addic7ed',
    media: ['movie', 'tv'],
    interval: 1000,
    fields: ['cookies secret', 'password secret', 'user_agent', 'username', 'vip switch'],
  });
});

test('gives the subtitles of the episode in the wanted language', async () => {
  const { web, results } = await search(spanish());

  const season = web.calls.find((call) => call.path === '/ajax_loadShow.php');
  expect(season?.url.searchParams.get('show')).toBe('240');
  expect(season?.url.searchParams.get('season')).toBe('1');
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    language: 'es',
    release: expect.stringContaining('ORPHEUS'),
    season: 1,
    episode: 1,
    hashMatch: false,
    hearingImpaired: false,
    machine: false,
  });
});

test('gives only the rows of the episode', async () => {
  const { results } = await search(episode());

  expect(results).toHaveLength(2);
  expect(found(results, '0tv')).toMatchObject({ language: 'en', episode: 1 });
  expect(found(results, 'ORPHEUS')).toMatchObject({ language: 'en', episode: 1 });
});

test('gives the subtitles of a movie, with the hearing impaired mark', async () => {
  const { web, results } = await search(movie(INTERSTELLAR));

  expect(web.calls.map((call) => call.path)).toContain('/movie/94292');
  expect(results).toHaveLength(2);
  expect(found(results, 'BRRip_BDRip_BluRay')).toMatchObject({ language: 'en', hearingImpaired: false, hashMatch: false, machine: false });
  expect(results.filter((result) => result.hearingImpaired)).toEqual([expect.objectContaining({ release: expect.stringContaining('Bluray') })]);
  for (const result of results) expect(result.episode ?? null).toBeNull();

  const dutch = await search(movie({ ...INTERSTELLAR, languages: ['nl'] }));
  expect(dutch.results).toEqual([expect.objectContaining({ language: 'nl', release: expect.stringContaining('BRRip.XviD.AC3-RARBG') })]);
});

test('uses the cookies and the User-Agent of the browser, with no login', async () => {
  const agent = 'Mozilla/5.0 (X11; Linux x86_64) Test/1.0';
  const { web, results } = await search(spanish(), { ...COOKIES, user_agent: agent });
  await results[0].download();

  for (const call of web.calls) {
    expect(call.headers.get('cookie')).toContain(SESSION);
    expect(call.headers.get('cookie')).toContain('wikisubtitlesuser=1');
    expect(call.headers.get('user-agent')).toBe(agent);
  }
  expect(web.calls.map((call) => call.path)).not.toContain('/dologin.php');
});

test('logs in with the username and the password when it has no cookies', async () => {
  const { web, results } = await search(spanish(), { username: 'someone', password: 'secret' });

  const login = web.calls.find((call) => call.path === '/dologin.php')!;
  expect(login.method).toBe('POST');
  expect(Object.fromEntries(new URLSearchParams(login.body))).toMatchObject({ username: 'someone', password: 'secret', Submit: 'Log in' });
  expect(web.calls.find((call) => call.path === '/shows.php')?.headers.get('cookie')).toContain(SESSION);
  expect(results).toHaveLength(1);
});

test('downloads the file of the row, with a referer', async () => {
  const { web, results } = await search(spanish());
  const bytes = await results[0].download();

  const call = web.calls.at(-1)!;
  expect(call.path).toBe('/updated/5/6159/8');
  expect(call.headers.get('referer')).toContain('addic7ed.com');
  expect(subtitles(bytes)).toContain(subtitle('addic7ed/subtitle.srt'));
});

// The tests of the limit change the date. Keep them at the end of the file.
async function limit(date: string, settings: Record<string, string | boolean>, allowed: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(date) });
  const { results } = await search(spanish(), settings);
  for (let number = 0; number < allowed; number++) await results[0].download();

  const error = await results[0].download().then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(QuotaError);
  expect(error.until).toBeGreaterThan(Date.now());
  expect(error.until).toBeLessThanOrEqual(Date.now() + DAY_MS);
}

test('stops after 40 downloads in one day', async () => {
  await limit('2030-01-01T10:00:00Z', COOKIES, 40);
});

test('stops after 80 downloads in one day for a VIP account', async () => {
  await limit('2030-02-01T10:00:00Z', { ...COOKIES, vip: true }, 80);
});

test('reports a quota error when the service answers a page in place of the file', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-03-01T10:00:00Z') });
  const { results } = await search(spanish(), COOKIES, () => html(text('addic7ed/limit.html')));

  await expect(results[0].download()).rejects.toBeInstanceOf(QuotaError);
});

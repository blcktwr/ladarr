import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { open } from '../../src/core/db.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';
import type { SearchResult } from '@ladarr/shared/types';

const KEY = 'secret-key-1234';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The fake answers by path, like TMDB. It records every URL it gets.
function fakeTmdb(routes: Record<string, (url: URL) => Response | Promise<Response>>) {
  const calls: URL[] = [];
  const send = vi.fn(async (input: URL | string) => {
    const url = new URL(String(input));
    calls.push(url);
    const route = routes[url.pathname.replace('/3', '')];
    return route ? route(url) : json({ status_code: 34 }, 404);
  }) as unknown as typeof fetch;
  return { send, calls };
}

// Each client has its own empty cache, so an answer of TMDB does not leak to another test.
const client = (send: typeof fetch) =>
  createTmdb({ apiKey: KEY, fetch: send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, cacheDir: tempCacheDir() });

// Starts the app on a free port and opens a session. The database is in memory in the test env.
async function start(options: Parameters<typeof createApp>[0] = {}) {
  await open('unused.json');
  const server = createApp(options).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const res = await fetch(`${base}/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse' }) });
  const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
  return { base, cookie, close: () => server.close() };
}

type Body = {
  rows: { id: string; results: SearchResult[] }[];
  people?: { id: number; name: string; profilePath: string | null }[];
};

// One search on a new app, with its own fake TMDB.
async function search(routes: Parameters<typeof fakeTmdb>[0], params: Record<string, string>) {
  const { send, calls } = fakeTmdb(routes);
  const { base, cookie, close } = await start({ tmdb: client(send) });
  try {
    const res = await fetch(`${base}/discovery?${new URLSearchParams(params)}`, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as Body, calls };
  } finally {
    close();
  }
}

// The answer of /search/multi for each text. A text that is not in the list has no result.
const multi = (answers: Record<string, unknown[]>) => (url: URL) =>
  json({ total_pages: 1, results: answers[url.searchParams.get('query')!] ?? [] });

// The calls in order, such as ['search matrix', '/person/287/combined_credits'].
const made = (calls: URL[]) =>
  calls.map((url) => (url.pathname === '/3/search/multi' ? `search ${url.searchParams.get('query')}` : url.pathname.replace('/3', '')));

// The titles of each row, sorted.
const rowsOf = (body: Body) => Object.fromEntries(body.rows.map((row) => [row.id, row.results.map((result) => result.title).sort()]));

const common = (id: number) => ({
  id, genre_ids: [], vote_average: 7, popularity: 10, origin_country: [], overview: `Overview ${id}`, poster_path: `/${id}.jpg`, original_language: 'en',
});
const film = (id: number, title: string, date: string) => ({ ...common(id), media_type: 'movie', title, release_date: date });
const show = (id: number, name: string, date: string) => ({ ...common(id), media_type: 'tv', name, first_air_date: date });
const person = (id: number, name: string) => ({ id, media_type: 'person', name, known_for_department: 'Acting', profile_path: `/${id}.jpg` });

const matrix = [
  film(603, 'The Matrix', '1999-03-31'),
  film(604, 'The Matrix Reloaded', '2003-05-15'),
  show(1, 'Matrix Show', '1999-01-01'),
  show(2, 'Matrix Show Returns', '2001-01-01'),
];

describe('discovery search with a year', () => {
  it('sends the text without the year, in one call', async () => {
    const { calls } = await search({ '/search/multi': multi({ matrix }) }, { q: 'matrix 1999' });
    expect(made(calls)).toEqual(['search matrix']);
  });

  it('keeps only the movies and the series of that year', async () => {
    const { body } = await search({ '/search/multi': multi({ matrix }) }, { q: 'matrix 1999' });
    expect(rowsOf(body)).toEqual({ movies: ['The Matrix'], series: ['Matrix Show'] });
  });

  it.each([
    ['1999 matrix', 'matrix'],
    ['the matrix (1999)', 'the matrix'],
    ['the matrix 1999 reloaded', 'the matrix reloaded'],
  ])('removes the year of "%s" and sends "%s"', async (q, sent) => {
    const { calls } = await search({ '/search/multi': multi({ [sent]: matrix }) }, { q });
    expect(made(calls)).toEqual([`search ${sent}`]);
  });

  it.each(['apollo 11', 'area 1899', 'blade runner 3000'])('keeps "%s" as it is, with no year filter', async (q) => {
    const { body, calls } = await search({ '/search/multi': multi({ [q]: [film(1, 'Alpha', '1969-07-20'), film(2, 'Beta', '2010-01-01')] }) }, { q });
    expect(made(calls)).toEqual([`search ${q}`]);
    expect(rowsOf(body)).toEqual({ movies: ['Alpha', 'Beta'], series: [] });
  });

  describe('when the text without the year has no title of that year', () => {
    const routes = {
      '/search/multi': multi({
        'blade runner': [film(78, 'Blade Runner', '1982-06-25'), show(3, 'Blade Runner: Black Lotus', '2021-11-14')],
        'blade runner 2049': [film(335984, 'Blade Runner 2049', '2017-10-04')],
      }),
    };

    it('searches again with the full text, in this order', async () => {
      const { calls } = await search(routes, { q: 'blade runner 2049' });
      expect(made(calls)).toEqual(['search blade runner', 'search blade runner 2049']);
    });

    it('returns the titles of the full text with no year filter', async () => {
      const { body } = await search(routes, { q: 'blade runner 2049' });
      expect(rowsOf(body)).toEqual({ movies: ['Blade Runner 2049'], series: [] });
    });
  });

  it('returns no people, even when TMDB sends a person', async () => {
    const { body } = await search({ '/search/multi': multi({ matrix: [...matrix, person(7, 'Matrix Actor')] }) }, { q: 'matrix 1999' });
    expect(rowsOf(body)).toEqual({ movies: ['The Matrix'], series: ['Matrix Show'] });
    expect(body.people ?? []).toEqual([]);
  });

  it('adds the year filter to the other filters', async () => {
    const { body } = await search({ '/search/multi': multi({ matrix }) }, { q: 'matrix 1999', type: 'movie' });
    expect(rowsOf(body)).toEqual({ movies: ['The Matrix'] });
  });
});

const pitt = person(287, 'Brad Pitt');
const button = film(4922, 'The Curious Case of Benjamin Button', '2008-12-25');
const club = film(550, 'Fight Club', '1999-10-15');
const franklin = show(9001, 'Benjamin Franklin', '2022-04-01');

// TMDB finds Brad Pitt for his name, and no title for the full text.
const brad = (cast: unknown[], more: Record<string, unknown[]> = {}) => ({
  '/search/multi': multi({ 'brad pitt': [pitt], ...more }),
  '/person/287/combined_credits': () => json({ cast }),
});

describe('discovery search with an actor and a title', () => {
  it('searches the first 2 words as an actor and reads the credits of the person', async () => {
    const { calls } = await search(brad([button, club]), { q: 'brad pitt benjamin' });
    expect(made(calls)).toEqual(['search brad pitt benjamin', 'search brad pitt', '/person/287/combined_credits']);
  });

  it('returns only the credits with the rest of the words', async () => {
    const { body } = await search(brad([button, club]), { q: 'brad pitt benjamin' });
    expect(rowsOf(body)).toEqual({ movies: ['The Curious Case of Benjamin Button'], series: [] });
  });

  it('gives each credit the fields of a result', async () => {
    const { body } = await search(brad([button, club]), { q: 'brad pitt benjamin' });
    expect(body).toMatchObject({
      rows: [
        {
          id: 'movies',
          results: [{
            mediaType: 'movie',
            tmdbId: 4922,
            title: 'The Curious Case of Benjamin Button',
            year: 2008,
            overview: 'Overview 4922',
            posterPath: '/4922.jpg',
            originalLanguage: 'en',
            libraryKey: null,
          }],
        },
        { id: 'series', results: [] },
      ],
    });
  });

  it('puts a series credit in the row series', async () => {
    const { body } = await search(brad([button, franklin]), { q: 'brad pitt benjamin' });
    expect(rowsOf(body).series).toEqual(['Benjamin Franklin']);
  });

  it('shows a title once when the cast has it twice', async () => {
    const { body } = await search(brad([button, { ...button, character: 'Another role' }, club]), { q: 'brad pitt benjamin' });
    expect(rowsOf(body).movies).toEqual(['The Curious Case of Benjamin Button']);
  });

  it('reads the credits of the first person that matches the name', async () => {
    const people = [person(11701, 'Angelina Jolie'), pitt, person(999, 'Brad Pittman')];
    const { calls } = await search({ ...brad([button]), '/search/multi': multi({ 'brad pitt': people }) }, { q: 'brad pitt benjamin' });
    expect(made(calls).filter((call) => call.startsWith('/person/'))).toEqual(['/person/287/combined_credits']);
  });

  it('tries the first 3 words when the credits of the first 2 have no title with the rest', async () => {
    const lewis = person(11024, 'Daniel Day-Lewis');
    const { body, calls } = await search({
      '/search/multi': multi({ 'daniel day': [lewis], 'daniel day lewis': [lewis] }),
      '/person/11024/combined_credits': () => json({ cast: [film(72976, 'Lincoln', '2012-11-09'), film(7345, 'There Will Be Blood', '2007-12-26')] }),
    }, { q: 'daniel day lewis lincoln' });
    expect(made(calls).filter((call) => call.startsWith('search '))).toEqual(['search daniel day lewis lincoln', 'search daniel day', 'search daniel day lewis']);
    expect(rowsOf(body)).toEqual({ movies: ['Lincoln'], series: [] });
  });

  it('answers with empty rows and status 200 when nothing matches', async () => {
    const { status, body, calls } = await search(brad([club]), { q: 'brad pitt benjamin' });
    expect(status).toBe(200);
    expect(body.rows).toEqual([{ id: 'movies', results: [] }, { id: 'series', results: [] }]);
    expect(made(calls)).toEqual(['search brad pitt benjamin', 'search brad pitt', '/person/287/combined_credits']);
  });

  it.each(['the matrix', 'the matrix reloaded'])('makes no extra call when the search of "%s" finds titles', async (q) => {
    const { calls } = await search({ '/search/multi': multi({ [q]: matrix }) }, { q });
    expect(made(calls)).toEqual([`search ${q}`]);
  });

  it('makes no extra call for a text of 2 words with no title', async () => {
    const { calls } = await search(brad([button]), { q: 'brad pitt' });
    expect(made(calls)).toEqual(['search brad pitt']);
  });

  it('still returns the person of a text of 2 words in people', async () => {
    const { body } = await search(brad([button]), { q: 'brad pitt' });
    expect(body.people).toMatchObject([{ id: 287, name: 'Brad Pitt', profilePath: '/287.jpg' }]);
  });

  it('does the actor search only for page 1', async () => {
    const first = await search(brad([button, club]), { q: 'brad pitt benjamin', page: '1' });
    expect(rowsOf(first.body).movies).toEqual(['The Curious Case of Benjamin Button']);

    const second = await search(brad([button, club]), { q: 'brad pitt benjamin', page: '2' });
    expect(made(second.calls).some((call) => call.startsWith('/person/'))).toBe(false);
    expect(second.body.rows).toEqual([{ id: 'movies', results: [] }, { id: 'series', results: [] }]);
  });

  it('applies the other filters to the credits', async () => {
    const { body } = await search(brad([button, franklin]), { q: 'brad pitt benjamin', type: 'tv' });
    expect(rowsOf(body)).toEqual({ series: ['Benjamin Franklin'] });
  });

  describe('with a year', () => {
    it('searches the text without the year, then the actor, then the credits', async () => {
      const { calls } = await search(brad([button, club, franklin]), { q: 'brad pitt benjamin 2008' });
      expect(made(calls)).toEqual(['search brad pitt benjamin', 'search brad pitt', '/person/287/combined_credits']);
    });

    it('keeps only the credits of that year with the rest of the words', async () => {
      const { body } = await search(brad([button, club, franklin]), { q: 'brad pitt benjamin 2008' });
      expect(rowsOf(body)).toEqual({ movies: ['The Curious Case of Benjamin Button'], series: [] });
    });

    describe('when no credit is of that year', () => {
      const routes = brad([club, franklin], { 'brad pitt benjamin 2008': [film(77, 'Benjamin', '2012-01-01')] });

      it('makes a last search with the full text', async () => {
        const { calls } = await search(routes, { q: 'brad pitt benjamin 2008' });
        expect(made(calls)).toEqual(['search brad pitt benjamin', 'search brad pitt', '/person/287/combined_credits', 'search brad pitt benjamin 2008']);
      });

      it('returns the titles of the full text with no year filter', async () => {
        const { body } = await search(routes, { q: 'brad pitt benjamin 2008' });
        expect(rowsOf(body)).toEqual({ movies: ['Benjamin'], series: [] });
      });
    });
  });
});

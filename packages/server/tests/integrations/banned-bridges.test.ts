import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { set } from '../../src/core/db.ts';
import { seerr } from '../../src/proxy/seerr.ts';
import { addTitles, BANNED, catalogTmdb, film, saved, show } from '../helpers/test-banned.ts';
import { hashOf, startPipeline } from '../helpers/test-pipeline.ts';
import { move } from '../helpers/test-queue.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>> | undefined;
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
});

// The Seerr bridge has two addresses: the path of the app, and a port of its own.
const MOUNTS = ['path', 'port'] as const;

// The app with its bridges. The worker and the poller do not run, so only a request changes the data.
// The banned movie 101 and series 201 and the open movie 102 and series 202 are in the library, each with a download.
async function start(mount: (typeof MOUNTS)[number] = 'path') {
  pipe = await startPipeline();
  await pipe.worker.pause();
  await pipe.poller.pause();
  const { tmdb } = catalogTmdb();
  const { db, queue } = pipe;
  db.data.settings.defaultRoots = { movie: 'movie', tv: 'tv' };
  api = await pipe.api({ tmdb });
  addTitles(db, film(101, 'hi', 'Hindi Film'), film(102, 'en', 'Open Movie'), show(201, 'zh', 'Chinese Show'), show(202, '', 'Silent Show'));
  for (const [key, season, number] of [['movie:101', null, null], ['movie:102', null, null], ['tv:201', 1, 1], ['tv:201', 1, 2], ['tv:202', 1, 1], ['tv:202', 1, 2]] as const) {
    const entry = queue.ensure(key, season, number);
    queue.request(entry, 'test');
    Object.assign(entry, { transferHash: hashOf(entry.id.replace(/\W/g, '.')), clientId: 'client-1' });
    move(queue, entry, { stage: 'downloading' }, 'test');
  }

  const root = api.base.replace(/\/api$/, '');
  let seerrBase = `${root}/seerr/api/v1`;
  if (mount === 'port') {
    const services = { queue, finder: pipe.finder, poller: pipe.poller, clients: pipe.clients, importStatus: pipe.importStatus };
    const server = seerr({ events: pipe.events, enqueue: (input) => pipe!.worker.enqueue(input), tmdb, services }).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    servers.push(server);
    seerrBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  }

  async function send(url: string, method: string, body?: unknown) {
    set(db);
    const res = await fetch(url, { method, headers: { 'x-api-key': db.data.apiKey!, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
  }
  const sonarr = (method: string, path: string, body?: unknown) => send(`${root}/sonarr/api/v3${path}`, method, body);
  const radarr = (method: string, path: string, body?: unknown) => send(`${root}/radarr/api/v3${path}`, method, body);
  const request = (body: unknown) => send(`${seerrBase}/request`, 'POST', body);
  const ban = async (bannedLanguages = BANNED) => expect((await api!.patch('/settings', { bannedLanguages })).status).toBe(200);
  return { pipe, db, sonarr, radarr, request, ban, folders: pipe.folders };
}

type Rig = Awaited<ReturnType<typeof start>>;
type Call = (rig: Rig, id: number) => Promise<{ status: number; body: any }>;

// A request for one title, with the IDs of the banned title, of a title that does not exist, and of an open title.
type Route = { name: string; banned: number; unknown: number; open: number; call: Call };

const seriesChange = ({ sonarr, folders }: Rig, id: number) => sonarr('PUT', '/series', { id, qualityProfileId: 1, rootFolderPath: folders.tv, monitored: false });
const movieChange = ({ radarr, folders }: Rig, id: number) => radarr('PUT', '/movie', { id, qualityProfileId: 1, rootFolderPath: folders.movies, monitored: false });

const series = { banned: 201, unknown: 999, open: 202 };
const movies = { banned: 101, unknown: 999, open: 102 };
// The TVDB ID of a series is its TMDB ID plus 7000.
const tvdb = { banned: 7201, unknown: 9999, open: 7202 };
const episodes = { banned: 201_001, unknown: 999_001, open: 202_001 };

const ROUTES: Route[] = [
  { name: 'Sonarr GET /series?tvdbId', ...tvdb, call: ({ sonarr }, id) => sonarr('GET', `/series?tvdbId=${id}`) },
  { name: 'Sonarr GET /series/lookup', ...tvdb, call: ({ sonarr }, id) => sonarr('GET', `/series/lookup?term=tvdb:${id}`) },
  { name: 'Sonarr GET /series/lookup outside the library', banned: 7205, unknown: 9999, open: 7206, call: ({ sonarr }, id) => sonarr('GET', `/series/lookup?term=tvdb:${id}`) },
  { name: 'Sonarr GET /series/:id', ...series, call: ({ sonarr }, id) => sonarr('GET', `/series/${id}`) },
  { name: 'Sonarr PUT /series', ...series, call: seriesChange },
  { name: 'Sonarr GET /episode', ...series, call: ({ sonarr }, id) => sonarr('GET', `/episode?seriesId=${id}`) },
  { name: 'Sonarr PUT /episode/monitor', ...episodes, call: ({ sonarr }, id) => sonarr('PUT', '/episode/monitor', { episodeIds: [id], monitored: false }) },
  { name: 'Sonarr command MissingEpisodeSearch', ...series, call: ({ sonarr }, id) => sonarr('POST', '/command', { name: 'MissingEpisodeSearch', seriesId: id }) },
  { name: 'Radarr GET /movie?tmdbId', ...movies, call: ({ radarr }, id) => radarr('GET', `/movie?tmdbId=${id}`) },
  { name: 'Radarr GET /movie/lookup', ...movies, call: ({ radarr }, id) => radarr('GET', `/movie/lookup?term=tmdb:${id}`) },
  { name: 'Radarr GET /movie/lookup outside the library', banned: 105, unknown: 999, open: 106, call: ({ radarr }, id) => radarr('GET', `/movie/lookup?term=tmdb:${id}`) },
  { name: 'Radarr GET /movie/:id', ...movies, call: ({ radarr }, id) => radarr('GET', `/movie/${id}`) },
  { name: 'Radarr PUT /movie', ...movies, call: movieChange },
  { name: 'Radarr command MoviesSearch', ...movies, call: ({ radarr }, id) => radarr('POST', '/command', { name: 'MoviesSearch', movieIds: [id] }) },
];

// An answer can name the ID of the request in its body.
const renamed = ({ status, body }: { status: number; body: unknown }, from: number, to: number) => ({ status, body: JSON.parse(JSON.stringify(body).replaceAll(String(from), String(to))) });

describe('banned titles in the Sonarr and Radarr bridges', () => {
  it.each(ROUTES)('answers $name for a banned title like for an unknown ID, and changes nothing', async ({ banned, unknown, open, call }) => {
    const rig = await start();
    await rig.ban();
    const expected = await call(rig, unknown);
    const before = saved(rig.db);
    expect(renamed(await call(rig, banned), banned, unknown)).toEqual(expected);
    expect(saved(rig.db)).toEqual(before);
    expect(rig.pipe.tracker.state.searches).toEqual([]);
    // The open title answers as before.
    const control = await call(rig, open);
    expect(renamed(control, open, unknown), JSON.stringify(control)).not.toEqual(expected);
    expect(control.status).toBeLessThan(300);
  });

  it.each(ROUTES.filter(({ name }) => !name.includes('outside')))('answers $name again when the ban goes', async ({ banned, unknown, call }) => {
    const rig = await start();
    const missing = await call(rig, unknown);
    await rig.ban();
    await rig.ban([]);
    const answer = await call(rig, banned);
    expect(answer.status).toBeLessThan(300);
    expect(renamed(answer, banned, unknown)).not.toEqual(missing);
  });

  it('changes no episode when one of the monitored episodes is of a banned series', async () => {
    const rig = await start();
    await rig.ban();
    const monitor = (episodeIds: number[]) => rig.sonarr('PUT', '/episode/monitor', { episodeIds, monitored: false });
    const expected = await monitor([202_001, 999_001]);
    const before = saved(rig.db);
    expect(renamed(await monitor([202_001, 201_001]), 201_001, 999_001)).toEqual(expected);
    expect(saved(rig.db)).toEqual(before);
  });

  it('searches no movie when one of the movies of a command is banned', async () => {
    const rig = await start();
    await rig.ban();
    const search = (movieIds: number[]) => rig.radarr('POST', '/command', { name: 'MoviesSearch', movieIds });
    const expected = await search([102, 999]);
    const before = saved(rig.db);
    expect(renamed(await search([102, 101]), 101, 999)).toEqual(expected);
    expect(saved(rig.db)).toEqual(before);
  });

  it('leaves banned series out of the series list, until the ban goes', async () => {
    const { sonarr, ban } = await start();
    const ids = async () => (await sonarr('GET', '/series')).body.map((item: { id: number }) => item.id);
    await ban();
    expect(await ids()).toEqual([202]);
    await ban([]);
    expect(await ids()).toEqual([201, 202]);
  });

  it('leaves banned movies out of the movie list, until the ban goes', async () => {
    const { radarr, ban } = await start();
    const ids = async () => (await radarr('GET', '/movie')).body.map((item: { id: number }) => item.id);
    await ban();
    expect(await ids()).toEqual([102]);
    await ban([]);
    expect(await ids()).toEqual([101, 102]);
  });

  it.each([
    { app: 'sonarr', field: 'seriesId', open: 202, count: 2 },
    { app: 'radarr', field: 'movieId', open: 102, count: 1 },
  ] as const)('leaves banned titles out of the $app queue and its total, also in each page', async ({ app, field, open, count }) => {
    const rig = await start();
    const read = async (query = '') => (await rig[app]('GET', `/queue${query}`)).body;
    const ids = (body: any) => body.records.map((record: Record<string, number>) => record[field]);
    await rig.ban();
    const all = await read();
    expect(all.totalRecords).toBe(count);
    expect(ids(all)).toEqual(Array(count).fill(open));
    const page = await read('?page=1&pageSize=1');
    expect(page.totalRecords).toBe(count);
    expect(ids(page)).toEqual([open]);
    await rig.ban([]);
    expect((await read()).totalRecords).toBe(count * 2);
  });
});

type Add = { name: string; ids: { banned: number; unknown: number; open: number }; call: Call };

const sonarrAdd: Call = ({ sonarr, folders }, tvdbId) => sonarr('POST', '/series', { tvdbId, qualityProfileId: 1, rootFolderPath: folders.tv, monitored: true, addOptions: { searchForMissingEpisodes: true } });
const radarrAdd: Call = ({ radarr, folders }, tmdbId) => radarr('POST', '/movie', { tmdbId, qualityProfileId: 1, rootFolderPath: folders.movies, monitored: true, addOptions: { searchForMovie: true } });
const seerrAdd = (mediaType: 'movie' | 'tv'): Call => ({ request }, mediaId) => request({ mediaType, mediaId, ...(mediaType === 'tv' ? { seasons: [1] } : {}) });

// Titles that are not in the library.
const SERVARR_ADDS: Add[] = [
  { name: 'Sonarr', ids: { banned: 7205, unknown: 9999, open: 7206 }, call: sonarrAdd },
  { name: 'Radarr', ids: { banned: 105, unknown: 999, open: 106 }, call: radarrAdd },
];
const SEERR_ADDS: Add[] = [
  { name: 'a movie', ids: { banned: 105, unknown: 999, open: 106 }, call: seerrAdd('movie') },
  { name: 'a series', ids: { banned: 205, unknown: 999, open: 206 }, call: seerrAdd('tv') },
];

// Titles of the library. The open title of each one is a request that the bridge accepts.
const KNOWN_SERVARR_ADDS: Add[] = [
  { name: 'Sonarr', ids: { banned: 7201, unknown: 9999, open: 7206 }, call: sonarrAdd },
  { name: 'Radarr', ids: { banned: 101, unknown: 999, open: 106 }, call: radarrAdd },
];
const KNOWN_SEERR_ADDS: Add[] = [
  { name: 'a movie', ids: { banned: 101, unknown: 999, open: 102 }, call: seerrAdd('movie') },
  { name: 'a series', ids: { banned: 201, unknown: 999, open: 202 }, call: seerrAdd('tv') },
];

async function expectNoAdd(rig: Rig, { ids, call }: Add) {
  // A request changes the pause and the seasons of a title of the library, so the banned titles start paused.
  Object.assign(rig.db.data.titles['movie:101']!, { paused: true });
  Object.assign(rig.db.data.titles['tv:201']!, { paused: true, seasonOverrides: { 1: 'unmonitored' } });
  await rig.ban();
  const expected = await call(rig, ids.unknown);
  expect(expected.status).toBe(400);
  const before = saved(rig.db);
  expect(renamed(await call(rig, ids.banned), ids.banned, ids.unknown)).toEqual(expected);
  expect(saved(rig.db)).toEqual(before);
  expect((await call(rig, ids.open)).status).toBe(201);
}

async function expectAddAgain(rig: Rig, { ids, call }: Add) {
  await rig.ban();
  await call(rig, ids.banned);
  await rig.ban([]);
  expect((await call(rig, ids.banned)).status).toBe(201);
}

describe('adding a banned title through Sonarr and Radarr', () => {
  it.each(SERVARR_ADDS)('adds nothing through $name, and answers like for an unknown ID', async (add) => expectNoAdd(await start(), add));
  it.each(KNOWN_SERVARR_ADDS)('answers $name for a banned title of the library like for an unknown ID', async (add) => expectNoAdd(await start(), add));
  it.each(SERVARR_ADDS)('adds the title through $name when the ban goes', async (add) => expectAddAgain(await start(), add));
});

describe.each(MOUNTS)('adding a banned title through the Seerr bridge on its %s', (mount) => {
  it.each(SEERR_ADDS)('adds nothing for $name, and answers like for an unknown ID', async (add) => expectNoAdd(await start(mount), add));
  it.each(KNOWN_SEERR_ADDS)('changes nothing for $name of the library, and answers like for an unknown ID', async (add) => expectNoAdd(await start(mount), add));
  it.each(SEERR_ADDS)('adds $name when the ban goes', async (add) => expectAddAgain(await start(mount), add));
});

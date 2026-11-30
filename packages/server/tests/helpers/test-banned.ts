import { createTmdb } from '../../src/metadata/tmdb.ts';
import type { Db, Title } from '../../src/types.ts';
import { tempCacheDir } from './test-cache.ts';
import { episode, movie, title } from './test-fixtures.ts';
import type { startFakeQbit } from './test-qbit.ts';

// With these two languages, the movie 101 and the series 201 of the library below are banned.
export const BANNED = ['hi', 'zh'];

type Extra = Partial<Title>;

// A released movie of the library. An empty language is an unknown one, and it is never banned.
export const film = (id: number, language: string, name: string, extra: Extra = {}) =>
  movie({ key: `movie:${id}`, tmdbId: id, rootId: 'movie', manualRelease: true, meta: { ...movie().meta, tmdbId: id, title: name, originalTitle: name, originalLanguage: language }, ...extra });

// A series of the library with two aired episodes. The TMDB IDs of the episodes are the ID of the series times 1000, plus the number.
export const show = (id: number, language: string, name: string, extra: Extra = {}) =>
  title({
    key: `tv:${id}`,
    tmdbId: id,
    rootId: 'tv',
    meta: { ...title().meta, tmdbId: id, title: name, originalTitle: name, originalLanguage: language, tvdbId: 7000 + id },
    episodes: [1, 2].map((number) => episode(1, number, `2020-01-0${number}`, { tmdbId: id * 1000 + number })),
    ...extra,
  });

export function addTitles(db: Db, ...titles: Title[]) {
  for (const item of titles) db.data.titles[item.key] = item;
}

// Takes titles out of the data, with every record that belongs to them. The answers after this are the answers of a
// ladarr that never knew these titles.
export function forget(db: Db, keys: string[]) {
  const { data } = db;
  const entries = Object.values(data.queue).filter((entry) => keys.includes(entry.titleKey));
  const ids = new Set(entries.map((entry) => entry.id));
  const hashes = new Set(entries.map((entry) => entry.transferHash).filter(Boolean));
  for (const job of Object.values(data.jobs)) {
    const payload = (job.payload ?? {}) as { key?: string; titleKey?: string; entryIds?: string[]; hash?: string };
    if (keys.includes(payload.key ?? '') || keys.includes(payload.titleKey ?? '') || payload.entryIds?.some((id) => ids.has(id)) || hashes.has(payload.hash ?? '')) delete data.jobs[job.id];
  }
  for (const key of keys) {
    delete data.titles[key];
    delete data.verifications[key];
  }
  for (const id of ids) delete data.queue[id];
  for (const item of Object.values(data.queueItems)) if (keys.includes(item.titleKey)) delete data.queueItems[item.id];
  for (const file of Object.values(data.files)) if (keys.includes(file.titleKey)) delete data.files[file.id];
}

// The saved data that a request can change.
export const saved = (db: Db) => {
  const { titles, files, queue, queueItems, jobs, imports, seerr, verifications, sentTorrents, compat } = db.data;
  return structuredClone({ titles, files, queue, queueItems, jobs, imports, seerr, verifications, sentTorrents, compat });
};

// The requests that change something in the download client.
export const clientWrites = (qbit: Awaited<ReturnType<typeof startFakeQbit>>) =>
  qbit.calls.filter(({ path }) => /^torrents\/(add|delete|stop|start|pause|resume|createCategory)$/.test(path));

// An answer without the values that change with the clock, and without the number of the last change of the queue.
export const stable = <T>(body: T): T =>
  JSON.parse(JSON.stringify(body, (key, value) => (['observedAt', 'lastOkAt', 'eta', 'cursor'].includes(key) ? undefined : value)));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The TMDB facts of one title.
export function tmdbMovie(id: number, language: string, name: string) {
  return { id, title: name, original_title: name, original_language: language, overview: '', release_date: '2019-01-01', poster_path: null, genre_ids: [], vote_average: 7, status: 'Released', runtime: 100, external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 4, release_date: '2019-06-01T00:00:00.000Z' }] }] }, alternative_titles: { titles: [] } };
}

export function tmdbShow(id: number, language: string, name: string) {
  return { id, name, original_name: name, original_language: language, overview: '', first_air_date: '2020-01-01', poster_path: null, genre_ids: [], vote_average: 7, status: 'Returning Series', episode_run_time: [45], external_ids: { tvdb_id: 7000 + id }, alternative_titles: { results: [] }, seasons: [{ season_number: 1, episode_count: 2, air_date: '2020-01-01' }] };
}

// The movies and the series that the fake TMDB knows. 101, 102, 201, and 202 are the titles of the library in these
// tests. 105 and 205 are banned titles outside the library, and 106 and 206 are open ones. TMDB does not know 999.
const MOVIES = [tmdbMovie(101, 'hi', 'Hindi Film'), tmdbMovie(102, 'en', 'Open Movie'), tmdbMovie(105, 'hi', 'Hindi Extra'), tmdbMovie(106, 'en', 'Open Extra')];
const SHOWS = [tmdbShow(201, 'zh', 'Chinese Show'), tmdbShow(202, '', 'Silent Show'), tmdbShow(205, 'zh', 'Chinese Extra'), tmdbShow(206, 'en', 'English Extra')];

// A TMDB client on a fake. The answers go by path, and a path that the fake does not know answers 404.
export function catalogTmdb(extra: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const routes: Record<string, unknown> = {};
  for (const item of MOVIES) routes[`/movie/${item.id}`] = item;
  for (const item of SHOWS) {
    routes[`/tv/${item.id}`] = item;
    routes[`/tv/${item.id}/season/1`] = { episodes: [1, 2].map((number) => ({ id: item.id * 1000 + number, episode_number: number, name: `Episode ${number}`, air_date: `2020-01-0${number}`, runtime: 45 })) };
    routes[`/find/${item.external_ids.tvdb_id}`] = { tv_results: [item] };
  }
  Object.assign(routes, extra);
  const send = (async (input: URL | string) => {
    const path = new URL(String(input)).pathname.replace(/^\/3/, '');
    calls.push(path);
    if (path in routes) return json(routes[path]);
    // A TVDB ID that no series has gives an empty list, not an error.
    return path.startsWith('/find/') ? json({ tv_results: [] }) : json({ status_code: 34 }, 404);
  }) as typeof fetch;
  return { tmdb: createTmdb({ apiKey: 'k', fetch: send, baseUrl: 'https://tmdb.test/3', spacingMs: 0, ttlMs: 0, cacheDir: tempCacheDir() }), calls };
}

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaFile, Title } from '../../src/types.ts';
import { addTitles, BANNED, catalogTmdb, clientWrites, film, forget, saved, show, tmdbMovie, tmdbShow } from '../helpers/test-banned.ts';
import { entryOf } from '../helpers/test-queue.ts';
import { episode } from '../helpers/test-fixtures.ts';
import { hashOf, makeTorrent, startPipeline } from '../helpers/test-pipeline.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>> | undefined;
afterEach(async () => {
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
});

// A pipeline whose worker and poller do not run, so only a request changes the data.
async function start(tmdbRoutes: Record<string, unknown> = {}) {
  pipe = await startPipeline();
  await pipe.worker.pause();
  await pipe.poller.pause();
  const { tmdb } = catalogTmdb(tmdbRoutes);
  pipe.db.data.settings.defaultRoots = { movie: 'movie', tv: 'tv' };
  api = await pipe.api({ tmdb, indexers: pipe.indexers, configDir: join(pipe.dir, 'config') });
  const ban = async (bannedLanguages = BANNED) => expect((await api!.patch('/settings', { bannedLanguages })).status).toBe(200);
  return { pipe, api, db: pipe.db, ban };
}

const write = (base: string, path: string, content = 'video') => {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), content);
};

const tree = (base: string): string[] => (readdirSync(base, { recursive: true }) as string[]).sort();

const mediaFile = (id: string, titleKey: string, path: string, extra: Partial<MediaFile> = {}): MediaFile => ({ id, titleKey, path, sizeBytes: 5, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, source: 'webdl', resolution: 720, ...extra });

describe('the catalog list', () => {
  // Titles in each availability, one banned and one open of each kind. The banned IDs are odd.
  async function startCatalog() {
    const rig = await start();
    const { db } = rig;
    const add = (title: Title) => {
      title.addedAt = title.tmdbId;
      title.meta.title = `Title ${title.tmdbId}`;
      addTitles(db, title);
      return title;
    };
    const withFile = (title: Title) => {
      const id = `file-${title.tmdbId}`;
      db.data.files[id] = mediaFile(id, title.key, `${title.tmdbId}.mkv`, title.mediaType === 'tv' ? { episodes: [{ season: 1, number: 1 }] } : {});
      if (title.mediaType === 'movie') title.fileId = id;
      else for (const item of title.episodes) item.fileId = id;
    };
    for (const [id, language] of [[101, 'hi'], [102, 'en']] as const) withFile(add(film(id, language, '')));
    for (const [id, language] of [[103, 'zh'], [104, '']] as const) add(film(id, language, ''));
    for (const [id, language] of [[105, 'hi'], [106, 'en']] as const) add(film(id, language, '', { manualRelease: false }));
    for (const [id, language] of [[201, 'zh'], [202, '']] as const) add(show(id, language, '', { seriesType: 'anime' }));
    for (const [id, language] of [[203, 'hi'], [204, 'en']] as const) add(show(id, language, '', { episodes: [episode(1, 1, '2999-01-01')] }));
    for (const [id, language] of [[205, 'zh'], [206, 'en']] as const) withFile(add(show(id, language, '')));
    for (const id of ['movie:103', 'movie:104']) db.data.queue[id] = entryOf({ id, titleKey: id, stage: 'searching', reason: { code: 'no_results' }, attempt: 1 });
    return rig;
  }

  const bannedKeys = ['movie:101', 'movie:103', 'movie:105', 'tv:201', 'tv:203', 'tv:205'];

  it.each([
    '', '?type=movie', '?type=tv', '?type=anime', '?filter=missing', '?filter=waiting', '?filter=attention', '?filter=available', '?q=Title',
    '?limit=1', '?limit=2&offset=1', '?limit=2&offset=5', '?type=tv&limit=1&offset=1', '?filter=available&limit=1&offset=1',
  ])('answers /library%s as if it did not know the banned titles, and shows them again', async (query) => {
    const { api, db, ban } = await startCatalog();
    const before = await api.get(`/library${query}`);
    await ban();
    const hidden = await api.get(`/library${query}`);
    await ban([]);
    expect(await api.get(`/library${query}`)).toEqual(before);
    forget(db, bannedKeys);
    expect(hidden).toEqual(await api.get(`/library${query}`));
  });

  it('counts the titles of the open languages only', async () => {
    const { api, ban } = await startCatalog();
    await ban();
    const { body } = await api.get('/library');
    expect(body.total).toBe(6);
    expect(body.items.map((item: { key: string }) => item.key)).toEqual(['tv:206', 'tv:204', 'tv:202', 'movie:106', 'movie:104', 'movie:102']);
  });
});

describe('the calendar', () => {
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const dated = (id: number, language: string, name: string, date: string) =>
    film(id, language, name, { meta: { ...film(id, language, name).meta, releaseDates: [{ region: 'US', kind: 'digital', date: `${date}T00:00:00.000Z` }] } });
  const BANNED_KEYS = ['movie:101', 'movie:103', 'tv:201'];

  async function startCalendar() {
    const rig = await start();
    const episodes = () => [episode(1, 1, day(5)), episode(1, 2, null), episode(1, 3, day(6), { override: 'unmonitored' })];
    addTitles(
      rig.db,
      dated(101, 'hi', 'Hindi Film', day(5)),
      dated(102, 'en', 'Open Movie', day(5)),
      film(103, 'hi', 'Hindi Undated'),
      film(104, '', 'Open Undated'),
      show(201, 'zh', 'Chinese Show', { episodes: episodes() }),
      show(202, '', 'Silent Show', { episodes: episodes() }),
    );
    return rig;
  }

  it.each(['', '&type=movie', '&type=tv', '&monitored=0'])('leaves banned titles out of the events and the undated titles%s', async (query) => {
    const { api, db, ban } = await startCalendar();
    const path = `/calendar?from=${day(0)}&to=${day(30)}${query}`;
    const before = await api.get(path);
    await ban();
    const hidden = await api.get(path);
    await ban([]);
    expect(await api.get(path)).toEqual(before);
    forget(db, BANNED_KEYS);
    expect(hidden).toEqual(await api.get(path));
  });

  it('does not count the events of banned titles in the limit', async () => {
    const { api, db, ban } = await start();
    const many = Array.from({ length: 5_001 }, (_, n) => episode(1, n + 1, '2020-01-01'));
    addTitles(db, show(201, 'zh', 'Chinese Show', { episodes: many }), show(202, '', 'Silent Show'));
    const path = '/calendar?from=2020-01-01&to=2020-01-31';
    expect((await api.get(path)).body.truncated).toBe(true);
    await ban();
    const { body } = await api.get(path);
    expect(body.truncated).toBe(false);
    expect(body.events.map((event: { id: string }) => event.id)).toEqual(['tv:202:1x1', 'tv:202:1x2']);
  });

  it('leaves banned titles out of the iCal feed', async () => {
    const { api, ban } = await startCalendar();
    const { token } = (await api.post('/calendar/feed')).body;
    const feed = async () => [...(await (await fetch(`${api.base}/calendar/feed.ics?token=${token}`)).text()).matchAll(/^UID:(.*)@ladarr/gm)].map((match) => match[1]).sort();
    const before = await feed();
    await ban();
    expect(await feed()).toEqual(['movie:102', 'tv:202:1x1']);
    await ban([]);
    expect(await feed()).toEqual(before);
    expect(before).toEqual(['movie:101', 'movie:102', 'tv:201:1x1', 'tv:202:1x1']);
  });
});

// A movie and a series of each side, with files on the disk and in the library.
async function startFiles() {
  const rig = await start();
  const { db, pipe } = rig;
  for (const [id, language, name] of [[101, 'hi', 'Hindi Film'], [102, 'en', 'Open Movie']] as const) {
    const path = `${name} (2019)/${name}.2019.720p.WEB-DL.mkv`;
    write(pipe.folders.movies, path);
    addTitles(db, film(id, language, name, { folder: `${name} (2019)`, fileId: `file-${id}` }));
    db.data.files[`file-${id}`] = mediaFile(`file-${id}`, `movie:${id}`, path);
  }
  for (const [id, language, name] of [[201, 'zh', 'Chinese Show'], [202, '', 'Silent Show']] as const) {
    const path = `${name} (2020)/Season 01/${name}.S01E01.720p.WEB-DL.mkv`;
    write(pipe.folders.tv, path);
    const series = show(id, language, name, { folder: `${name} (2020)` });
    series.episodes[0]!.fileId = `file-${id}`;
    addTitles(db, series);
    db.data.files[`file-${id}`] = mediaFile(`file-${id}`, series.key, path, { episodes: [{ season: 1, number: 1 }] });
  }
  return rig;
}

const FILE_KEYS = ['movie:101', 'tv:201'];

describe('bulk work on the catalog', () => {
  it.each([
    ['a search of every title', () => ({})],
    ['a search of the missing titles', () => ({ filter: 'missing' })],
    ['a search of the chosen titles', () => ({ keys: ['movie:101', 'movie:104', 'tv:201', 'tv:202'] })],
    ['a search of one banned title', () => ({ keys: ['movie:103'] })],
    ['an upgrade of every title', () => ({ kind: 'upgrades', quality: 'webdl-1080' })],
    ['an upgrade of the chosen titles', () => ({ kind: 'upgrades', quality: 'webdl-1080', keys: ['movie:101', 'movie:102', 'tv:201', 'tv:202'] })],
    ['an upgrade of one banned title', () => ({ kind: 'upgrades', quality: 'webdl-1080', keys: ['movie:101'] })],
  ] as const)('leaves banned titles out of the preview of %s', async (_name, body) => {
    const { api, db, ban } = await startFiles();
    addTitles(db, film(103, 'hi', 'Hindi Missing'), film(104, '', 'Open Missing'));
    // The ID of a plan is new each time.
    const preview = async () => {
      const { status, body: { planId, ...plan } } = await api.post('/library/search/preview', body());
      return { status, plan, hasPlan: planId !== null };
    };
    await ban();
    const hidden = await preview();
    forget(db, ['movie:101', 'movie:103', 'tv:201']);
    expect(hidden).toEqual(await preview());
  });

  it('counts the open titles only when a search plan of before the ban starts', async () => {
    const { api, db, ban } = await startFiles();
    addTitles(db, film(103, 'hi', 'Hindi Missing'), film(104, '', 'Open Missing'));
    const plan = (await api.post('/library/search/preview', { keys: ['movie:103', 'movie:104', 'tv:201', 'tv:202'] })).body;
    expect(plan).toMatchObject({ titles: 4, targets: 4 });
    await ban();
    expect(await api.post('/library/search', { planId: plan.planId })).toMatchObject({ status: 202, body: { titles: 2, targets: 2 } });
  });

  const ACTIONS = [
    { action: 'pause' },
    { action: 'resume' },
    { action: 'refresh' },
    { action: 'preset', preset: 'p2160' },
    { action: 'remove' },
    { action: 'remove', deleteFiles: true },
    { action: 'delete_files' },
  ];

  // The plan can refuse the key of a banned title like a key that does not exist, or it can leave the title out.
  it.each(ACTIONS)('does not show a banned title in the plan preview of $action $deleteFiles', async (request) => {
    const { api, ban, db } = await startFiles();
    await ban();
    const before = saved(db);
    for (const key of FILE_KEYS) {
      const answer = await api.post('/library/plans', { ...request, keys: [key, 'movie:102'] });
      if (answer.status === 200) {
        expect(answer.body.titles.map((row: { key: string }) => row.key)).toEqual(['movie:102']);
        for (const row of [...answer.body.files, ...answer.body.stays]) expect(row.titleKey).toBe('movie:102');
      } else expect(answer).toEqual({ status: 404, body: { error: 'not_found', key } });
    }
    expect(saved(db)).toEqual(before);
  });

  it('refuses or leaves out the season of a banned series in a removal preview', async () => {
    const { api, ban } = await startFiles();
    await ban();
    const answer = await api.post('/library/plans', { action: 'remove', season: 1, deleteFiles: true, keys: ['tv:201'] });
    if (answer.status === 200) expect(answer.body).toMatchObject({ titles: [], files: [] });
    else expect(answer).toEqual({ status: 404, body: { error: 'not_found', key: 'tv:201' } });
  });

  it.each(ACTIONS)('changes no banned title when a plan of before the ban applies $action $deleteFiles', async (request) => {
    const { api, ban, db, pipe } = await startFiles();
    // Each open title has a state that the action changes.
    if (request.action === 'resume') for (const title of Object.values(db.data.titles)) title.paused = true;
    const plan = await api.post('/library/plans', { ...request, keys: ['movie:101', 'tv:201', 'movie:102'] });
    expect(plan.status).toBe(200);
    await ban();
    const closed = () => {
      const data = saved(db);
      return {
        titles: FILE_KEYS.map((key) => data.titles[key]),
        files: Object.values(data.files).filter((file) => FILE_KEYS.includes(file.titleKey)),
        jobs: Object.values(data.jobs).filter((job) => FILE_KEYS.includes((job.payload as { key?: string } | null)?.key ?? '')),
      };
    };
    const before = closed();
    const answer = await api.post(`/library/plans/${plan.body.planId}/apply`);
    expect(closed()).toEqual(before);
    expect(existsSync(join(pipe.folders.movies, before.files[0]!.path))).toBe(true);
    expect(existsSync(join(pipe.folders.tv, before.files[1]!.path))).toBe(true);
    // A destructive plan can refuse as a whole, like a plan with a title that is gone.
    if (answer.status === 200) expect(answer.body.changed).toBe(1);
    else expect(answer).toMatchObject({ status: 409, body: { error: 'plan_changed' } });
  });

  it('leaves banned titles out of the rename overview and its total', async () => {
    const { api, db, ban } = await startFiles();
    const overview = () => api.post('/rename/overview', { movie: '{title} [{year}]', episode: '{title} S{season}E{episode}' });
    const before = await overview();
    expect(before.body.total).toBe(4);
    await ban();
    const hidden = await overview();
    await ban([]);
    expect(await overview()).toEqual(before);
    forget(db, FILE_KEYS);
    expect(hidden).toEqual(await overview());
    expect(hidden.body.total).toBe(2);
  });

  it.each(['Some.Film.2019.mkv', 'Some.Show.S01E01.mkv'])('leaves banned titles out of the results of the import source for %s', async (name) => {
    const results = [tmdbMovie(101, 'hi', 'Hindi Film'), tmdbMovie(105, 'hi', 'Hindi Extra'), tmdbMovie(102, 'en', 'Open Movie')].map((item) => ({ ...item, media_type: 'movie' }));
    const series = [tmdbShow(201, 'zh', 'Chinese Show'), tmdbShow(205, 'zh', 'Chinese Extra'), tmdbShow(202, '', 'Silent Show')].map((item) => ({ ...item, media_type: 'tv' }));
    const { api, ban, pipe } = await start({ '/search/multi': { results: [...results, ...series] } });
    write(join(pipe.dir, 'inbox'), name);
    const found = async () => {
      const res = await api.post('/import/source/detect', { path: join(pipe.dir, 'inbox') });
      expect(res.status).toBe(200);
      return res.body.folder.results.map((item: { mediaType: string; tmdbId: number }) => `${item.mediaType}:${item.tmdbId}`).sort();
    };
    expect(await found()).toHaveLength(6);
    await ban();
    expect(await found()).toEqual(['movie:102', 'tv:202']);
  });
});

type Rig = Awaited<ReturnType<typeof startFiles>>;
type Answer = { status: number; body: any };
type Route = {
  name: string;
  types?: ('movie' | 'tv')[];
  // The step that the user did before the ban, for a route that takes the result of that step.
  prepare?: (rig: Rig, key: string) => Promise<any>;
  // `key` is the key of the request. `ref` is the number of the title that the request takes its files from.
  call: (rig: Rig, key: string, ref: number, prepared: any) => Promise<Answer>;
};

const NAMES: Record<number, string> = { 101: 'Hindi.Film', 102: 'Open.Movie', 105: 'Hindi.Extra', 201: 'Chinese.Show', 202: 'Silent.Show', 205: 'Chinese.Extra' };

// The torrent of a movie, or of the second episode of a series.
const releaseOf = (ref: number) => (ref < 200 ? `${NAMES[ref]}.2019.1080p.WEB-DL-GRP` : `${NAMES[ref]}.S01E02.1080p.WEB-DL-GRP`);

async function upload({ api }: Rig, key: string, ref: number): Promise<Answer> {
  const name = releaseOf(ref);
  const res = await fetch(`${api.base}/library/${key}/torrent`, {
    method: 'POST',
    headers: { cookie: api.cookie, 'x-csrf-token': api.csrfToken, 'content-type': 'application/x-bittorrent' },
    body: new Uint8Array(makeTorrent(name, [`${name}.mkv`])),
  });
  return { status: res.status, body: await res.json() };
}

// A finished torrent that the user added to the client by hand.
function addDownload({ pipe }: Rig, name: string) {
  const hash = hashOf(name);
  pipe.qbit.torrents.set(hash, { hash, name, size: 1_000_000, progress: 1, state: 'uploading', category: '', tags: '', save_path: pipe.folders.downloads, content_path: join(pipe.folders.downloads, name), dlspeed: 0, eta: 0, num_seeds: 1, num_leechs: 0, added_on: 1 });
  return hash;
}

const inbox = (rig: Rig, ref: number) => {
  const folder = join(rig.pipe.dir, 'inbox', String(ref));
  write(folder, `${releaseOf(ref)}.mkv`, 'new video');
  return folder;
};

const mapping = (rig: Rig, ref: number) => ({ entries: [{ path: rig.db.data.files[`file-${ref}`]!.path, episodes: [{ season: 1, number: 2 }] }] });

const ROUTES: Route[] = [
  { name: 'GET /library/:key', call: ({ api }, key) => api.get(`/library/${key}`) },
  { name: 'PATCH /library/:key', call: ({ api }, key) => api.patch(`/library/${key}`, { paused: true }) },
  { name: 'DELETE /library/:key', call: ({ api }, key) => api.del(`/library/${key}`) },
  { name: 'POST /library/:key/refresh', call: ({ api }, key) => api.post(`/library/${key}/refresh`) },
  { name: 'POST /library/:key/rescan', call: ({ api }, key) => api.post(`/library/${key}/rescan`) },
  { name: 'GET /library/:key/episodes', types: ['tv'], call: ({ api }, key) => api.get(`/library/${key}/episodes?season=1`) },
  { name: 'PATCH /library/:key/seasons/:season', types: ['tv'], call: ({ api }, key) => api.patch(`/library/${key}/seasons/1`, { override: 'unmonitored' }) },
  { name: 'PATCH /library/:key/episodes/:season/:number', types: ['tv'], call: ({ api }, key) => api.patch(`/library/${key}/episodes/1/1`, { override: 'unmonitored' }) },
  { name: 'DELETE /library/:key/episodes/:season/:number', types: ['tv'], call: ({ api }, key) => api.del(`/library/${key}/episodes/1/1`) },
  { name: 'GET /library/:key/files', call: ({ api }, key) => api.get(`/library/${key}/files`) },
  { name: 'GET /library/:key/files/:fileId', call: ({ api }, key, ref) => api.get(`/library/${key}/files/file-${ref}`) },
  {
    name: 'GET /library/:key/files/:fileId/torrent',
    call: (rig, key, ref) => {
      const hash = addDownload(rig, `${NAMES[ref]}.Old.720p`);
      rig.db.data.files[`file-${ref}`]!.download = { clientId: 'client-1', hash, name: `${NAMES[ref]}.Old.720p`, file: 'old.mkv', external: true };
      return rig.api.get(`/library/${key}/files/file-${ref}/torrent`);
    },
  },
  { name: 'GET /library/:key/upgrades', call: ({ api }, key) => api.get(`/library/${key}/upgrades`) },
  {
    name: 'GET /library/:key/attach',
    call: (rig, key, ref) => {
      addDownload(rig, releaseOf(ref));
      // A download of the title itself. For a key that does not exist, it is the download of another title.
      const own = ref < 200 ? `movie:${ref}` : `tv:${ref}`;
      const id = ref < 200 ? own : `${own}:1x2`;
      rig.db.data.queue[id] = entryOf({ id, titleKey: own, ...(ref < 200 ? {} : { season: 1, number: 2 }), stage: 'downloading', attempt: 1, transferHash: addDownload(rig, `${NAMES[ref]}.Own`), clientId: 'client-1' });
      return rig.api.get(`/library/${key}/attach`);
    },
  },
  { name: 'POST /library/:key/attach', call: (rig, key, ref) => rig.api.post(`/library/${key}/attach`, { hash: addDownload(rig, releaseOf(ref)) }) },
  { name: 'POST /library/:key/torrent', call: upload },
  {
    name: 'POST /library/:key/torrent/apply',
    types: ['tv'],
    prepare: async (rig, key) => {
      const res = await upload(rig, key, Number(key.split(':')[1]));
      expect(res.status).toBe(200);
      return { hash: res.body.hash, version: res.body.version, files: res.body.files };
    },
    call: ({ api }, key, _ref, preview) => api.post(`/library/${key}/torrent/apply`, preview),
  },
  { name: 'POST /import/folder/preview', call: (rig, key, ref) => rig.api.post('/import/folder/preview', { titleKey: key, path: inbox(rig, ref) }) },
  { name: 'POST /import/folder', call: (rig, key, ref) => rig.api.post('/import/folder', { titleKey: key, path: inbox(rig, ref) }) },
  { name: 'POST /mapping/proposal', types: ['tv'], call: ({ api }, key) => api.post('/mapping/proposal', { titleKey: key }) },
  { name: 'POST /mapping/preview', types: ['tv'], call: (rig, key, ref) => rig.api.post('/mapping/preview', { titleKey: key, ...mapping(rig, ref) }) },
  {
    name: 'POST /mapping/apply',
    types: ['tv'],
    prepare: async (rig, key) => {
      const body = mapping(rig, Number(key.split(':')[1]));
      const res = await rig.api.post('/mapping/preview', { titleKey: key, ...body });
      expect(res.status).toBe(200);
      return { ...body, version: res.body.version };
    },
    call: ({ api }, key, _ref, body) => api.post('/mapping/apply', { titleKey: key, ...body }),
  },
  { name: 'POST /rename/preview', call: ({ api }, key) => api.post('/rename/preview', { titleKey: key }) },
  { name: 'POST /rename/apply', call: ({ api }, key) => api.post('/rename/apply', { titleKey: key }) },
  { name: 'POST /queue/search', call: ({ api }, key) => api.post('/queue/search', { titleKey: key }) },
];

const CASES = ROUTES.flatMap((route) => (route.types ?? ['movie', 'tv']).map((mediaType) => ({ route, mediaType, name: route.name })));

describe('the routes of one title', () => {
  it.each(CASES)('answers $name of a banned $mediaType like a title that does not exist, and changes nothing', async ({ route, mediaType }) => {
    const rig = await startFiles();
    const { db, pipe, ban } = rig;
    const [banned, open] = mediaType === 'movie' ? [101, 102] : [201, 202];
    const key = (id: number) => `${mediaType}:${id}`;
    const prepared = await route.prepare?.(rig, key(banned));
    await ban();

    // The request for the unknown key runs first, because it must change nothing too. A first run makes the downloads
    // and the folders that the request names.
    const unknown = await route.call(rig, key(999), banned, prepared);
    const before = { data: saved(db), movies: tree(pipe.folders.movies), tv: tree(pipe.folders.tv), writes: clientWrites(pipe.qbit).length };
    expect(await route.call(rig, key(banned), banned, prepared)).toEqual(unknown);
    expect({ data: saved(db), movies: tree(pipe.folders.movies), tv: tree(pipe.folders.tv), writes: clientWrites(pipe.qbit).length }).toEqual(before);
    expect(pipe.tracker.state.searches).toEqual([]);

    // The open title answers as before.
    const control = await route.call(rig, key(open), open, await route.prepare?.(rig, key(open)));
    expect(control, JSON.stringify(control)).not.toEqual(unknown);
    expect(control.status).not.toBe(404);
  });

  it.each(CASES)('answers $name of a $mediaType again when the ban goes', async ({ route, mediaType }) => {
    const rig = await startFiles();
    const banned = mediaType === 'movie' ? 101 : 201;
    const key = `${mediaType}:${banned}`;
    const prepared = await route.prepare?.(rig, key);
    await rig.ban();
    await route.call(rig, key, banned, prepared);
    await rig.ban([]);
    const answer = await route.call(rig, key, banned, prepared);
    expect(answer.status, JSON.stringify(answer)).not.toBe(404);
  });

  // A banned title that is not in the library. The attach and the upload would add it.
  const OUTSIDE = ['POST /library/:key/attach', 'POST /library/:key/torrent', 'POST /library/:key/torrent/apply'];
  const OUTSIDE_CASES = ROUTES.filter(({ name }) => OUTSIDE.includes(name)).flatMap((route) => (route.types ?? ['movie', 'tv']).map((mediaType) => ({ route, mediaType, name: route.name })));

  it.each(OUTSIDE_CASES)('answers $name of a banned $mediaType outside the library like a title that does not exist', async ({ route, mediaType }) => {
    const rig = await startFiles();
    const { db, pipe, ban } = rig;
    const banned = mediaType === 'movie' ? 105 : 205;
    const key = `${mediaType}:${banned}`;
    const prepared = await route.prepare?.(rig, key);
    await ban();
    const unknown = await route.call(rig, `${mediaType}:999`, banned, prepared);
    const before = { data: saved(db), writes: clientWrites(pipe.qbit).length };
    expect(await route.call(rig, key, banned, prepared)).toEqual(unknown);
    expect({ data: saved(db), writes: clientWrites(pipe.qbit).length }).toEqual(before);
    expect(db.data.titles[key]).toBeUndefined();
  });
});

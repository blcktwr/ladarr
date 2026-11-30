import type { QueueActionName } from '@ladarr/shared/enums';
import { afterEach, describe, expect, it } from 'vitest';
import { reasonOfEntry, stageOf } from '../../src/library/downloads/queue.ts';
import type { Db, QueueEntry } from '../../src/types.ts';
import { addTitles, BANNED, clientWrites, film, forget, saved, show, stable } from '../helpers/test-banned.ts';
import { episode } from '../helpers/test-fixtures.ts';
import { hashOf, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { move } from '../helpers/test-queue.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>> | undefined;
afterEach(async () => {
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
});

async function open() {
  pipe = await startPipeline();
  api = await pipe.api({ indexers: pipe.indexers });
  const ban = async (bannedLanguages = BANNED) => expect((await api!.patch('/settings', { bannedLanguages })).status).toBe(200);
  return { pipe, api, db: pipe.db, queue: pipe.queue, ban };
}

const MOVIE = 'Hindi.Film.2019.1080p.BluRay-GRP';
const OPEN_MOVIE = 'Open.Film.2019.1080p.BluRay-GRP';
const BANNED_KEYS = ['movie:101', 'movie:103', 'movie:105', 'tv:201', 'tv:203'];

// A queue with banned and open titles in each kind of row. Each banned title comes first. At the end the worker and
// the poller do not run, so only a request changes the data.
async function startQueue() {
  const rig = await open();
  const { db, queue } = rig;
  const { pipe } = rig;
  addTitles(
    db,
    film(101, 'hi', 'Hindi Film'),
    film(102, 'en', 'Open Film'),
    // The third episode has not aired, so it has no target.
    show(201, 'zh', 'Chinese Show', { episodes: [1, 2, 3].map((number) => episode(1, number, number === 3 ? '2999-01-01' : '2020-01-01')) }),
    show(202, '', 'Silent Show', { episodes: [1, 2, 3].map((number) => episode(1, number, number === 3 ? '2999-01-01' : '2020-01-01')) }),
  );
  const items = [
    { title: MOVIE, size: 100 * 120 * MIB },
    { title: OPEN_MOVIE, size: 100 * 120 * MIB },
    // No profile takes these releases, so the searches of the series keep them as rejected releases.
    { title: 'Chinese.Show.S01.480p.WEB-DL-GRP', size: 2 * 30 * 45 * MIB, files: ['Chinese.Show.S01E01.mkv', 'Chinese.Show.S01E02.mkv'] },
    { title: 'Silent.Show.S01.480p.WEB-DL-GRP', size: 2 * 30 * 45 * MIB, files: ['Silent.Show.S01E01.mkv', 'Silent.Show.S01E02.mkv'] },
  ];
  pipe.tracker.state.answer = (url) => {
    const wanted = (url.searchParams.get('q') ?? '').toLowerCase().split(' ').slice(0, 2).join('.');
    return items.filter((item) => item.title.toLowerCase().startsWith(wanted));
  };
  const movies = ['movie:101', 'movie:102'].flatMap((key) => pipe.finder.requestSearch(key));
  const episodes = ['tv:201', 'tv:202'].flatMap((key) => pipe.finder.requestSearch(key));
  await until(() => movies.every((entry) => stageOf(entry) === 'downloading') && episodes.every((entry) => reasonOfEntry(entry)?.code === 'all_rejected'));
  pipe.qbit.progress(hashOf(MOVIE), 0.4);
  pipe.qbit.progress(hashOf(OPEN_MOVIE), 0.6);
  await pipe.worker.pause();
  await pipe.poller.pause();
  await pipe.poller.tick();

  // Movies that finished.
  addTitles(db, film(103, 'hi', 'Hindi Classic Film'), film(104, '', 'Open Classic Film'));
  for (const key of ['movie:103', 'movie:104']) {
    const entry = queue.ensure(key, null, null);
    queue.request(entry, 'test');
    queue.complete(entry, 'imported');
  }
  // Series whose first search waits for their episodes.
  for (const [id, language, name] of [[203, 'zh', 'Chinese Pending Show'], [204, 'en', 'Open Pending Show']] as const) {
    addTitles(db, show(id, language, name, { episodes: [], episodesLoadedAt: null }));
    pipe.worker.enqueue({ type: 'queue.initial', payload: { key: `tv:${id}` }, dedupeKey: `initial:tv:${id}` });
  }
  // Searches and other jobs that wait.
  addTitles(db, film(105, 'hi', 'Hindi Late Film'), film(106, 'en', 'Open Late Film'));
  for (const key of ['movie:105', 'movie:106']) pipe.finder.requestSearch(key);
  for (const [movieKey, episodeId] of [['movie:101', 'tv:201:1x1'], ['movie:102', 'tv:202:1x1']] as const) {
    const hash = db.data.queue[movieKey]!.transferHash!;
    pipe.worker.enqueue({ type: 'import.run', payload: { hash }, dedupeKey: `import:${hash}` });
    pipe.worker.enqueue({ type: 'queue.grab', payload: { entryIds: [episodeId] } });
    pipe.worker.enqueue({ type: 'queue.send', payload: { entryIds: [movieKey] } });
    queue.setPriority(queue.get(episodeId)!, true);
  }
  return rig;
}

describe('the queue lists', () => {
  it.each([
    '/queue', '/queue?stage=downloading', '/queue?stage=stuck', '/queue?stage=searching', '/queue?stage=queued',
    '/queue?type=movie', '/queue?type=tv', '/queue?q=film', '/queue?q=show', '/queue?priority=1', '/queue?cleared=1',
    '/queue?limit=1', '/queue?limit=2&offset=1', '/queue?limit=1&offset=3',
    '/queue/summary', '/queue/recent', '/queue/recent?limit=1', '/queue/recent?limit=1&offset=1', '/queue/jobs',
  ])('answers %s as if it did not know the banned titles, and shows them again', async (path) => {
    const { api, db, ban, pipe } = await startQueue();
    const read = async () => stable(await api.get(path));
    const before = await read();
    await ban();
    const hidden = await read();
    await ban([]);
    expect(await read()).toEqual(before);
    await ban();
    forget(db, BANNED_KEYS);
    // The poller drops the transfers that no target has.
    await pipe.poller.tick();
    expect(hidden).toEqual(await read());
  });

  it('counts the targets, the rows, and the transfers of the open titles only', async () => {
    const { api, ban } = await startQueue();
    await ban();
    const page = (await api.get('/queue')).body;
    expect(page.total).toBe(4);
    expect(page.items.map((row: { titleKey: string }) => row.titleKey).sort()).toEqual(['movie:102', 'movie:106', 'tv:202', 'tv:204']);
    expect((await api.get('/queue/summary')).body).toMatchObject({ targets: 5, activeTransfers: 1, downloadRate: 1_000_000, recentCompletions: 1, stopped: 0, counts: { downloading: 1, queued: 2 } });
    expect((await api.get('/queue/recent')).body).toMatchObject({ total: 1, items: [{ titleKey: 'movie:104' }] });
    expect(JSON.stringify((await api.get('/queue/jobs')).body)).not.toMatch(/Hindi|Chinese|movie:10[135]|tv:20[13]/);
  });

  it.each(['queue.initial', 'queue.search', 'queue.grab', 'queue.send', 'import.run'])('does not name a running %s job of a banned title as the current job', async (type) => {
    const { api, db, ban } = await startQueue();
    const jobs = Object.values(db.data.jobs).filter((job) => job.type === type);
    // The first job of each type belongs to a banned title.
    const [banned] = jobs.sort((a, b) => a.seq - b.seq);
    banned!.state = 'running';
    expect((await api.get('/queue/summary')).body.currentJob).toMatchObject({ type });
    await ban();
    expect((await api.get('/queue/summary')).body.currentJob).toBeNull();
    jobs[1]!.state = 'running';
    expect((await api.get('/queue/summary')).body.currentJob).toMatchObject({ type });
  });
});

type Answer = { status: number; body: any };
type Call = (id: string, prepared: any) => Promise<Answer>;

// A finished torrent that the user added to the client by hand.
function addDownload(name: string) {
  const hash = hashOf(name);
  pipe!.qbit.torrents.set(hash, { hash, name, size: 1_000_000, progress: 1, state: 'uploading', category: '', tags: '', save_path: pipe!.folders.downloads, content_path: `${pipe!.folders.downloads}/${name}`, dlspeed: 0, eta: 0, num_seeds: 1, num_leechs: 0, added_on: 1 });
  return hash;
}
const FREE = 'Free.Torrent.S01E03.1080p.WEB-DL-GRP';
const FILE = `${FREE}/${FREE}.mkv`;

// The first rejected release of a target, as the page of the queue names it.
const rejected = async (id: string) => {
  const { indexerId, guid } = (await api!.get(`/queue/entries/${id}`)).body.entry.search.rejected[0];
  return { indexerId, guid };
};
const query = (values: Record<string, unknown>) => new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)])).toString();

const MOVIE_IDS = { banned: 'movie:101', unknown: 'movie:999', open: 'movie:102' };
const EPISODE_IDS = { banned: 'tv:201:1x1', unknown: 'tv:999:1x1', open: 'tv:202:1x1' };
// An episode of the catalog without a target.
const CATALOG_IDS = { banned: 'tv:201:1x3', unknown: 'tv:999:1x3', open: 'tv:202:1x3' };

const ENTRY_ROUTES: { name: string; ids: typeof MOVIE_IDS; prepare?: (id: string) => Promise<unknown>; call: Call }[] = [
  { name: 'GET /queue/entries/:id of a movie', ids: MOVIE_IDS, call: (id) => api!.get(`/queue/entries/${id}`) },
  { name: 'GET /queue/entries/:id of an episode', ids: EPISODE_IDS, call: (id) => api!.get(`/queue/entries/${id}`) },
  { name: 'GET /queue/entries/:id/client', ids: MOVIE_IDS, call: (id) => api!.get(`/queue/entries/${id}/client`) },
  { name: 'GET /queue/entries/:id/external', ids: EPISODE_IDS, call: (id) => api!.get(`/queue/entries/${id}/external`) },
  { name: 'GET /queue/entries/:id/files', ids: MOVIE_IDS, call: (id) => api!.get(`/queue/entries/${id}/files?source=library`) },
  { name: 'GET /queue/entries/:id/files of a catalog episode', ids: CATALOG_IDS, call: (id) => api!.get(`/queue/entries/${id}/files?source=download&hash=${addDownload(FREE)}`) },
  { name: 'GET /queue/entries/:id/torrent', ids: MOVIE_IDS, call: (id) => api!.get(`/queue/entries/${id}/torrent`) },
  { name: 'GET /queue/entries/:id/releases/torrent', ids: EPISODE_IDS, prepare: rejected, call: (id, release) => api!.get(`/queue/entries/${id}/releases/torrent?${query(release)}`) },
  { name: 'POST /queue/entries/:id/releases/grab', ids: EPISODE_IDS, prepare: rejected, call: (id, release) => api!.post(`/queue/entries/${id}/releases/grab`, release) },
  {
    name: 'POST /queue/entries/:id/releases/map',
    ids: EPISODE_IDS,
    prepare: rejected,
    call: (id, release) => api!.post(`/queue/entries/${id}/releases/map`, { torrents: [{ ...release, files: [{ file: id.startsWith('tv:202') ? 'Silent.Show.S01E01.mkv' : 'Chinese.Show.S01E01.mkv', ids: [id] }] }] }),
  },
  { name: 'POST /queue/entries/:id/match', ids: MOVIE_IDS, call: (id) => api!.post(`/queue/entries/${id}/match`, { file: 'film.mkv', source: 'library', preview: true }) },
  { name: 'POST /queue/entries/:id/match of a catalog episode', ids: CATALOG_IDS, call: (id) => api!.post(`/queue/entries/${id}/match`, { file: FILE, source: 'download', hash: addDownload(FREE), preview: true }) },
  { name: 'POST /queue/entries/:id/attach', ids: EPISODE_IDS, call: (id) => api!.post(`/queue/entries/${id}/attach`, { hash: addDownload(FREE), preview: true }) },
];

describe('the queue entries of a banned title', () => {
  it.each(ENTRY_ROUTES)('answers $name like an unknown entry, and changes nothing', async ({ ids, prepare, call }) => {
    const { db, ban, pipe } = await startQueue();
    const prepared = await prepare?.(ids.banned);
    const control = await prepare?.(ids.open);
    await ban();
    // The request for the unknown entry runs first. It also adds the download that the request names.
    const unknown = await call(ids.unknown, prepared);
    expect(unknown.status).toBe(404);
    const outside = () => ({ data: saved(db), writes: clientWrites(pipe.qbit).length, searches: pipe.tracker.state.searches.length, downloads: pipe.tracker.state.downloads.length });
    const before = outside();
    expect(await call(ids.banned, prepared)).toEqual(unknown);
    expect(outside()).toEqual(before);
    const answer = await call(ids.open, control);
    expect(answer.status, JSON.stringify(answer)).not.toBe(404);
  });

  it.each(['', '?season=1', '?mapping=true', '?season=1&mapping=true', '?mapping=rejected', '?cleared=1'])('answers the queue group%s of a banned series like the group of an unknown one', async (rest) => {
    const { api, ban } = await startQueue();
    await ban();
    const unknown = await api.get(`/queue/groups/tv:999${rest}`);
    expect(await api.get(`/queue/groups/tv:201${rest}`)).toEqual(unknown);
    expect((await api.get(`/queue/groups/tv:202${rest}`)).body.items.length).toBeGreaterThan(0);
  });

  it('shows the group and the entries again when the ban goes', async () => {
    const { api, ban } = await startQueue();
    const read = async () => stable([await api.get('/queue/groups/tv:201'), await api.get('/queue/entries/movie:101')]);
    const before = await read();
    await ban();
    await read();
    await ban([]);
    expect(await read()).toEqual(before);
  });
});

// Makes the target of one title ready for an action: the first episode of a series.
async function seed(action: QueueActionName, key: string) {
  const { db, queue, qbit } = pipe!;
  const entry = queue.ensure(key, 1, 1);
  queue.request(entry, 'test');
  const name = `${db.data.titles[key]!.meta.title.replaceAll(' ', '.')}.S01E01.1080p.WEB-DL-GRP`;
  const withTorrent = (state = 'downloading') => {
    const hash = addDownload(name);
    Object.assign(qbit.torrents.get(hash)!, { state, progress: 0.5 });
    Object.assign(entry, { transferHash: hash, clientId: 'client-1' });
    db.data.sentTorrents[hash] = 1;
    return hash;
  };
  const withRelease = () => {
    entry.release = { guid: name, indexerId: 1, indexerName: 'Tracker', title: name, sizeBytes: 1, infoHash: null, link: 'http://127.0.0.1:1/release', magnet: null, kind: 'single', seeders: 1, manual: false };
  };
  const stop = (stage: string, code: string) => move(queue, entry, { stage, reason: { code } }, 'test');
  const prepare: Record<QueueActionName, () => unknown> = {
    pause: () => (withTorrent(), move(queue, entry, { stage: 'downloading' }, 'test')),
    resume: () => (withTorrent('stoppedDL'), move(queue, entry, { stage: 'downloading' }, 'test'), queue.pause(entry, 'test')),
    retry: () => stop('searching', 'no_results'),
    priority: () => {},
    unpriority: () => queue.setPriority(entry, true),
    remove_torrent: () => (withTorrent(), move(queue, entry, { stage: 'available' }, 'test')),
    replace: () => (withTorrent(), stop('importing', 'destination_exists')),
    retry_import: () => (withTorrent(), stop('importing', 'disk_full')),
    retry_fetch: () => (withRelease(), stop('fetching', 'indexer_unreachable')),
    retry_send: () => (withRelease(), stop('sending', 'client_rejected')),
    check_download: () => (withTorrent(), stop('downloading', 'torrent_missing')),
    apply_numbering: () => stop('searching', 'no_results'),
    search_other_seasons: () => stop('downloading', 'pack_partial'),
  };
  prepare[action]();
  return entry;
}

// Everything that belongs to one title in the queue.
function stateOf(db: Db, key: string) {
  const entries = Object.values(db.data.queue).filter((entry) => entry.titleKey === key);
  const ids = new Set(entries.map((entry) => entry.id));
  const hashes = new Set(entries.map((entry) => entry.transferHash).filter(Boolean));
  return structuredClone({
    entries,
    items: Object.values(db.data.queueItems).filter((item) => item.titleKey === key),
    jobs: Object.values(db.data.jobs).filter((job) => {
      const payload = (job.payload ?? {}) as { titleKey?: string; entryIds?: string[]; hash?: string };
      return payload.titleKey === key || payload.entryIds?.some((id) => ids.has(id)) || hashes.has(payload.hash ?? '');
    }),
    torrents: [...pipe!.qbit.torrents.values()].filter((torrent) => hashes.has(torrent.hash)),
  });
}

async function startActions() {
  const rig = await open();
  await rig.pipe.worker.pause();
  await rig.pipe.poller.pause();
  addTitles(rig.db, show(201, 'zh', 'Chinese Show'), show(202, '', 'Silent Show'));
  return rig;
}

const ACTIONS: QueueActionName[] = ['pause', 'resume', 'retry', 'priority', 'unpriority', 'remove_torrent', 'replace', 'retry_import', 'retry_fetch', 'retry_send', 'check_download', 'apply_numbering'];

// The preview of an action gives the version that its apply needs.
async function act(body: Record<string, unknown>) {
  const preview = await api!.post('/queue/actions', { ...body, preview: true });
  const answer = await api!.post('/queue/actions', { ...body, ...(preview.body.version ? { version: preview.body.version } : {}) });
  return { preview, answer };
}

describe('queue actions and banned titles', () => {
  it.each(ACTIONS)('changes no banned entry with the action %s on a list of entries', async (action) => {
    const { db, ban } = await startActions();
    const ids = [(await seed(action, 'tv:201')).id, (await seed(action, 'tv:202')).id];
    await ban();
    const closed = stateOf(db, 'tv:201');
    const control = stateOf(db, 'tv:202');
    const { preview, answer } = await act({ action, ids });
    expect(stateOf(db, 'tv:201')).toEqual(closed);
    expect(JSON.stringify([preview.body, answer.body])).not.toMatch(/tv:201|Chinese/);
    // The action works on the open entry of the same request.
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.affected.map((entry: QueueEntry) => entry.id)).toEqual(['tv:202:1x1']);
    expect(stateOf(db, 'tv:202')).not.toEqual(control);
  });

  const SELECTIONS = [
    { name: 'its entry', body: (id: number) => ({ ids: [`tv:${id}:1x1`] }) },
    { name: 'its group', body: (id: number) => ({ group: { titleKey: `tv:${id}` } }) },
    { name: 'its season', body: (id: number) => ({ group: { titleKey: `tv:${id}`, season: 1 } }) },
  ];
  const CASES = [...ACTIONS, 'search_other_seasons' as const].flatMap((action) =>
    SELECTIONS.filter(({ name }) => action !== 'search_other_seasons' || name === 'its season').map((selection) => ({ action, ...selection })));

  it.each(CASES)('answers the action $action on $name of a banned series like on an unknown one', async ({ action, body }) => {
    const { api, db, ban } = await startActions();
    await seed(action, 'tv:201');
    // A saved map lets the search of the other seasons start.
    if (action === 'search_other_seasons') db.data.titles['tv:201']!.numbering = { revision: 1, ranges: [{ season: 1, from: 1, to: 2, releaseSeason: 2, releaseFrom: 1 }] };
    await ban();
    const before = stateOf(db, 'tv:201');
    // The ID of a preview version holds the selection, and the selection of both requests is empty.
    const run = async (id: number) => {
      const { preview, answer } = await act({ action, ...body(id) });
      return { preview, answer };
    };
    const unknown = await run(999);
    expect(await run(201)).toEqual(unknown);
    expect(stateOf(db, 'tv:201')).toEqual(before);
  });
});

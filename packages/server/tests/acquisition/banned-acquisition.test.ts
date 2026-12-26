import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebhooks } from '../../src/core/webhook.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import type { Handler, Job, QueueEntry, ReleaseRef, Title } from '../../src/types.ts';
import { addTitles, BANNED, catalogTmdb, clientWrites, film, show } from '../helpers/test-banned.ts';
import { episode } from '../helpers/test-fixtures.ts';
import { hashOf, makeTorrent, MIB, startPipeline, until, type FakeItem } from '../helpers/test-pipeline.ts';
import { description, probeData } from '../helpers/test-upgrade.ts';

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

// A test runs whole downloads, and the send of the server reads the client with pauses of a second.
vi.setConfig({ testTimeout: 30_000 });

// The handlers of the server that these tests run in the worker. The periodic ones run only when a test calls them.
const WORKER_JOBS = ['queue.initial', 'queue.search', 'queue.grab', 'queue.send', 'queue.retry', 'library.search', 'library.scan', 'library.verify', 'import.local', 'metadata.refresh', 'webhook.deliver'];

// The movies 101 and the series 201 are banned. The movie 102 and the series 202 are open: they are the controls.
const BANNED_KEYS = ['movie:101', 'tv:201'];
const OPEN_KEYS = ['movie:102', 'tv:202'];
const KEYS = [...BANNED_KEYS, ...OPEN_KEYS];
// The names are the names that the fake TMDB gives to these titles.
const NAMES: Record<string, string> = { 'movie:101': 'Hindi Film', 'movie:102': 'Open Movie', 'tv:201': 'Chinese Show', 'tv:202': 'Silent Show' };

const dotted = (key: string) => NAMES[key]!.replaceAll(' ', '.');
const releaseOf = (key: string) => (key.startsWith('movie') ? `${dotted(key)}.2019.1080p.BluRay-GRP` : `${dotted(key)}.S01.1080p.WEB-DL-GRP`);
const filesOf = (key: string) => (key.startsWith('movie') ? [`${releaseOf(key)}.mkv`] : [1, 2].map((number) => `${dotted(key)}.S01E0${number}.mkv`));
const itemOf = (key: string): FakeItem => ({ title: releaseOf(key), size: (key.startsWith('movie') ? 100 * 120 : 2 * 60 * 45) * MIB, files: filesOf(key) });
const hash = (key: string) => hashOf(releaseOf(key), filesOf(key));

const titleOf = (key: string): Title => {
  const id = Number(key.split(':')[1]);
  const language = { 101: 'hi', 102: 'en', 201: 'zh', 202: '' }[id]!;
  return id < 200 ? film(id, language, NAMES[key]!) : show(id, language, NAMES[key]!);
};

async function start({ keys = KEYS, onAcquisition, fileProbe }: { keys?: string[] } & Pick<NonNullable<Parameters<typeof startPipeline>[0]>, 'onAcquisition' | 'fileProbe'> = {}) {
  let jobs!: Record<string, Handler>;
  let webhooks: ReturnType<typeof createWebhooks> | undefined;
  const { tmdb } = catalogTmdb();
  pipe = await startPipeline({
    onAcquisition,
    fileProbe,
    onState: (entry, before) => webhooks?.onState(entry, before),
    handlers: ({ events, queue, finder, indexers, clients, importStatus, enqueue }) => {
      jobs = jobHandlers({ backupDir: '', events, save: async () => {}, tmdb, enqueue, clients, queue, finder, indexers, importStatus });
      return Object.fromEntries(WORKER_JOBS.map((type) => [type, jobs[type]!]));
    },
  });
  webhooks = createWebhooks({ enqueue: (input) => pipe!.worker.enqueue(input) });
  api = await pipe.api({ tmdb });
  const { db, queue, finder, worker } = pipe;
  addTitles(db, ...keys.map(titleOf));
  const items = KEYS.map(itemOf);
  pipe.tracker.state.items = items;
  // A search names a title, and gets its releases. A feed read names none, and gets every release.
  pipe.tracker.state.answer = (url) => {
    const wanted = (url.searchParams.get('q') ?? '').toLowerCase().split(' ').slice(0, 2).join('.');
    return pipe!.tracker.state.items.filter((item) => item.title.toLowerCase().startsWith(wanted));
  };
  const ban = async (bannedLanguages = BANNED) => expect((await api!.patch('/settings', { bannedLanguages })).status).toBe(200);
  // A periodic job of the server.
  const run = async (type: 'queue.rss' | 'queue.sweep' | 'library.verify.sweep') => {
    await jobs[type]!.run({ type, payload: null, attempts: 1 } as unknown as Job, { signal: AbortSignal.timeout(5_000) });
  };
  return { pipe, api, db, queue, finder, worker, ban, run };
}

type Rig = Awaited<ReturnType<typeof start>>;

const entriesOf = (key: string) => Object.values(pipe!.db.data.queue).filter((entry) => entry.titleKey === key);
const downloading = (...keys: string[]) => keys.every((key) => entriesOf(key).length > 0 && entriesOf(key).every((entry) => stageOf(entry) === 'downloading'));
const available = (...keys: string[]) => keys.every((key) => entriesOf(key).length > 0 && entriesOf(key).every((entry) => stageOf(entry) === 'available'));
const added = () => pipe!.acquisition.flatMap((event) => (event.type === 'add' ? [event.hash] : []));
const searchesFor = (key: string) => pipe!.tracker.state.searches.filter((url) => (url.searchParams.get('q') ?? '').startsWith(NAMES[key]!));
// Time for the work that must not happen.
const quiet = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));

// No search, no read of a torrent, and no send for a banned title.
function expectNothingNew() {
  for (const key of BANNED_KEYS) {
    expect(searchesFor(key).map(String), key).toEqual([]);
    expect(pipe!.tracker.state.downloads.filter((name) => name.startsWith(dotted(key))), key).toEqual([]);
    expect(added(), key).not.toContain(hash(key));
  }
}

// The ban goes, and the periodic sweep brings the work back.
async function expectWorkAgain({ ban, run }: Rig, keys = BANNED_KEYS) {
  await ban([]);
  await run('queue.sweep');
  await until(() => downloading(...keys));
  for (const key of keys) expect(added()).toContain(hash(key));
}

describe('the feed and the sweep', () => {
  it('grabs nothing for a banned title from the feed of the indexer', async () => {
    const rig = await start();
    await rig.ban();
    await rig.run('queue.rss');
    await until(() => downloading(...OPEN_KEYS));
    await quiet();
    expectNothingNew();
    await rig.ban([]);
    // The RSS interval of the indexer passed.
    for (const indexer of Object.values(rig.db.data.indexers)) delete indexer.rssAt;
    await rig.run('queue.rss');
    await until(() => downloading(...BANNED_KEYS));
  });

  it('does not read the feed when every wanted title is banned', async () => {
    const rig = await start({ keys: BANNED_KEYS });
    await rig.ban();
    await rig.run('queue.rss');
    await quiet();
    expect(rig.pipe.tracker.state.searches).toEqual([]);
    expect(added()).toEqual([]);
    await rig.ban([]);
    await rig.run('queue.rss');
    await until(() => downloading(...BANNED_KEYS));
  });

  const WAITING: { name: string; arrange: (rig: Rig) => Promise<void> }[] = [
    { name: 'a title with no target', arrange: async () => {} },
    {
      name: 'a target that lost its search job',
      arrange: async ({ worker, finder, db }) => {
        await worker.pause();
        for (const key of KEYS) finder.requestSearch(key);
        db.data.jobs = {};
        worker.resume();
      },
    },
    {
      name: 'a target that waits for its next search',
      arrange: async ({ pipe, finder, db }) => {
        const { items } = pipe.tracker.state;
        pipe.tracker.state.items = [];
        for (const key of KEYS) finder.requestSearch(key);
        await until(() => KEYS.every((key) => entriesOf(key).every((entry) => entry.state.kind === 'waiting')));
        pipe.tracker.state.items = items;
        pipe.tracker.state.searches.length = 0;
        // The answers of the first search are old.
        finder.clearCache();
        // The time of the next search has come, and the job is gone.
        db.data.jobs = {};
        for (const item of Object.values(db.data.queueItems)) item.nextAt = Date.now() - 1;
      },
    },
  ];

  it.each(WAITING)('starts no search in the sweep for $name of a banned title', async ({ arrange }) => {
    const rig = await start();
    await arrange(rig);
    await rig.ban();
    await rig.run('queue.sweep');
    await until(() => downloading(...OPEN_KEYS));
    await quiet();
    expectNothingNew();
    await expectWorkAgain(rig);
  });
});

// Puts a target in the queue that holds a release, in the given phase of its queue item.
function withRelease({ queue, pipe }: Rig, key: string) {
  const movie = key.startsWith('movie');
  const entry = queue.ensure(key, movie ? null : 1, movie ? null : 1);
  queue.request(entry, 'test');
  const name = releaseOf(key);
  const release: ReleaseRef = { guid: name, indexerId: 1, indexerName: 'Tracker', title: name, sizeBytes: itemOf(key).size, infoHash: null, link: `http://127.0.0.1:${pipe.tracker.port}/1/download?file=${name}`, magnet: null, kind: movie ? 'single' : 'pack', seeders: 20, manual: false };
  entry.release = release;
  return entry;
}

// A movie torrent that the user uploads for a title.
async function upload({ api }: Rig, key: string) {
  const res = await fetch(`${api.base}/library/${key}/torrent`, {
    method: 'POST',
    headers: { cookie: api.cookie, 'x-csrf-token': api.csrfToken, 'content-type': 'application/x-bittorrent' },
    body: new Uint8Array(makeTorrent(releaseOf(key), filesOf(key))),
  });
  expect(res.status).toBe(200);
}

describe('jobs that waited before the ban', () => {
  const JOBS: { name: string; keys?: string[]; arrange: (rig: Rig) => Promise<void> | void }[] = [
    { name: 'a search', arrange: ({ finder }) => KEYS.forEach((key) => finder.requestSearch(key)) },
    { name: 'a first search after an add', arrange: ({ worker }) => KEYS.forEach((key) => worker.enqueue({ type: 'queue.initial', payload: { key }, dedupeKey: `initial:${key}` })) },
    { name: 'a bulk search', arrange: ({ worker }) => void worker.enqueue({ type: 'library.search', payload: { planId: 'plan', keys: KEYS, offset: 0 } }) },
    {
      name: 'a grab',
      arrange: (rig) => {
        for (const key of KEYS) {
          const entry = withRelease(rig, key);
          const item = rig.queue.itemFor(entry)!;
          rig.queue.transitionItem(item, { kind: 'searching' });
          rig.queue.transitionItem(item, { kind: 'fetching' });
          rig.queue.enter(entry, 'searching', 'test');
          rig.queue.enter(entry, 'fetching', 'test');
          rig.worker.enqueue({ type: 'queue.grab', payload: { entryIds: [entry.id] } });
        }
      },
    },
    {
      name: 'a retry',
      arrange: (rig) => {
        for (const key of KEYS) {
          const entry = withRelease(rig, key);
          rig.worker.enqueue({ type: 'queue.retry', payload: { entryIds: [entry.id] } });
        }
      },
    },
  ];

  it.each(JOBS)('gets nothing new for a banned title from $name', async ({ arrange }) => {
    const rig = await start();
    await rig.worker.pause();
    await arrange(rig);
    await rig.ban();
    rig.worker.resume();
    // The grab and the retry of one episode download the whole season of the open series, or that episode alone.
    await until(() => OPEN_KEYS.every((key) => entriesOf(key).some((entry) => stageOf(entry) === 'downloading') && added().includes(hash(key))));
    await quiet();
    expectNothingNew();
    for (const key of BANNED_KEYS) expect(entriesOf(key).filter((entry) => entry.transferHash && stageOf(entry) === 'downloading')).toEqual([]);

    await rig.ban([]);
    await rig.run('queue.sweep');
    await until(() => BANNED_KEYS.every((key) => added().includes(hash(key))));
  });

  // The torrent is read already, and the send waits for a download client.
  async function waitingSend() {
    const rig = await start();
    rig.db.data.downloadClients[0]!.enabled = false;
    for (const key of KEYS) rig.finder.requestSearch(key);
    await until(() => KEYS.every((key) => Object.values(rig.db.data.queueItems).some((item) => item.titleKey === key && item.selected[hash(key)])) &&
      Object.values(rig.db.data.jobs).filter((job) => job.type === 'queue.send').length === KEYS.length);
    rig.pipe.tracker.state.searches.length = 0;
    rig.pipe.tracker.state.downloads.length = 0;
    return rig;
  }

  it('does not send the release of a banned title from a send that waited', async () => {
    const rig = await waitingSend();
    await rig.ban();
    rig.db.data.downloadClients[0]!.enabled = true;
    await until(() => downloading(...OPEN_KEYS));
    await quiet(2_500);
    expectNothingNew();
    await expectWorkAgain(rig);
  });

  async function waitingUpload() {
    const rig = await start({ keys: ['movie:101', 'movie:102'] });
    await rig.worker.pause();
    for (const key of ['movie:101', 'movie:102']) await upload(rig, key);
    return rig;
  }

  it('does not send the uploaded torrent of a banned title from a send that waited', async () => {
    const rig = await waitingUpload();
    await rig.ban();
    rig.worker.resume();
    await until(() => downloading('movie:102'));
    await quiet(2_500);
    expect(added()).toEqual([hash('movie:102')]);
    expect(searchesFor('movie:101')).toEqual([]);
  });

  it('sends the uploaded torrent of a title when the ban goes', async () => {
    const rig = await waitingUpload();
    await rig.ban();
    rig.worker.resume();
    await until(() => downloading('movie:102'));
    await quiet();
    await rig.ban([]);
    await rig.run('queue.sweep');
    await until(() => downloading('movie:101'));
    expect(added()).toContain(hash('movie:101'));
  });

  it('searches no upgrade of a banned title from a bulk upgrade search that waited', async () => {
    const rig = await start({ fileProbe: async () => ({ data: probeData() }) });
    const { db, pipe, worker } = rig;
    db.data.settings.autoUpgrade.quality = true;
    for (const key of KEYS) {
      const title = db.data.titles[key]!;
      const id = `file-${title.tmdbId}`;
      const movie = title.mediaType === 'movie';
      db.data.files[id] = { id, titleKey: key, path: `${NAMES[key]}.720p.mkv`, sizeBytes: 1, mtimeMs: 0, episodes: movie ? [] : [{ season: 1, number: 1 }], missing: false, addedAt: 0, source: 'webdl', resolution: 720 };
      if (movie) title.fileId = id;
      else title.episodes[0]!.fileId = id;
    }
    const upgradeOf = (key: string) => (key.startsWith('movie') ? `${dotted(key)}.2019.1080p.WEB-DL-GRP` : `${dotted(key)}.S01E01.1080p.WEB-DL-GRP`);
    pipe.tracker.state.items = KEYS.map((key) => ({ title: upgradeOf(key), size: (key.startsWith('movie') ? 100 * 120 : 60 * 45) * MIB, description: description() }));
    await worker.pause();
    worker.enqueue({ type: 'library.search', payload: { planId: 'plan', keys: KEYS, offset: 0, kind: 'upgrades' } });
    await rig.ban();
    worker.resume();
    await until(() => OPEN_KEYS.every((key) => added().includes(hashOf(upgradeOf(key)))));
    await quiet();
    expect(added().sort()).toEqual(OPEN_KEYS.map((key) => hashOf(upgradeOf(key))).sort());
    expectNothingNew();
  });

  it('searches nothing for a title whose banned language arrives with its metadata', async () => {
    const rig = await start();
    const { db, worker } = rig;
    await worker.pause();
    // An add from the web app: the title has no facts yet.
    for (const key of KEYS) {
      const title = db.data.titles[key]!;
      Object.assign(title, { metaLoadedAt: null, refreshedAt: 0, episodes: [], episodesLoadedAt: null });
      title.meta.originalLanguage = '';
      worker.enqueue({ type: 'queue.initial', payload: { key }, dedupeKey: `initial:${key}` });
      worker.enqueue({ type: 'metadata.refresh', payload: { key }, dedupeKey: `refresh:${key}` });
    }
    await rig.ban();
    worker.resume();
    await until(() => KEYS.every((key) => db.data.titles[key]!.metaLoadedAt !== null) && downloading(...OPEN_KEYS), 15_000);
    await quiet();
    expect(db.data.titles['movie:101']!.meta.originalLanguage).toBe('hi');
    expectNothingNew();
    await expectWorkAgain(rig);
  });
});

// A torrent that the user added to the client by hand. It has the name of a release of the title.
function addExternal(key: string, progress = 0.5, state = 'stoppedDL') {
  const { qbit, folders } = pipe!;
  const name = releaseOf(key);
  const id = hash(key);
  qbit.torrents.set(id, { hash: id, name, size: 2_000, progress, state, category: '', tags: '', save_path: folders.downloads, content_path: join(folders.downloads, name), dlspeed: 0, eta: 0, num_seeds: 1, num_leechs: 0, added_on: 1 });
  qbit.setFiles(id, filesOf(key).map((file) => ({ name: `${name}/${file}`, size: 1_000, progress })));
  return id;
}

// The client got no request to start, stop, add, or delete a torrent of a banned title.
function expectClientUntouched() {
  const writes = JSON.stringify(clientWrites(pipe!.qbit));
  for (const key of BANNED_KEYS) {
    expect(writes, key).not.toContain(hash(key));
    expect(entriesOf(key).filter((entry) => entry.transferHash), key).toEqual([]);
  }
}

describe('automatic attach', () => {
  const ATTACH: { name: string; job: (rig: Rig, key: string) => void }[] = [
    { name: 'a search', job: ({ finder }, key) => void finder.requestSearch(key) },
    {
      name: 'a local import',
      job: ({ queue, worker, db }, key) => {
        for (const episodeOf of db.data.titles[key]!.mediaType === 'movie' ? [null] : [1, 2]) {
          const entry = queue.ensure(key, episodeOf === null ? null : 1, episodeOf);
          queue.request(entry, 'test');
          queue.enter(entry, 'searching', 'test');
        }
        worker.enqueue({ type: 'import.local', payload: { titleKey: key }, dedupeKey: `local:${key}` });
      },
    },
  ];

  it.each(ATTACH)('attaches no download of the client to a banned title in $name', async ({ job }) => {
    const rig = await start();
    rig.pipe.tracker.state.items = [];
    await rig.worker.pause();
    for (const key of KEYS) {
      addExternal(key, 0.5, 'downloading');
      job(rig, key);
    }
    await rig.ban();
    rig.worker.resume();
    await until(() => downloading(...OPEN_KEYS));
    await quiet();
    expectClientUntouched();
    expectNothingNew();
  });

  // The backup of another app names the torrent of each title.
  function verification({ db, worker }: Rig, key: string) {
    const id = addExternal(key);
    db.data.verifications[key] = { key, downloads: [{ hash: id, episodes: key.startsWith('movie') ? [] : [{ season: 1, number: 1 }, { season: 1, number: 2 }], at: 1, id: 1, failed: false }], episodes: [], pending: true, updatedAt: 1 };
    worker.enqueue({ type: 'library.verify', payload: { key }, dedupeKey: `verify:${key}` });
  }

  it('does not attach the torrent of a backup, resume it, or search, when it verifies a banned title', async () => {
    const rig = await start();
    await rig.worker.pause();
    for (const key of KEYS) verification(rig, key);
    await rig.ban();
    rig.worker.resume();
    await until(() => downloading(...OPEN_KEYS));
    await quiet();
    expectClientUntouched();
    expectNothingNew();

    // The periodic job starts the verification that is pending.
    await rig.ban([]);
    await rig.run('library.verify.sweep');
    await until(() => downloading(...BANNED_KEYS), 15_000);
    for (const key of BANNED_KEYS) expect(entriesOf(key).map((entry) => entry.transferHash)).toContain(hash(key));
  });

  it('does not search the targets with no torrent when it verifies a banned title', async () => {
    const rig = await start();
    await rig.worker.pause();
    for (const key of KEYS) {
      rig.db.data.verifications[key] = { key, downloads: [], episodes: [], pending: true, updatedAt: 1 };
      rig.worker.enqueue({ type: 'library.verify', payload: { key }, dedupeKey: `verify:${key}` });
    }
    await rig.ban();
    rig.worker.resume();
    await until(() => downloading(...OPEN_KEYS));
    await quiet();
    expectNothingNew();
  });
});

// A receiver of webhook events on a local port.
async function receiver() {
  const seen: { type: string; title: { key: string } }[] = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      seen.push(JSON.parse(text));
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook` };
}

const complete = (key: string) => pipe!.complete(releaseOf(key), Object.fromEntries(filesOf(key).map((file) => [file, `data of ${file}`])), hash(key));
const libraryFiles = (key: string) => Object.values(pipe!.db.data.files).filter((file) => file.titleKey === key);

describe('a download that is in the client already', () => {
  it('finishes and imports for a banned title, with no event and no new search', async () => {
    const rig = await start();
    const { db, finder, pipe } = rig;
    const hook = await receiver();
    db.data.webhooks = [{ id: 'hook', type: 'available', url: hook.url }];
    for (const key of KEYS) finder.requestSearch(key);
    await until(() => downloading(...KEYS));
    await rig.ban();
    // A new episode of each series is due after the ban.
    for (const key of ['tv:201', 'tv:202']) db.data.titles[key]!.episodes.push(episode(1, 3, '2020-01-03', { tmdbId: db.data.titles[key]!.tmdbId * 1000 + 3 }));
    pipe.tracker.state.searches.length = 0;
    pipe.tracker.state.downloads.length = 0;
    const before = added();

    for (const key of KEYS) complete(key);
    await until(() => KEYS.every((key) => entriesOf(key).filter((entry: QueueEntry) => entry.number !== 3).every((entry) => stageOf(entry) === 'available')));
    expect(db.data.titles['movie:101']!.fileId).not.toBeNull();
    expect(libraryFiles('tv:201')).toHaveLength(2);
    const movie = libraryFiles('movie:101')[0]!;
    expect(readFileSync(join(pipe.folders.movies, movie.path), 'utf8')).toBe(`data of ${filesOf('movie:101')[0]}`);

    await rig.run('queue.sweep');
    await rig.run('queue.rss');
    await until(() => searchesFor('tv:202').length > 0 && hook.seen.some((event) => event.title.key === 'movie:102'));
    await quiet();
    expect(added()).toEqual(before);
    expectNothingNewSearch();
    expect(hook.seen.map((event) => event.title.key).filter((key) => BANNED_KEYS.includes(key))).toEqual([]);
  });

  // No search and no read of a torrent for a banned title. The send of before the ban stays in the list of the adds.
  function expectNothingNewSearch() {
    for (const key of BANNED_KEYS) {
      expect(searchesFor(key).map(String), key).toEqual([]);
      expect(pipe!.tracker.state.downloads.filter((name) => name.startsWith(dotted(key))), key).toEqual([]);
    }
  }

  it.each(['a release of a search', 'an uploaded torrent'])('is adopted and imported when ladarr does not know the result of the send of %s', async (kind) => {
    // The client takes the torrent, and then it stops answering.
    const rig = await start({ keys: ['movie:101'], onAcquisition: (event) => { if (event.type === 'add') setImmediate(() => (pipe!.qbit.control.down = true)); } });
    const { db, finder, pipe: current } = rig;
    // The first answer of the add must not reach ladarr.
    current.qbit.control.swallowAdds = 1;
    if (kind === 'an uploaded torrent') await upload(rig, 'movie:101');
    else finder.requestSearch('movie:101');
    const send = () => Object.values(db.data.jobs).find((job) => job.type === 'queue.send');
    await until(() => send()?.state === 'waiting' && send()!.attempts > 0, 15_000);
    expect(current.qbit.torrents.has(hash('movie:101'))).toBe(true);
    expect(stageOf(entriesOf('movie:101')[0]!)).not.toBe('downloading');

    await rig.ban();
    current.qbit.control.down = false;
    send()!.runAt = Date.now();
    await until(() => downloading('movie:101'), 15_000);
    complete('movie:101');
    await until(() => available('movie:101'), 15_000);
    expect(added()).toEqual([hash('movie:101')]);
    expect(libraryFiles('movie:101')).toHaveLength(1);
  });
});

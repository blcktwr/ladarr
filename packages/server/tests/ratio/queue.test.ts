// The queue does not add a download of a held tracker, and a stopped torrent uses no slot. The whole path runs with the
// fake indexer and the fake qBittorrent.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recentLogs } from '../../src/core/log.ts';
import { queueGrabHandler } from '../../src/jobs/queue-grab.ts';
import { queueSendHandler } from '../../src/jobs/queue-send.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { createRatio } from '../../src/library/ratio/ratio.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { linesOf, logged, matching, quiet, startLogs } from '../helpers/test-logs.ts';
import { hashOf, makeTorrent, MIB, startPipeline, until } from '../helpers/test-pipeline.ts';
import { ANNOUNCE, announce, held, HOUR, KESTREL, MERIDIAN, recover, SEED, torrent, TRACKER } from '../helpers/test-ratio.ts';

type Pipe = Awaited<ReturnType<typeof startPipeline>>;
type Source = { torrent: Buffer } | { magnet: string };

let pipe: Pipe;
let api: Awaited<ReturnType<Pipe['api']>> | undefined;
let ratio: ReturnType<typeof createRatio>;
let logs: ReturnType<typeof startLogs>;

const FIRST = 'Movie.Name.2019.1080p.BluRay.x264-GRP';
const SECOND = 'Other.Movie.2019.1080p.BluRay.x264-GRP';
const THIRD = 'Third.Movie.2019.1080p.BluRay.x264-GRP';
const PATHS = ['search', 'upload'] as const;
// The phase that a target keeps while it waits.
const PHASE = { search: 'fetching', upload: 'waiting_slot' } as const;

const film = (id: number, name: string) => movie({ key: `movie:${id}`, tmdbId: id, rootId: 'movie', meta: { ...movie().meta, tmdbId: id, title: name, originalTitle: name, date: '2019-06-01' } });

const str = (value: string) => `${Buffer.byteLength(value)}:${value}`;
// The .torrent of a release with these trackers. The info dictionary does not change, so the hash stays.
function tracked(name: string, main?: string, tiers?: string[][], files?: string[]) {
  const head = (main === undefined ? '' : `8:announce${str(main)}`) + (tiers ? `13:announce-listl${tiers.map((tier) => `l${tier.map(str).join('')}e`).join('')}e` : '');
  return Buffer.from(makeTorrent(name, files).toString('latin1').replace('8:announce5:http:', () => head), 'latin1');
}
const magnetOf = (name: string, ...trackers: string[]) => `magnet:?xt=urn:btih:${hashOf(name)}&dn=${name}${trackers.map((url) => `&tr=${encodeURIComponent(url)}`).join('')}`;

// The search of the title takes this release.
function search(key: string, name: string, source: Source, size = 100 * 120 * MIB, files?: string[]) {
  if ('magnet' in source) pipe.qbit.metadata.set(hashOf(name), [`${name}/${name}.mkv`]);
  pipe.tracker.state.items.push({ title: name, size, files, ...source });
  pipe.finder.requestSearch(key);
}

async function upload(key: string, name: string, source: Source) {
  if ('magnet' in source) pipe.qbit.metadata.set(hashOf(name), [`${name}/${name}.mkv`]);
  api ??= await pipe.api();
  const res = await fetch(`${api.base}/library/${key}/torrent`, {
    method: 'POST',
    headers: { cookie: api.cookie, 'x-csrf-token': api.csrfToken, 'content-type': 'magnet' in source ? 'application/json' : 'application/x-bittorrent' },
    body: 'magnet' in source ? JSON.stringify(source) : new Uint8Array(source.torrent),
  });
  expect(res.status, await res.text()).toBeLessThan(300);
}

// The first movie goes on one of the two send paths.
const send = async (path: (typeof PATHS)[number], source: Source) =>
  path === 'search' ? search('movie:2', FIRST, source) : upload('movie:2', FIRST, source);

const rule = () => pipe.db.data.ratio.rules[0]!;
// The change that a route makes when the user pauses the rule.
const release = () => void (rule().enabled = false);
const adds = () => pipe.qbit.calls.filter(({ path }) => path === 'torrents/add');
const sendJobs = () => Object.values(pipe.db.data.jobs).filter((job) => job.type === 'queue.send');
// The send ran, or its job waits.
const sendSeen = () => until(() => adds().length || sendJobs().length);
// The waiting sends are due now, so a test does not wait for their backoff.
const hurry = () => sendJobs().forEach((job) => job.state === 'waiting' && (job.runAt = 0));
const target = () => pipe.queue.get('movie:2')!;
const kind = (id = 'movie:2') => pipe.queue.get(id)?.state.kind;
const stateOf = (name: string) => pipe.qbit.torrents.get(hashOf(name))!.state;

beforeEach(async () => {
  logs = startLogs();
  pipe = await startPipeline({
    handlers: ({ queue, finder, indexers, clients, enqueue }) => {
      ratio = createRatio({ clients, save: async () => {} });
      const deps = { queue, finder, indexers, clients, enqueue, ratio, save: async () => {}, reconcileMs: 20 };
      return { 'queue.grab': queueGrabHandler(deps), 'queue.send': queueSendHandler(deps) };
    },
  });
  pipe.db.data.ratio.testMode = false;
  // The saved state is enough: no client was read.
  pipe.db.data.ratio.rules = [{ ...structuredClone(KESTREL), state: 'held' }];
  for (const title of [film(2, 'Movie Name'), film(3, 'Other Movie'), film(4, 'Third Movie')]) pipe.db.data.titles[title.key] = title;
});

afterEach(async () => {
  api?.close();
  api = undefined;
  ratio.stop();
  await pipe.stop();
  await logs.stop();
});

describe.each(PATHS)('the queue gate of a %s send', { timeout: 15_000 }, (path) => {
  it.each<[string, () => Source]>([
    ['the announce of a .torrent', () => ({ torrent: tracked(FIRST, ANNOUNCE) })],
    ['a later tier of announce-list', () => ({ torrent: tracked(FIRST, MERIDIAN, [[MERIDIAN], ['not an address'], [ANNOUNCE]]) })],
    ['a tr value of a magnet', () => ({ magnet: magnetOf(FIRST, MERIDIAN, ANNOUNCE) })],
  ])('waits with no attempt for a held tracker in %s, and sends after the release', async (_, source) => {
    await send(path, source());
    await sendSeen();
    await quiet();

    expect(adds()).toEqual([]);
    expect(kind()).toBe(PHASE[path]);
    expect(sendJobs()).toEqual([expect.objectContaining({ state: 'waiting', attempts: 0, lastError: null })]);
    expect(target().attempt).toBe(1);
    expect(target().attempts).toHaveLength(1);
    await logged('movie:2', /kestrel/i);
    expect(await matching('movie:2', /kestrel/i)).toHaveLength(1);
    expect(JSON.stringify(await linesOf('movie:2'))).not.toContain('PASSKEY');

    release();
    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
    expect(target().attempt).toBe(1);
  });

  it('does not stop the download of another tracker', async () => {
    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });
    await sendSeen();

    search('movie:3', SECOND, { torrent: tracked(SECOND, MERIDIAN) });

    await until(() => kind('movie:3') === 'downloading');
    expect([...pipe.qbit.torrents.keys()]).toEqual([hashOf(SECOND)]);
  });

  it.each<[string, () => Source]>([
    ['a .torrent with no tracker', () => ({ torrent: tracked(FIRST) })],
    ['a .torrent with a bad address', () => ({ torrent: tracked(FIRST, 'not an address') })],
    ['a magnet with no tracker', () => ({ magnet: magnetOf(FIRST) })],
    ['a magnet with a bad address', () => ({ magnet: magnetOf(FIRST, 'not an address') })],
  ])('sends %s', async (_, source) => {
    await send(path, source());

    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
  });

  it('sends during a freeleech of the tracker', async () => {
    pipe.db.data.ratio.trackers[TRACKER] = { purchases: [], freeleech: { from: Date.now() - 1000, until: Date.now() + HOUR } };

    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });

    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
  });

  it('only writes to the log in test mode', async () => {
    pipe.db.data.ratio.testMode = true;

    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });

    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
    await expect.poll(async () => (await recentLogs(1000)).filter((line) => /kestrel/i.test(JSON.stringify(line)))).not.toEqual([]);
  });

  it('does not add when the hold starts while the send reads the client', async () => {
    rule().state = 'ok';
    pipe.qbit.control.gate = (call) => {
      if (call === 'torrents/info' && sendJobs().some((job) => job.state === 'running')) rule().state = 'held';
    };

    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });
    await until(() => adds().length || rule().state === 'held');
    await quiet();

    expect(adds()).toEqual([]);
    expect(kind()).toBe(PHASE[path]);
    expect(target().attempt).toBe(1);
    expect(sendJobs().map((job) => job.lastError)).toEqual([null]);

    release();
    hurry();
    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
  });

  it('ends an uncertain send of a torrent that the client has, although its tracker is held now', async () => {
    rule().state = 'ok';
    pipe.qbit.control.listDelayMs = 300;
    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });
    await until(() => sendJobs()[0]?.state === 'waiting' && sendJobs()[0]?.attempts === 1);

    rule().state = 'held';
    // The client lists the torrent now.
    await quiet(350);
    hurry();

    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(1);
  });

  it('does not add an uncertain send again while its tracker is held, and adds it after the release', async () => {
    rule().state = 'ok';
    pipe.qbit.control.failing.add('torrents/add');
    await send(path, { torrent: tracked(FIRST, ANNOUNCE) });
    await until(() => sendJobs()[0]?.state === 'waiting' && sendJobs()[0]?.attempts === 1);
    pipe.qbit.control.failing.clear();

    rule().state = 'held';
    // Two more runs of the wait. The send must not get lost between them.
    for (let i = 0; i < 2; i++) {
      hurry();
      await quiet();
    }
    expect(adds()).toHaveLength(1);
    expect(kind()).not.toBe('blocked');

    release();
    hurry();
    await until(() => kind() === 'downloading');
    expect(adds()).toHaveLength(2);
    expect(target().attempt).toBe(1);
  });
});

describe('the queue gate and the client', () => {
  it('adopts a torrent that the client has when the hold of its tracker starts', async () => {
    rule().state = 'ok';
    pipe.qbit.control.gate = (call) => {
      if (call !== 'torrents/info' || !sendJobs().some((job) => job.state === 'running')) return;
      rule().state = 'held';
      if (!pipe.qbit.torrents.has(hashOf(FIRST))) torrent(pipe.qbit, hashOf(FIRST), { name: FIRST });
    };

    await upload('movie:2', FIRST, { torrent: tracked(FIRST, ANNOUNCE) });

    await until(() => kind() === 'downloading');
    expect(adds()).toEqual([]);
  });
});

describe('the download slots with a hold', { timeout: 15_000 }, () => {
  const limit = (maxDownloads: number) => Object.assign(pipe.db.data.downloadClients[0]!, { maxDownloads });

  // Kestrel holds these torrents, which the queue downloads, at a read of the client.
  async function hold(action: 'throttle' | 'stop', hashes: string[]) {
    rule().action = action;
    for (const hash of hashes) {
      announce(pipe.qbit, hash, ANNOUNCE);
      Object.assign(pipe.qbit.torrents.get(hash)!, { downloaded: 100 });
    }
    torrent(pipe.qbit, SEED, { name: 'Seed', progress: 1, state: 'uploading', uploaded: 400, downloaded: 1000 });
    const watch = createWatch({ queue: pipe.queue, finder: pipe.finder, clients: pipe.clients, ratio });
    await watch.tick();
    expect(hashes.map((hash) => held()[`client-1:${hash}`]?.action)).toEqual(hashes.map(() => action));
    return watch;
  }

  async function downloading(...movies: [number, string][]) {
    rule().state = 'ok';
    for (const [id, name] of movies) search(`movie:${id}`, name, { torrent: tracked(name, ANNOUNCE) });
    await until(() => movies.every(([id]) => kind(`movie:${id}`) === 'downloading'));
  }

  const other = () => search('movie:4', THIRD, { torrent: tracked(THIRD, MERIDIAN) });

  it('gives the slot of a stopped torrent to another download', async () => {
    limit(1);
    await downloading([2, FIRST]);
    await hold('stop', [hashOf(FIRST)]);

    other();

    await until(() => kind('movie:4') === 'downloading');
    expect(stateOf(FIRST)).toBe('stoppedDL');
  });

  it('keeps the slot of a throttled torrent', async () => {
    limit(1);
    await downloading([2, FIRST]);
    await hold('throttle', [hashOf(FIRST)]);

    other();
    await until(() => adds().length > 1 || sendJobs().length);
    await quiet();

    expect(adds()).toHaveLength(1);
    expect(kind('movie:4')).toBe('fetching');
  });

  it('starts a released torrent only when a slot is free', async () => {
    limit(1);
    await downloading([2, FIRST]);
    const watch = await hold('stop', [hashOf(FIRST)]);
    other();
    await until(() => kind('movie:4') === 'downloading');

    recover(pipe.qbit);
    await watch.tick();
    await watch.tick();
    expect(stateOf(FIRST)).toBe('stoppedDL');

    pipe.qbit.progress(hashOf(THIRD), 1);
    await until(() => kind('movie:4') !== 'downloading');
    await watch.tick();

    expect(stateOf(FIRST)).toBe('downloading');
    expect(held()).toEqual({});
  });

  it('starts only as many stopped torrents as there are free slots', async () => {
    await downloading([2, FIRST], [3, SECOND]);
    const watch = await hold('stop', [hashOf(FIRST), hashOf(SECOND)]);
    limit(1);

    recover(pipe.qbit);
    await watch.tick();
    await watch.tick();
    expect([stateOf(FIRST), stateOf(SECOND)].sort()).toEqual(['downloading', 'stoppedDL']);

    const [id, started, waiting] = stateOf(FIRST) === 'downloading' ? ['movie:2', FIRST, SECOND] : ['movie:3', SECOND, FIRST];
    pipe.qbit.progress(hashOf(started), 1);
    await until(() => kind(id) !== 'downloading');
    await watch.tick();

    expect(stateOf(waiting)).toBe('downloading');
  });

  it('counts a throttled season pack one time', async () => {
    limit(2);
    rule().state = 'ok';
    const name = 'Show.Name.S01.1080p.WEB-DL-GRP';
    const files = ['Show.Name.S01E01.mkv', 'Show.Name.S01E02.mkv'];
    pipe.db.data.titles['tv:1'] = title({ rootId: 'tv', episodes: [episode(1, 1), episode(1, 2)] });
    search('tv:1', name, { torrent: tracked(name, ANNOUNCE, undefined, files) }, 2 * 60 * 45 * MIB, files);
    await until(() => ['tv:1:1x1', 'tv:1:1x2'].every((id) => kind(id) === 'downloading'));
    await hold('throttle', [hashOf(name, files)]);

    other();

    await until(() => kind('movie:4') === 'downloading');
  });
});

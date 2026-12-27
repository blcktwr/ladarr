// The watch reads fake qBittorrent clients and calls the ratio, which calculates in test mode.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, emptyData, open, withDefaults } from '../../src/core/db.ts';
import { closeLog, recentLogs } from '../../src/core/log.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { totals } from '../../src/library/ratio/engine.ts';
import { createRatio } from '../../src/library/ratio/ratio.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { until } from '../helpers/test-pipeline.ts';
import { startFakeQbit, type FakeTorrent } from '../helpers/test-qbit.ts';
import type { ClientConfig, Data, Finder, Queue } from '../../src/types.ts';

type Qbit = Awaited<ReturnType<typeof startFakeQbit>>;
type Rule = Data['ratio']['rules'][number];

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const TRACKER = 'tracker.kestrel.example';
const ANNOUNCE = `https://${TRACKER}/announce/PASSKEY123`;
const MERIDIAN = 'https://meridian.example/announce/PASSKEY456';
const SEED = 'a'.repeat(40);
const DL = 'b'.repeat(40);
const NEW = 'c'.repeat(40);
const KESTREL: Rule = { id: 'kestrel', name: 'Kestrel', domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false, action: 'throttle', enabled: true, state: 'ok' };

const fakes: Qbit[] = [];
const ratios: ReturnType<typeof createRatio>[] = [];
const watches: ReturnType<typeof createWatch>[] = [];
let logs: ReturnType<typeof startLogs>;

beforeEach(async () => {
  logs = startLogs();
  await open('unused.json');
  db.data.ratio.rules = [structuredClone(KESTREL)];
});

afterEach(async () => {
  for (const watch of watches.splice(0)) await watch.pause();
  for (const ratio of ratios.splice(0)) ratio.stop();
  for (const fake of fakes.splice(0)) fake.close();
  await logs.stop();
});

const config = (id: string, port: number): ClientConfig => ({ id, name: id, type: 'qbittorrent', host: '127.0.0.1', port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true });

async function startQbit() {
  const qbit = await startFakeQbit();
  fakes.push(qbit);
  return qbit;
}

async function addClient(id = 'a') {
  const qbit = await startQbit();
  db.data.downloadClients.push(config(id, qbit.port));
  return qbit;
}

function announce(qbit: Qbit, hash: string, ...addresses: string[]) {
  qbit.trackers.set(hash, addresses.map((url) => ({ url, status: 2, tier: 0, num_peers: 0, num_seeds: 0, num_leeches: 0, num_downloaded: 0, msg: '' })));
}

function torrent(qbit: Qbit, hash: string, fields: Partial<FakeTorrent> = {}, addresses = [ANNOUNCE]) {
  qbit.torrents.set(hash, { hash, name: 'Nosferatu.1922', size: 1000, progress: 0.4, state: 'downloading', category: '', tags: '', save_path: '/downloads', content_path: '/downloads/torrent', dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: 1000, uploaded: 0, downloaded: 0, dl_limit: -1, ...fields });
  announce(qbit, hash, ...addresses);
}

const set = (qbit: Qbit, hash: string, fields: Partial<FakeTorrent>) => Object.assign(qbit.torrents.get(hash)!, fields);

// A complete torrent and a download that put Kestrel at 400 / 1100.
function seedBelowLimit(qbit: Qbit) {
  torrent(qbit, SEED, { name: 'Seed', progress: 1, state: 'uploading', uploaded: 400, downloaded: 1000 });
  torrent(qbit, DL, { downloaded: 100 });
}

function start(options: { now?: () => number; save?: () => Promise<void> } = {}) {
  const clock = { now: T0 };
  const now = options.now ?? (() => clock.now);
  const save = vi.fn(options.save ?? (async () => {}));
  const clients = createClients();
  const ratio = createRatio({ clients, save, now });
  // The queue and the finder are only for a torrent that the tracker deleted.
  const watch = createWatch({ queue: {} as Queue, finder: {} as Finder, clients, ratio, now });
  ratios.push(ratio);
  watches.push(watch);
  return { ratio, watch, save, clock };
}

const key = (hash: string, client = 'a') => `${client}:${hash}`;
const held = (ratio: ReturnType<typeof createRatio>) => Object.keys(ratio.held()).sort();
const state = () => db.data.ratio.rules[0]!.state;
const sum = (domain: string) => totals({ domains: [domain] }, db.data.ratio);
const kestrel = () => sum('kestrel.example');
const meridian = () => sum('meridian.example');
const freeleech = (domain: string, from: number, end: number) => {
  db.data.ratio.trackers[domain] = { purchases: [], freeleech: { from, until: end } };
};
// The changes that ladarr asked of the client.
const changes = (qbit: Qbit) => qbit.calls.filter(({ path }) => /^torrents\/(setDownloadLimit|stop|start|pause|resume|addTags|removeTags|delete)$/.test(path));

// Closes the log. Call it at the end of a test.
async function lines(message: string) {
  await closeLog();
  return (await recentLogs(1000)).filter((line) => line.message === message);
}

describe('the data of the ratio', () => {
  it('is empty and in test mode in a new installation', () => {
    expect(emptyData().ratio).toEqual({ testMode: true, rules: [], trackers: {}, held: {}, totals: {} });
  });

  it('is added to the file of an older version, and kept in a current file', () => {
    const older = emptyData();
    delete (older as unknown as Record<string, unknown>).ratio;
    expect(withDefaults(older).ratio).toEqual(emptyData().ratio);

    const saved = emptyData();
    Object.assign(saved.ratio, { testMode: false, rules: [structuredClone(KESTREL)] });
    expect(withDefaults(saved).ratio).toEqual({ ...emptyData().ratio, testMode: false, rules: [KESTREL] });
  });
});

describe('test mode', () => {
  it('reports a hold one time, and changes nothing in the client', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    set(qbit, DL, { dl_limit: 5000 });
    const { ratio, watch } = start();

    await watch.tick();
    await watch.tick();

    expect(state()).toBe('held');
    expect(ratio.held()).toEqual({ [key(DL)]: expect.objectContaining({ ruleId: 'kestrel', name: 'Nosferatu.1922', action: 'throttle', dlLimit: 5000, at: T0 }) });
    expect(changes(qbit)).toEqual([]);
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 5000, tags: '', state: 'downloading' });
    // A hold of test mode is not a record to release later.
    expect(db.data.ratio.held).toEqual({});
    const reported = await lines('ratio would hold a torrent');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ clientId: 'a', hash: DL, name: 'Nosferatu.1922', rule: 'Kestrel', action: 'throttle' });
  });

  it('reports the release when the ratio passes the release ratio', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    set(qbit, SEED, { uploaded: 2000 });
    await watch.tick();
    await watch.tick();

    expect(state()).toBe('ok');
    expect(held(ratio)).toEqual([]);
    expect(changes(qbit)).toEqual([]);
    const reported = await lines('ratio would release a torrent');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ clientId: 'a', hash: DL, name: 'Nosferatu.1922' });
  });

  it('holds a download that arrives while the rule is held', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    torrent(qbit, NEW, { downloaded: 1 });
    await watch.tick();

    expect(held(ratio)).toEqual([key(DL), key(NEW)]);
    expect(await lines('ratio would hold a torrent')).toHaveLength(2);
  });

  it('holds only a torrent that downloads, of a tracker of the rule', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const downloading = ['stalledDL', 'metaDL', 'forcedMetaDL', 'queuedDL', 'forcedDL'];
    downloading.forEach((value, i) => torrent(qbit, String(i).repeat(40), { state: value }));
    torrent(qbit, '7'.repeat(40), { state: 'stoppedDL' });
    torrent(qbit, '8'.repeat(40), { state: 'pausedDL' });
    torrent(qbit, '9'.repeat(40), { state: 'stalledUP', progress: 1 });
    torrent(qbit, NEW, {}, [MERIDIAN]);
    const { ratio, watch } = start();

    await watch.tick();

    expect(held(ratio)).toEqual([...downloading.map((_, i) => key(String(i).repeat(40))), key(DL)].sort());
  });

  it('keeps a hold while the client does not answer, and forgets it when the torrent leaves', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    qbit.control.down = true;
    await watch.tick();
    expect(held(ratio)).toEqual([key(DL)]);
    expect(db.data.ratio.totals[key(DL)]!.removed).toBe(false);

    qbit.control.down = false;
    qbit.torrents.delete(DL);
    await watch.tick();
    expect(held(ratio)).toEqual([]);
  });

  it('gives the hold the action of the rule', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    db.data.ratio.rules[0]!.action = 'stop';
    const { ratio, watch } = start();

    await watch.tick();

    expect(ratio.held()[key(DL)]).toMatchObject({ action: 'stop' });
    expect(changes(qbit)).toEqual([]);
  });
});

describe('a change of the rules', () => {
  it('uses the buffer in place of the ratios of the rule', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { progress: 1, state: 'uploading', uploaded: 900, downloaded: 900 });
    torrent(qbit, DL, { downloaded: 100 });
    Object.assign(db.data.ratio.rules[0]!, { holdBelow: 0.5, releaseAbove: 0.8 });
    const { ratio, watch } = start();
    await watch.tick();
    expect(held(ratio)).toEqual([]);

    db.data.ratio.rules[0]!.byBuffer = true;
    await ratio.evaluate();

    expect(state()).toBe('held');
    expect(held(ratio)).toEqual([key(DL)]);
  });

  it('is evaluated at once, from the last read', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    db.data.ratio.rules = [];
    const { ratio, watch } = start();
    await watch.tick();
    expect(held(ratio)).toEqual([]);
    const reads = qbit.syncs.length;

    db.data.ratio.rules = [structuredClone(KESTREL)];
    await ratio.evaluate();

    expect(state()).toBe('held');
    expect(held(ratio)).toEqual([key(DL)]);
    expect(qbit.syncs).toHaveLength(reads);
  });

  it('releases what a paused rule holds, and keeps its state until it is resumed', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    db.data.ratio.rules[0]!.enabled = false;
    await ratio.evaluate();
    expect(held(ratio)).toEqual([]);
    expect(state()).toBe('held');

    set(qbit, SEED, { uploaded: 2000 });
    await watch.tick();
    expect(state()).toBe('held');

    db.data.ratio.rules[0]!.enabled = true;
    await ratio.evaluate();
    expect(state()).toBe('ok');
    expect(await lines('ratio would release a torrent')).toHaveLength(1);
  });

  it('releases what a deleted rule holds', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    db.data.ratio.rules = [];
    await ratio.evaluate();

    expect(held(ratio)).toEqual([]);
  });

  it('counts the upload bought on a tracker', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    db.data.ratio.trackers[TRACKER] = { purchases: [{ id: 'p', bytes: 1000, at: T0 }], freeleech: null };
    await ratio.evaluate();

    expect(kestrel()).toEqual({ uploaded: 1400, downloaded: 1100 });
    expect(state()).toBe('ok');
    expect(held(ratio)).toEqual([]);
  });

  it('says which rule holds the torrents of some domains, also before the first read', () => {
    db.data.ratio.rules[0]!.state = 'held';
    const { ratio } = start();

    expect(ratio.heldBy([TRACKER])).toMatchObject({ id: 'kestrel' });
    expect(ratio.heldBy(['meridian.example', 'kestrel.example'])).toMatchObject({ id: 'kestrel' });
    expect(ratio.heldBy(['notkestrel.example'])).toBeUndefined();
    expect(ratio.heldBy([])).toBeUndefined();

    db.data.ratio.rules[0]!.enabled = false;
    expect(ratio.heldBy([TRACKER])).toBeUndefined();
    Object.assign(db.data.ratio.rules[0]!, { enabled: true, state: 'ok' });
    expect(ratio.heldBy([TRACKER])).toBeUndefined();
  });

  it('holds no torrent of a tracker that is on a freeleech now', () => {
    db.data.ratio.rules[0]!.state = 'held';
    const { ratio } = start();

    freeleech('meridian.example', T0 - 1000, T0 + HOUR);
    expect(ratio.heldBy([TRACKER, 'meridian.example'])).toBeUndefined();
    expect(ratio.heldBy([TRACKER, 'tracker.meridian.example'])).toBeUndefined();
    expect(ratio.heldBy([TRACKER])).toBeTruthy();

    freeleech('meridian.example', T0 + 1000, T0 + HOUR);
    expect(ratio.heldBy([TRACKER, 'meridian.example'])).toBeTruthy();
    freeleech('meridian.example', T0 - HOUR, T0 - 1000);
    expect(ratio.heldBy([TRACKER, 'meridian.example'])).toBeTruthy();
  });
});

describe('the totals', () => {
  it('sum all torrents, also the torrents that the client removed', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { progress: 1, state: 'uploading', uploaded: 1000, downloaded: 800 });
    torrent(qbit, DL, { downloaded: 100 });
    const { watch } = start();
    await watch.tick();

    qbit.torrents.delete(SEED);
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 1000, downloaded: 900 });
    expect(state()).toBe('ok');
    expect(db.data.ratio.totals[key(SEED)]!.removed).toBe(true);
  });

  it('take the changes of a partial answer', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();

    set(qbit, SEED, { uploaded: 150 });
    await watch.tick();

    expect(qbit.syncs.at(-1)!.full).toBe(false);
    expect(kestrel()).toEqual({ uploaded: 150, downloaded: 200 });
  });

  it('do not count a torrent two times when it comes back', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();
    const gone = qbit.torrents.get(SEED)!;
    qbit.torrents.delete(SEED);
    await watch.tick();

    qbit.torrents.set(SEED, { ...gone, uploaded: 110 });
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 110, downloaded: 200 });
    expect(db.data.ratio.totals[key(SEED)]!.removed).toBe(false);
  });

  it('keep the old bytes of a torrent that is added again', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();
    qbit.torrents.delete(SEED);
    await watch.tick();

    torrent(qbit, SEED, { added_on: 2000, uploaded: 10, downloaded: 30 });
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 110, downloaded: 230 });
  });

  it.each([
    ['the added time changes', { added_on: 2000, uploaded: 300, downloaded: 500 }],
    ['both counters fall', { uploaded: 30, downloaded: 40 }],
    ['only the upload falls', { uploaded: 50, downloaded: 250 }],
    ['only the download falls', { uploaded: 150, downloaded: 50 }],
  ])('start a new torrent when %s', async (_name, next) => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();

    set(qbit, SEED, next);
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 100 + next.uploaded, downloaded: 200 + next.downloaded });
  });

  it('keep the bytes with the domains that got them', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();

    announce(qbit, SEED, MERIDIAN);
    set(qbit, SEED, { uploaded: 150, downloaded: 260 });
    await watch.tick();
    expect(kestrel()).toEqual({ uploaded: 100, downloaded: 200 });
    expect(meridian()).toEqual({ uploaded: 50, downloaded: 60 });

    announce(qbit, SEED, MERIDIAN, ANNOUNCE);
    set(qbit, SEED, { uploaded: 170, downloaded: 290 });
    await watch.tick();
    expect(kestrel()).toEqual({ uploaded: 120, downloaded: 230 });
    expect(meridian()).toEqual({ uploaded: 70, downloaded: 90 });
  });

  it('give all the bytes of a torrent to its first domains', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 }, []);
    const { watch } = start();
    await watch.tick();
    expect(kestrel()).toEqual({ uploaded: 0, downloaded: 0 });

    announce(qbit, SEED, ANNOUNCE);
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 100, downloaded: 200 });
  });

  it.each([
    ['no other torrent announces to it', false],
    ['another torrent announces to it', true],
  ])('keep the bytes of a removed tracker, and count no more for it, when %s', async (_name, other) => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 }, [ANNOUNCE, MERIDIAN]);
    if (other) torrent(qbit, DL);
    const { watch } = start();
    await watch.tick();

    announce(qbit, SEED, MERIDIAN);
    set(qbit, SEED, { uploaded: 150, downloaded: 260 });
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 100, downloaded: 200 });
    expect(meridian()).toEqual({ uploaded: 150, downloaded: 260 });
  });

  it('count two clients with one address one time', async () => {
    const qbit = await addClient('a');
    db.data.downloadClients.push(config('b', qbit.port));
    seedBelowLimit(qbit);
    const { ratio, watch } = start();

    await watch.tick();
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 400, downloaded: 1100 });
    expect(Object.keys(ratio.held())).toHaveLength(1);
    expect(await lines('ratio would hold a torrent')).toHaveLength(1);
  });

  // With one call of the ratio for each answer, the downloads alone would hold the rule, and 1.05 would not release it.
  it.each(['a', 'b'])('sum all clients of one cycle, also when client %s answers late', async (late) => {
    const a = await addClient('a');
    const b = await addClient('b');
    torrent(a, SEED, { progress: 1, state: 'uploading', uploaded: 1050, downloaded: 500 });
    torrent(b, DL, { downloaded: 500 });
    (late === 'a' ? a : b).control.delayMaindataMs = 200;
    const { watch } = start();

    watch.start();
    await until(() => Object.keys(db.data.ratio.totals).length === 2);
    await watch.pause();

    expect(kestrel()).toEqual({ uploaded: 1050, downloaded: 1000 });
    expect(state()).toBe('ok');
    expect(await lines('ratio would hold a torrent')).toHaveLength(0);
  });

  it('count a torrent as removed only for a client that answered', async () => {
    const a = await addClient('a');
    const b = await addClient('b');
    torrent(a, SEED, { uploaded: 100, downloaded: 200 });
    torrent(b, DL, { uploaded: 10, downloaded: 20 });
    const { watch } = start();
    await watch.tick();

    a.torrents.delete(SEED);
    b.control.down = true;
    await watch.tick();

    expect(db.data.ratio.totals[key(SEED, 'a')]!.removed).toBe(true);
    expect(db.data.ratio.totals[key(DL, 'b')]!.removed).toBe(false);
    expect(kestrel()).toEqual({ uploaded: 110, downloaded: 220 });
  });

  it('include a client with replaceDeleted off', async () => {
    const qbit = await addClient();
    db.data.downloadClients[0]!.replaceDeleted = false;
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();

    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 100, downloaded: 200 });
  });

  it('are read again from the start when the port of the client changes', async () => {
    const old = await addClient();
    torrent(old, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();

    const moved = await startQbit();
    torrent(moved, DL, { uploaded: 10, downloaded: 20 });
    db.data.downloadClients[0]!.port = moved.port;
    await watch.tick();

    expect(moved.syncs[0]).toMatchObject({ requested: 0 });
    expect(db.data.ratio.totals[key(SEED)]!.removed).toBe(true);
    expect(kestrel()).toEqual({ uploaded: 110, downloaded: 220 });
  });

  it('go to the data that a restore put in place', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { uploaded: 100, downloaded: 200 });
    const { watch } = start();
    await watch.tick();
    const old = db.data.ratio;

    db.data = { ...db.data, ratio: { ...emptyData().ratio, rules: [structuredClone(KESTREL)] } };
    set(qbit, SEED, { uploaded: 150 });
    await watch.tick();

    expect(kestrel()).toEqual({ uploaded: 150, downloaded: 200 });
    expect(old.totals[key(SEED)]!.uploaded).toBe(100);
  });
});

describe('a freeleech', () => {
  it('counts no download and holds nothing, and the rule takes over when it ends', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch, clock } = start();
    await watch.tick();
    expect(held(ratio)).toEqual([key(DL)]);

    freeleech(TRACKER, T0 - 60_000, T0 + HOUR);
    await ratio.evaluate();
    expect(held(ratio)).toEqual([]);

    clock.now = T0 + 2000;
    set(qbit, DL, { downloaded: 600 });
    await watch.tick();
    expect(kestrel().downloaded).toBe(1100);
    expect(state()).toBe('held');
    expect(held(ratio)).toEqual([]);

    clock.now = T0 + HOUR + 2000;
    set(qbit, DL, { downloaded: 700 });
    await watch.tick();
    expect(kestrel().downloaded).toBe(1200);
    expect(held(ratio)).toEqual([key(DL)]);
  });

  it('that starts between two reads counts from the next read', async () => {
    const qbit = await addClient();
    torrent(qbit, DL, { downloaded: 100 });
    const { watch, clock } = start();
    await watch.tick();

    freeleech(TRACKER, T0 + 1000, T0 + HOUR);
    clock.now = T0 + 2000;
    set(qbit, DL, { downloaded: 600 });
    await watch.tick();
    expect(kestrel().downloaded).toBe(600);

    clock.now = T0 + 3000;
    set(qbit, DL, { downloaded: 700 });
    await watch.tick();
    expect(kestrel().downloaded).toBe(600);
  });

  it('does not remove the bytes of the first read', async () => {
    const qbit = await addClient();
    torrent(qbit, DL, { downloaded: 100 });
    freeleech(TRACKER, T0 - HOUR, T0 + HOUR);
    const { watch } = start();

    await watch.tick();

    expect(kestrel().downloaded).toBe(100);
  });

  it('is measured from the last good read of each client', async () => {
    const a = await addClient('a');
    const b = await addClient('b');
    torrent(a, DL, { downloaded: 100 });
    torrent(b, NEW, { downloaded: 100 });
    const { watch, clock } = start();
    await watch.tick();

    freeleech(TRACKER, T0 + 500, T0 + HOUR);
    b.control.down = true;
    clock.now = T0 + 1000;
    await watch.tick();

    b.control.down = false;
    clock.now = T0 + 2000;
    set(a, DL, { downloaded: 300 });
    set(b, NEW, { downloaded: 600 });
    await watch.tick();

    // The 200 bytes of the first client are free. The 500 bytes of the second one are not.
    expect(kestrel().downloaded).toBe(700);
  });

  it('of one tracker is free for all trackers of the torrent, also after the period ends', async () => {
    const qbit = await addClient();
    torrent(qbit, DL, { downloaded: 100 }, [ANNOUNCE, MERIDIAN]);
    const { watch, clock } = start();
    await watch.tick();

    freeleech('meridian.example', T0 - 1000, T0 + HOUR);
    clock.now = T0 + 1000;
    set(qbit, DL, { downloaded: 600 });
    await watch.tick();
    expect(kestrel().downloaded).toBe(100);
    expect(meridian().downloaded).toBe(100);

    // The domains change, so the period with the free bytes goes to the past.
    announce(qbit, DL, ANNOUNCE);
    clock.now = T0 + 2000;
    await watch.tick();
    set(qbit, DL, { downloaded: 650 });
    clock.now = T0 + 3000;
    await watch.tick();
    expect(kestrel().downloaded).toBe(150);
    expect(meridian().downloaded).toBe(100);

    qbit.torrents.delete(DL);
    await watch.tick();
    expect(kestrel().downloaded).toBe(150);
    expect(meridian().downloaded).toBe(100);
  });

  // The timers below are real.
  it('ends with a timer, also when no client answers', async () => {
    const qbit = await addClient();
    qbit.control.down = true;
    freeleech(TRACKER, Date.now() - 1000, Date.now() + 300);
    const { ratio } = start({ now: Date.now });

    await ratio.evaluate();
    expect(db.data.ratio.trackers[TRACKER]?.freeleech).toBeTruthy();

    await expect.poll(() => db.data.ratio.trackers[TRACKER]?.freeleech ?? null, { timeout: 3000 }).toBeNull();
  });

  it('that ends holds again from the last read', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start({ now: Date.now });
    freeleech(TRACKER, Date.now() - 1000, Date.now() + 1000);
    await watch.tick();
    expect(state()).toBe('held');
    expect(held(ratio)).toEqual([]);
    const reads = qbit.syncs.length;

    await expect.poll(() => held(ratio), { timeout: 5000 }).toEqual([key(DL)]);
    expect(qbit.syncs).toHaveLength(reads);
  });

  it('of a month does not end early', async () => {
    // The time is longer than one timer of Node can wait.
    freeleech(TRACKER, Date.now() - 1000, Date.now() + 29 * 24 * HOUR);
    const { ratio } = start({ now: Date.now });

    await ratio.evaluate();
    await delay(50);

    expect(db.data.ratio.trackers[TRACKER]?.freeleech).toBeTruthy();
  });
});

describe('the writes of the ratio', () => {
  it('save a change of state at once, and wait for the save', async () => {
    const qbit = await addClient();
    torrent(qbit, SEED, { progress: 1, state: 'uploading', uploaded: 400, downloaded: 300 });
    torrent(qbit, DL, { downloaded: 100 });
    const { watch, save, clock } = start();
    await watch.tick();
    expect(state()).toBe('ok');
    const before = save.mock.calls.length;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    save.mockImplementation(() => gate);

    clock.now += 1000;
    set(qbit, DL, { downloaded: 200 });
    let done = false;
    const tick = watch.tick().then(() => (done = true));
    await until(() => save.mock.calls.length > before);
    await delay(50);
    expect(done).toBe(false);

    finish();
    await tick;
    expect(state()).toBe('held');
  });

  it('save at once when a torrent leaves a client', async () => {
    const qbit = await addClient();
    db.data.ratio.rules = [];
    torrent(qbit, SEED, { uploaded: 10 });
    const { watch, save, clock } = start();
    await watch.tick();
    const before = save.mock.calls.length;

    clock.now += 1000;
    qbit.torrents.delete(SEED);
    await watch.tick();

    expect(save.mock.calls.length).toBeGreaterThan(before);
  });

  it('save the other totals one time each minute at most', async () => {
    const qbit = await addClient();
    db.data.ratio.rules = [];
    torrent(qbit, SEED);
    const { watch, save, clock } = start();
    const readAt = async (seconds: number) => {
      clock.now = T0 + seconds * 1000;
      set(qbit, SEED, { uploaded: seconds + 1 });
      await watch.tick();
    };

    for (const seconds of [0, 10, 20, 30]) await readAt(seconds);
    const first = save.mock.calls.length;
    expect(first).toBeLessThanOrEqual(1);

    await readAt(70);
    await readAt(80);
    expect(save.mock.calls.length).toBe(first + 1);
  });
});

describe('the ratio and the watch', () => {
  it('keep reading when the ratio fails', async () => {
    const qbit = await addClient();
    db.data.downloadClients[0]!.trackerSeconds = 1;
    seedBelowLimit(qbit);
    const { watch, save } = start({ save: async () => Promise.reject(new Error('the disk is full')) });

    watch.start();
    await until(() => qbit.syncs.length >= 2);
    await watch.pause();

    expect(save).toHaveBeenCalled();
    await expect(watch.tick()).resolves.toBeUndefined();
  });

  it('keep no announce address and no passkey in the data or in the logs', async () => {
    const qbit = await addClient();
    const hashes = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(40, '0'));
    hashes.forEach((hash, i) => torrent(qbit, hash, { downloaded: 10 }, [`${ANNOUNCE}-${i}`]));
    const { ratio, watch } = start();
    await watch.tick();

    // Half of the torrents leave, and their addresses come as removed trackers.
    for (const hash of hashes.slice(0, 20)) qbit.torrents.delete(hash);
    await watch.tick();

    expect(Object.keys(ratio.held())).toHaveLength(20);
    await closeLog();
    const written = readdirSync(logs.dir, { recursive: true, encoding: 'utf8' })
      .map((name) => join(logs.dir, name))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    expect(written).toContain('sync/maindata');
    const kept = written + JSON.stringify(db.data) + JSON.stringify(ratio.held());
    expect(kept).toContain(TRACKER);
    expect(kept).not.toMatch(/PASSKEY|\/announce/);
  });
});

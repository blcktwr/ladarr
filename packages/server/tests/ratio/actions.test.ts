// With test mode off, the ratio holds and releases torrents in fake qBittorrent clients.
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, open } from '../../src/core/db.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { until } from '../helpers/test-pipeline.ts';
import { addClient, changes, config, DL, gate, held, HOUR, KESTREL, key, lines, MERIDIAN, NEW, recover, SEED, seedBelowLimit, set, start, stopRatios, T0, TAG, tagsOf, torrent, TRACKER } from '../helpers/test-ratio.ts';
import type { Data } from '../../src/types.ts';

let logs: ReturnType<typeof startLogs>;

beforeEach(async () => {
  logs = startLogs();
  await open('unused.json');
  db.data.ratio.testMode = false;
  db.data.ratio.rules = [structuredClone(KESTREL)];
});

afterEach(async () => {
  await stopRatios();
  await logs.stop();
});

const rule = () => db.data.ratio.rules[0]!;
// The change that a route makes: the rule pauses or resumes, and the ratio evaluates at once.
async function enable(ratio: ReturnType<typeof start>['ratio'], enabled: boolean) {
  rule().enabled = enabled;
  await ratio.evaluate();
}

// Kestrel holds the download `DL`.
async function holding(options: { action?: 'throttle' | 'stop'; download?: Parameters<typeof seedBelowLimit>[1]; flavor?: '4' | '5' } = {}) {
  const qbit = await addClient('a', { flavor: options.flavor });
  seedBelowLimit(qbit, options.download);
  rule().action = options.action ?? 'throttle';
  const services = start();
  await services.watch.tick();
  // Without this, a test of a release would pass with no hold.
  if (!db.data.ratio.testMode) expect(tagsOf(qbit)).toContain(TAG);
  return { qbit, ...services };
}

describe('a hold', () => {
  it('saves the old limit, limits the download to 1 KiB/s, and tags it', async () => {
    const { qbit } = await holding({ download: { dl_limit: 5000 } });

    expect(changes(qbit)).toEqual([`setDownloadLimit ${DL} 1024`, `addTags ${DL} ${TAG}`]);
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG, state: 'downloading' });
    expect(qbit.torrents.get(SEED)).toMatchObject({ dl_limit: -1, tags: '' });
    expect(held()).toEqual({ [key(DL)]: { ruleId: 'kestrel', name: 'Nosferatu.1922', action: 'throttle', dlLimit: 5000, at: T0, userPaused: false, recovered: false } });
    const logged = await lines('ratio held a torrent');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ clientId: 'a', hash: DL, name: 'Nosferatu.1922', rule: 'Kestrel', action: 'throttle' });
  });

  it('is not applied again at the next reads', async () => {
    const { qbit, watch } = await holding();

    await watch.tick();
    await watch.tick();

    expect(changes(qbit)).toHaveLength(2);
  });

  it.each(['4', '5'] as const)('stops the download when the rule stops, with a client of version %s', async (flavor) => {
    const { qbit, watch } = await holding({ action: 'stop', flavor });
    await watch.tick();
    await watch.tick();

    const stop = flavor === '5' ? 'stop' : 'pause';
    expect(changes(qbit)).toEqual([`${stop} ${DL}`, `addTags ${DL} ${TAG}`]);
    expect(qbit.torrents.get(DL)).toMatchObject({ state: flavor === '5' ? 'stoppedDL' : 'pausedDL', dl_limit: -1, tags: TAG });
    expect(held()[key(DL)]).toMatchObject({ action: 'stop' });
  });

  it('keeps exactly an old limit of 1 KiB/s', async () => {
    const { qbit, ratio } = await holding({ download: { dl_limit: 1024 } });
    expect(held()[key(DL)]).toMatchObject({ dlLimit: 1024 });

    await enable(ratio, false);

    expect(qbit.torrents.get(DL)!.dl_limit).toBe(1024);
    expect(tagsOf(qbit)).toEqual([]);
    expect(held()).toEqual({});
  });

  it('touches only a download of a tracker of the rule', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    torrent(qbit, NEW, {}, [MERIDIAN]);
    torrent(qbit, 'd'.repeat(40), { state: 'stoppedDL' });
    torrent(qbit, 'e'.repeat(40), { progress: 1, state: 'stalledUP' });
    const { watch } = start();

    await watch.tick();

    expect(Object.keys(held())).toEqual([key(DL)]);
    expect(changes(qbit)).toEqual([`setDownloadLimit ${DL} 1024`, `addTags ${DL} ${TAG}`]);
  });

  it('is applied one time for two clients with one address', async () => {
    const qbit = await addClient('a');
    db.data.downloadClients.push(config('b', qbit.port));
    seedBelowLimit(qbit);
    const { watch } = start();

    await watch.tick();
    await watch.tick();

    expect(Object.keys(held())).toHaveLength(1);
    expect(changes(qbit)).toHaveLength(2);
  });

  it('is saved before the client changes', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const written: Data['ratio']['held'][] = [];
    let savedFirst: boolean | undefined;
    qbit.control.gate = (path) => {
      if (path === 'torrents/setDownloadLimit') savedFirst ??= written.some((records) => records[key(DL)]);
    };
    const { watch } = start({
      save: async () => {
        const records = structuredClone(held());
        await delay(30);
        written.push(records);
      },
    });

    await watch.tick();

    expect(savedFirst).toBe(true);
    expect(changes(qbit)).toHaveLength(2);
  });

  it('does not change the client when the save fails, and holds after a good save', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { watch, save } = start({ save: async () => Promise.reject(new Error('the disk is full')) });

    await watch.tick();
    await watch.tick();

    expect(save).toHaveBeenCalled();
    expect(changes(qbit)).toEqual([]);

    save.mockImplementation(async () => {});
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
  });

  it.each([
    ['torrents/setDownloadLimit', 'throttle'],
    ['torrents/stop', 'stop'],
  ] as const)('keeps the record when %s fails, and applies it at the next read', async (path, action) => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    rule().action = action;
    qbit.control.failing.add(path);
    const { watch } = start();

    await watch.tick();
    await watch.tick();

    expect(held()[key(DL)]).toMatchObject({ action, dlLimit: -1 });
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: -1, state: 'downloading' });

    qbit.control.failing.clear();
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject(action === 'stop' ? { state: 'stoppedDL', tags: TAG } : { dl_limit: 1024, tags: TAG });
    expect(held()[key(DL)]).toMatchObject({ action, dlLimit: -1 });
  });

  it('adds only the tag that is missing', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    qbit.control.failing.add('torrents/addTags');
    const { watch } = start();
    await watch.tick();
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: '' });

    qbit.control.failing.clear();
    qbit.calls.length = 0;
    await watch.tick();

    expect(changes(qbit)).toEqual([`addTags ${DL} ${TAG}`]);
  });

  it('stops again a torrent that the user started in the client', async () => {
    const { qbit, watch } = await holding({ action: 'stop' });
    const record = structuredClone(held()[key(DL)]);

    set(qbit, DL, { state: 'downloading' });
    await watch.tick();

    expect(qbit.torrents.get(DL)!.state).toBe('stoppedDL');
    expect(held()[key(DL)]).toEqual(record);
  });

  it('limits again a download whose limit the user removed', async () => {
    const { qbit, watch } = await holding();

    set(qbit, DL, { dl_limit: -1 });
    await watch.tick();

    expect(qbit.torrents.get(DL)!.dl_limit).toBe(1024);
  });
});

describe('a release', () => {
  it('gives back the old limit, removes only its tag, and deletes the record', async () => {
    const { qbit, watch, save, clock } = await holding({ download: { dl_limit: 5000, tags: 'mine' } });
    let written: Data['ratio']['held'] | undefined;
    save.mockImplementation(async () => {
      written = structuredClone(held());
    });
    qbit.calls.length = 0;

    clock.now += 1000;
    recover(qbit);
    await watch.tick();

    expect(changes(qbit)).toContain(`setDownloadLimit ${DL} 5000`);
    expect(changes(qbit)).toContain(`removeTags ${DL} ${TAG}`);
    expect(qbit.torrents.get(DL)!.dl_limit).toBe(5000);
    expect(tagsOf(qbit)).toEqual(['mine']);
    expect(held()).toEqual({});
    // Saved at once, not after the minute of the other totals.
    expect(written).toEqual({});
    const logged = await lines('ratio released a torrent');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ clientId: 'a', hash: DL, name: 'Nosferatu.1922' });
  });

  it('removes the limit when the torrent had none', async () => {
    const { qbit, watch } = await holding();

    recover(qbit);
    await watch.tick();

    expect(qbit.torrents.get(DL)!.dl_limit).toBe(-1);
  });

  it('keeps a limit that the user set during the hold', async () => {
    const { qbit, watch } = await holding({ download: { dl_limit: 5000 } });

    set(qbit, DL, { dl_limit: 9000 });
    recover(qbit);
    await watch.tick();

    expect(qbit.torrents.get(DL)!.dl_limit).toBe(9000);
    expect(tagsOf(qbit)).toEqual([]);
    expect(held()).toEqual({});
  });

  it('starts a torrent that the hold stopped', async () => {
    const { qbit, watch } = await holding({ action: 'stop' });

    recover(qbit);
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ state: 'downloading', tags: '' });
    expect(held()).toEqual({});
  });

  // The last read is from before the hold, so it does not show what ladarr changed.
  it.each(['throttle', 'stop'] as const)('undoes a hold of the %s action also before the next read', async (action) => {
    const { qbit, ratio } = await holding({ action, download: { dl_limit: 5000 } });

    await enable(ratio, false);

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 5000, state: 'downloading', tags: '' });
    expect(held()).toEqual({});
  });

  it.each([
    ['torrents/setDownloadLimit', 'throttle'],
    ['torrents/removeTags', 'throttle'],
    ['torrents/start', 'stop'],
    ['torrents/removeTags', 'stop'],
  ] as const)('keeps the record until %s succeeds (%s)', async (path, action) => {
    const { qbit, watch, ratio } = await holding({ action, download: { dl_limit: 5000 } });
    await watch.tick();
    qbit.control.failing.add(path);

    await enable(ratio, false);
    await watch.tick();

    expect(held()[key(DL)]).toMatchObject({ dlLimit: 5000 });

    qbit.control.failing.clear();
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 5000, state: 'downloading', tags: '' });
    expect(held()).toEqual({});
  });

  it('that did not end keeps the first old limit when the rule holds again', async () => {
    const { qbit, watch, ratio } = await holding({ download: { dl_limit: 5000 } });
    await watch.tick();
    qbit.control.failing.add('torrents/removeTags');
    await enable(ratio, false);
    qbit.control.failing.clear();

    await enable(ratio, true);
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
    expect(held()[key(DL)]).toMatchObject({ dlLimit: 5000 });

    await enable(ratio, false);
    expect(qbit.torrents.get(DL)!.dl_limit).toBe(5000);
  });

  it('waits for a client that does not answer', async () => {
    const { qbit, watch, ratio } = await holding({ download: { dl_limit: 5000 } });
    qbit.control.down = true;

    await enable(ratio, false);
    await watch.tick();

    expect(held()[key(DL)]).toMatchObject({ dlLimit: 5000 });

    qbit.control.down = false;
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 5000, tags: '' });
    expect(held()).toEqual({});
  });

  it('forgets a torrent that left a client that answers', async () => {
    const { qbit, watch } = await holding();
    qbit.control.down = true;
    qbit.torrents.delete(DL);
    await watch.tick();
    expect(Object.keys(held())).toEqual([key(DL)]);

    qbit.control.down = false;
    await watch.tick();

    expect(held()).toEqual({});
  });

  it('comes with a freeleech, and the hold comes back when it ends', async () => {
    const { qbit, watch, ratio } = await holding();
    db.data.ratio.trackers[TRACKER] = { purchases: [], freeleech: { from: T0 - 1000, until: T0 + HOUR } };
    await ratio.evaluate();
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: -1, tags: '' });
    expect(held()).toEqual({});

    db.data.ratio.trackers[TRACKER]!.freeleech = null;
    await ratio.evaluate();
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
  });
});

describe('test mode', () => {
  it('that goes off holds at once, from the last read', async () => {
    db.data.ratio.testMode = true;
    const { qbit, ratio } = await holding();
    expect(changes(qbit)).toEqual([]);
    const reads = qbit.syncs.length;

    db.data.ratio.testMode = false;
    await ratio.evaluate();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
    expect(Object.keys(held())).toEqual([key(DL)]);
    expect(qbit.syncs).toHaveLength(reads);
  });
});

describe('an action', () => {
  it('is dropped when the rule changes before the client does', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const saving = gate();
    const { ratio, watch, save } = start({ save: () => saving.wait });
    const tick = watch.tick();
    await until(() => save.mock.calls.length > 0);

    const changed = enable(ratio, false);
    saving.open();
    await Promise.all([tick, changed]);
    await watch.tick();

    expect(changes(qbit).filter((call) => /^(setDownloadLimit|addTags|stop) /.test(call))).toEqual([]);
    expect(held()).toEqual({});

    await enable(ratio, true);
    await watch.tick();
    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
  });
});

describe('a tag with no record', () => {
  it.each([
    ['a throttled download', { dl_limit: 1024 }, { dl_limit: -1, state: 'downloading' }],
    ['a stopped download', { state: 'stoppedDL' }, { dl_limit: -1, state: 'downloading' }],
  ])('releases %s that no rule holds, and removes its limit', async (_name, before, after) => {
    db.data.ratio.rules = [];
    const qbit = await addClient();
    torrent(qbit, DL, { tags: TAG, ...before });
    const { watch } = start();

    await watch.tick();
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ tags: '', ...after });
    expect(held()).toEqual({});
    const logged = await lines('ratio recovered a torrent');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ clientId: 'a', hash: DL, name: 'Nosferatu.1922' });
  });

  it('makes a recovered record that stays while a rule holds the torrent', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit, { tags: TAG, dl_limit: 1024 });
    const { watch } = start();

    await watch.tick();
    await watch.tick();

    expect(held()[key(DL)]).toMatchObject({ name: 'Nosferatu.1922', action: 'throttle', dlLimit: -1, userPaused: false, recovered: true });
    expect(qbit.torrents.get(DL)).toMatchObject({ tags: TAG, dl_limit: 1024 });

    recover(qbit);
    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ tags: '', dl_limit: -1 });
    expect(held()).toEqual({});
  });

  const record = { ruleId: 'kestrel', name: 'Nosferatu.1922', action: 'throttle' as const, dlLimit: 5000, at: T0 - HOUR, userPaused: false, recovered: false };

  it('takes the record of a deleted client, with its old limit', async () => {
    db.data.ratio.held[key(DL, 'gone')] = structuredClone(record);
    rule().state = 'held';
    const qbit = await addClient();
    seedBelowLimit(qbit, { tags: TAG, dl_limit: 1024 });
    const { watch, ratio } = start();

    await watch.tick();

    expect(held()).toEqual({ [key(DL)]: expect.objectContaining({ dlLimit: 5000, recovered: false }) });

    await enable(ratio, false);
    expect(qbit.torrents.get(DL)).toMatchObject({ tags: '', dl_limit: 5000 });
  });

  it('does not take the record of a client that is off', async () => {
    db.data.ratio.held[key(DL, 'off')] = structuredClone(record);
    rule().state = 'held';
    db.data.downloadClients.push(config('off', 1, { enabled: false }));
    const qbit = await addClient();
    seedBelowLimit(qbit, { tags: TAG, dl_limit: 1024 });
    const { watch } = start();

    await watch.tick();

    expect(held()[key(DL, 'off')]).toEqual(record);
    expect(held()[key(DL)]).toMatchObject({ recovered: true, dlLimit: -1 });
  });
});

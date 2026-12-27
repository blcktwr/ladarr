// The routes of the ratio, over a ratio that reads fake qBittorrent clients.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { createRatio } from '../../src/library/ratio/ratio.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { addClient, ANNOUNCE, config, DL, held, HOUR, KESTREL, key, MERIDIAN, NEW, SEED, seedBelowLimit, set, start, stopRatios, T0, TAG, torrent, TRACKER } from '../helpers/test-ratio.ts';
import type { ClientRead, Db, Finder, Poller, Queue } from '../../src/types.ts';

let database: Db;
let logs: ReturnType<typeof startLogs>;
let api: Awaited<ReturnType<typeof startTestApp>> | undefined;

beforeEach(async () => {
  logs = startLogs();
  database = await open('unused.json');
});

afterEach(async () => {
  vi.useRealTimers();
  api?.close();
  api = undefined;
  await stopRatios();
  await logs.stop();
});

// The app over one client with a seed of 400 / 1000 and a download of 100 from Kestrel.
async function setup({ rules = [structuredClone(KESTREL)], testMode = false } = {}) {
  db.data.ratio.testMode = testMode;
  db.data.ratio.rules = rules;
  const qbit = await addClient();
  seedBelowLimit(qbit);
  const events = createEvents();
  const published: string[] = [];
  const publish = events.publish;
  events.publish = (type, data) => {
    published.push(type);
    publish(type, data);
  };
  const services = start({ events });
  await services.watch.tick();
  api = await startTestApp({ events, services: { queue: {} as Queue, finder: {} as Finder, poller: {} as Poller, clients: services.clients, ratio: services.ratio } }, database);
  return { qbit, client: api, published, ...services };
}

const view = async () => (await api!.get('/ratio')).body;
const limit = (qbit: Awaited<ReturnType<typeof addClient>>) => qbit.torrents.get(DL)!.dl_limit;
const holds = { dl_limit: 1024, tags: TAG };
const releases = { dl_limit: -1, tags: '' };
// The answer of a route does not have to wait for the client.
const becomes = (qbit: Awaited<ReturnType<typeof addClient>>, fields: typeof holds) => expect.poll(() => qbit.torrents.get(DL), { timeout: 3000 }).toMatchObject(fields);
const NEW_RULE = { name: 'Meridian', domains: ['meridian.example'], holdBelow: 0.8, releaseAbove: 1 };

describe('sign-in', () => {
  it.each([
    ['GET', '/ratio'],
    ['PATCH', '/ratio'],
    ['POST', '/ratio/rules'],
    ['PATCH', '/ratio/rules/kestrel'],
    ['DELETE', '/ratio/rules/kestrel'],
    ['POST', '/ratio/rules/preview'],
    ['PATCH', `/ratio/trackers/${TRACKER}`],
    ['POST', '/ratio/history/move'],
  ])('is necessary for %s %s', async (method, path) => {
    const { client } = await setup();
    const before = structuredClone(db.data.ratio);

    const res = await fetch(`${client.base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify({ testMode: true, ...NEW_RULE }) });

    expect(res.status).toBe(401);
    expect(db.data.ratio).toEqual(before);
  });
});

describe('GET /ratio', () => {
  it('has nothing in a new installation', async () => {
    api = await startTestApp({ services: { queue: {} as Queue, finder: {} as Finder, poller: {} as Poller, clients: createClients(), ratio: createRatio({ clients: createClients(), save: async () => {} }) } }, database);

    const res = await api.get('/ratio');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ testMode: true, rules: [], trackers: [], held: [], clients: [], history: [] });
  });

  it('gives the trackers, the rules, the held torrents, and the last read of each client, in bytes', async () => {
    const { qbit, watch, clock } = await setup();
    torrent(qbit, NEW, { uploaded: 30, downloaded: 0, progress: 1, state: 'uploading' }, [MERIDIAN]);
    clock.now = T0 + 1000;
    await watch.tick();

    const body = await view();

    expect(body.testMode).toBe(false);
    expect(body.rules).toEqual([{ ...KESTREL, state: 'held', torrents: 2, uploaded: 400, downloaded: 1100 }]);
    expect(body.trackers).toHaveLength(2);
    expect(body.trackers).toEqual(expect.arrayContaining([
      { domain: TRACKER, ruleId: 'kestrel', torrents: 2, uploaded: 400, downloaded: 1100, purchases: [], freeleech: null },
      { domain: 'meridian.example', ruleId: null, torrents: 1, uploaded: 30, downloaded: 0, purchases: [], freeleech: null },
    ]));
    expect(body.held).toEqual([{ clientId: 'a', hash: DL, ruleId: 'kestrel', name: 'Nosferatu.1922', progress: 0.4, at: T0, recovered: false }]);
    expect(body.clients).toEqual([{ id: 'a', readAt: T0 + 1000 }]);
    expect(body.history).toEqual([]);
  });

  it('gives the torrents that test mode would hold', async () => {
    await setup({ testMode: true });

    const body = await view();

    expect(body.testMode).toBe(true);
    expect(body.held).toEqual([expect.objectContaining({ clientId: 'a', hash: DL, ruleId: 'kestrel', recovered: false })]);
  });

  it('gives a rule with no torrents, and a client that did not answer yet', async () => {
    const { qbit } = await setup({ rules: [structuredClone(KESTREL), { ...structuredClone(KESTREL), id: 'osprey', name: 'Osprey', domains: ['osprey.example'] }] });
    db.data.downloadClients.push(config('b', 1));
    qbit.control.down = true;

    const body = await view();

    expect(body.rules).toContainEqual(expect.objectContaining({ id: 'osprey', torrents: 0, uploaded: 0, downloaded: 0 }));
    expect(body.clients).toContainEqual({ id: 'b', readAt: null });
  });

  it('gives a tracker with saved purchases and no torrents, and lists an announced one one time', async () => {
    await setup();
    const own = [{ id: 'own', bytes: 5, at: T0 }];
    const purchases = [{ id: 'one', bytes: 30, at: T0 }, { id: 'back', bytes: -10, at: null }];
    db.data.ratio.trackers[TRACKER] = { purchases: own, freeleech: null };
    db.data.ratio.trackers['idle.kestrel.example'] = { purchases, freeleech: null };

    const body = await view();

    expect(body.trackers).toHaveLength(2);
    expect(body.trackers).toEqual(expect.arrayContaining([
      { domain: TRACKER, ruleId: 'kestrel', torrents: 2, uploaded: 405, downloaded: 1100, purchases: own, freeleech: null },
      { domain: 'idle.kestrel.example', ruleId: 'kestrel', torrents: 0, uploaded: 20, downloaded: 0, purchases, freeleech: null },
    ]));
  });

  it('gives a tracker with a saved freeleech and no torrents, but not one with no saved data', async () => {
    await setup();
    const freeleech = { from: T0, until: T0 + HOUR };
    db.data.ratio.trackers['osprey.example'] = { purchases: [], freeleech };
    db.data.ratio.trackers['meridian.example'] = { purchases: [], freeleech: null };

    const body = await view();

    expect(body.trackers).toHaveLength(2);
    expect(body.trackers).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: TRACKER }),
      { domain: 'osprey.example', ruleId: null, torrents: 0, uploaded: 0, downloaded: 0, purchases: [], freeleech },
    ]));
  });

  it('has no announce address, no passkey, and no password, and nor do the other answers', async () => {
    const { client } = await setup();

    const answers = [
      await client.get('/ratio'),
      await client.post('/ratio/rules', { ...NEW_RULE, domains: [MERIDIAN] }),
      await client.post('/ratio/rules/preview', { domains: [ANNOUNCE] }),
      await client.patch(`/ratio/trackers/${TRACKER}`, { addPurchases: [{ id: 'p', bytes: 1 }] }),
      await client.get('/ratio'),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([200, 201, 200, 200, 200]);
    const text = JSON.stringify(answers);
    expect(text).toContain(TRACKER);
    expect(text).not.toMatch(/PASSKEY|\/announce|secret|password/);
    expect(JSON.stringify(db.data.ratio)).not.toMatch(/PASSKEY|\/announce/);
  });
});

describe('PATCH /ratio', () => {
  it('sets test mode off, and holds at once from the last read', async () => {
    const { qbit, client } = await setup({ testMode: true });
    const reads = qbit.syncs.length;
    expect(limit(qbit)).toBe(-1);

    const res = await client.patch('/ratio', { testMode: false });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ testMode: false });
    expect(db.data.ratio.testMode).toBe(false);
    await becomes(qbit, holds);
    expect(qbit.syncs).toHaveLength(reads);
  });

  it.each([{}, { testMode: 'no' }, { testMode: 0 }])('refuses %j', async (body) => {
    const { client } = await setup({ testMode: true });

    const res = await client.patch('/ratio', body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_setting', field: 'testMode' });
    expect(db.data.ratio.testMode).toBe(true);
  });
});

describe('POST /ratio/rules', () => {
  it('adds a rule with the defaults, and keeps only the domain of an announce address', async () => {
    const { client } = await setup({ rules: [] });

    const res = await client.post('/ratio/rules', { name: '  Kestrel ', domains: [ANNOUNCE, ' Kestrel.Example ', 'udp://kestrel.example:1337/announce', TRACKER], holdBelow: 1, releaseAbove: 1.1, state: 'held', id: 'mine' });

    expect(res.status).toBe(201);
    const rule = db.data.ratio.rules[0]!;
    expect(rule).toEqual({ id: expect.any(String), name: 'Kestrel', domains: [TRACKER, 'kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false, action: 'throttle', enabled: true, state: expect.any(String) });
    expect(rule.id).not.toBe('mine');
    expect(res.body.rule).toMatchObject({ id: rule.id, name: 'Kestrel' });
  });

  it('evaluates at once, from the last read', async () => {
    const { qbit, client } = await setup({ rules: [] });
    const reads = qbit.syncs.length;

    const res = await client.post('/ratio/rules', { name: 'Kestrel', domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, action: 'stop' });

    expect(res.status).toBe(201);
    await expect.poll(() => qbit.torrents.get(DL)!.state).toBe('stoppedDL');
    expect(db.data.ratio.rules[0]).toMatchObject({ action: 'stop', state: 'held' });
    expect(qbit.syncs).toHaveLength(reads);
  });

  it.each([
    ['name', { name: '  ' }],
    ['name', { name: 7 }],
    ['domains', { domains: [] }],
    ['domains', { domains: 'meridian.example' }],
    ['domains', { domains: ['meridian'] }],
    ['domains', { domains: ['meridian.example', 'not a domain'] }],
    ['holdBelow', { holdBelow: 0 }],
    ['holdBelow', { holdBelow: '0.8' }],
    ['releaseAbove', { releaseAbove: 0.8 }],
    ['releaseAbove', { releaseAbove: undefined }],
    ['byBuffer', { byBuffer: 'yes' }],
    ['action', { action: 'delete' }],
    ['enabled', { enabled: 'no' }],
  ])('refuses a wrong %s: %j', async (field, change) => {
    const { client } = await setup();

    const res = await client.post('/ratio/rules', { ...NEW_RULE, ...change });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_rule', field });
    expect(db.data.ratio.rules).toHaveLength(1);
  });

  it.each([
    ['the same domain', 'kestrel.example'],
    ['a subdomain', TRACKER],
    ['a parent domain', 'example.kestrel.example'],
  ])('refuses %s of a different rule', async (_name, taken) => {
    // The third case is a new domain that has the domain of a rule under it.
    const own = taken === 'example.kestrel.example' ? 'a.example.kestrel.example' : 'kestrel.example';
    const { client } = await setup({ rules: [{ ...structuredClone(KESTREL), domains: [own] }] });

    const res = await client.post('/ratio/rules', { ...NEW_RULE, domains: ['meridian.example', taken] });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'domain_taken', domain: taken });
    expect(db.data.ratio.rules).toHaveLength(1);
  });

  it('accepts a domain that only ends with the same text', async () => {
    const { client } = await setup();

    const res = await client.post('/ratio/rules', { ...NEW_RULE, domains: ['notkestrel.example'] });

    expect(res.status).toBe(201);
  });
});

describe('PATCH /ratio/rules/:id', () => {
  it('pauses a rule, which releases its torrents, and resumes it', async () => {
    const { qbit, client } = await setup();
    await becomes(qbit, holds);

    const paused = await client.patch('/ratio/rules/kestrel', { enabled: false });

    expect(paused.status).toBe(200);
    expect(paused.body.rule).toMatchObject({ id: 'kestrel', enabled: false, state: 'held' });
    await becomes(qbit, releases);

    expect((await client.patch('/ratio/rules/kestrel', { enabled: true })).status).toBe(200);
    await becomes(qbit, holds);
  });

  it('changes only the fields that it gets', async () => {
    const { client } = await setup();

    const res = await client.patch('/ratio/rules/kestrel', { name: 'Falcon', domains: ['kestrel.example', 'meridian.example'], byBuffer: true, id: 'other', state: 'ok' });

    expect(res.status).toBe(200);
    expect(db.data.ratio.rules).toEqual([{ ...KESTREL, name: 'Falcon', domains: ['kestrel.example', 'meridian.example'], byBuffer: true, state: 'held' }]);
  });

  it.each([
    [{ name: '' }, 400, { error: 'invalid_rule', field: 'name' }],
    [{ releaseAbove: 0.5 }, 400, { error: 'invalid_rule', field: 'releaseAbove' }],
    [{ domains: [] }, 400, { error: 'invalid_rule', field: 'domains' }],
    [{ domains: ['tracker.meridian.example'] }, 409, { error: 'domain_taken', domain: 'tracker.meridian.example' }],
  ])('refuses %j', async (change, status, error) => {
    const rules = [structuredClone(KESTREL), { ...structuredClone(KESTREL), id: 'meridian', name: 'Meridian', domains: ['meridian.example'] }];
    const { client } = await setup({ rules });
    const before = structuredClone(db.data.ratio.rules);

    const res = await client.patch('/ratio/rules/kestrel', change);

    expect(res.status).toBe(status);
    expect(res.body).toEqual(error);
    expect(db.data.ratio.rules).toEqual(before);
  });

  it('answers 404 for a rule that does not exist', async () => {
    const { client } = await setup();

    const res = await client.patch('/ratio/rules/nope', { enabled: false });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
  });
});

describe('DELETE /ratio/rules/:id', () => {
  it('deletes a rule, and releases its torrents', async () => {
    const { qbit, client } = await setup();
    await becomes(qbit, holds);

    expect((await client.del('/ratio/rules/kestrel')).status).toBe(204);

    expect(db.data.ratio.rules).toEqual([]);
    await becomes(qbit, releases);
    await expect.poll(held).toEqual({});
    expect((await client.del('/ratio/rules/kestrel')).status).toBe(404);
  });
});

describe('POST /ratio/rules/preview', () => {
  it('gives the torrents and the bytes of some domains, with the removed torrents and the purchases', async () => {
    const { qbit, client, watch } = await setup();
    qbit.torrents.delete(SEED);
    torrent(qbit, NEW, { uploaded: 30, downloaded: 20 }, [MERIDIAN]);
    await watch.tick();
    db.data.ratio.trackers[TRACKER] = { purchases: [{ id: 'p', bytes: 5, at: T0 }], freeleech: null };
    const before = structuredClone(db.data.ratio.rules);

    const both = await client.post('/ratio/rules/preview', { domains: ['kestrel.example', MERIDIAN] });

    expect(both.status).toBe(200);
    expect(both.body).toEqual({ torrents: 2, uploaded: 435, downloaded: 1120 });
    expect((await client.post('/ratio/rules/preview', { domains: ['nothing.example'] })).body).toEqual({ torrents: 0, uploaded: 0, downloaded: 0 });
    expect(db.data.ratio.rules).toEqual(before);
  });

  it('refuses a domain that is not valid', async () => {
    const { client } = await setup();

    const res = await client.post('/ratio/rules/preview', { domains: ['nope'] });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_rule', field: 'domains' });
  });
});

describe('PATCH /ratio/trackers/:domain', () => {
  const path = `/ratio/trackers/${TRACKER}`;
  const purchases = () => db.data.ratio.trackers[TRACKER]?.purchases ?? [];

  it('adds each purchase one time, also when the browser sends the change again', async () => {
    const { client } = await setup();
    const change = { addPurchases: [{ id: 'one', bytes: 30 }, { id: 'two', bytes: -10 }] };

    const first = await client.patch(path, change);
    const second = await client.patch(path, change);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(purchases()).toEqual([{ id: 'one', bytes: 30, at: expect.any(Number) }, { id: 'two', bytes: -10, at: expect.any(Number) }]);
    expect(second.body.tracker.purchases).toEqual(purchases());
  });

  it('adds and deletes purchases in one change, also two times', async () => {
    const { client } = await setup();
    await client.patch(path, { addPurchases: [{ id: 'one', bytes: 30 }, { id: 'back', bytes: -30 }] });
    const change = { addPurchases: [{ id: 'two', bytes: 40 }], deletePurchases: ['one'] };

    expect((await client.patch(path, change)).status).toBe(200);
    expect((await client.patch(path, change)).status).toBe(200);

    expect(purchases().map(({ id, bytes }) => [id, bytes])).toEqual([['back', -30], ['two', 40]]);
  });

  it('counts the upload at once, and releases', async () => {
    const { qbit, client } = await setup();
    await becomes(qbit, holds);

    expect((await client.patch(path, { addPurchases: [{ id: 'one', bytes: 1000 }] })).status).toBe(200);

    await becomes(qbit, releases);
    expect(db.data.ratio.rules[0]!.state).toBe('ok');
  });

  it('starts a freeleech, which releases at once, and ends it', async () => {
    const { qbit, client, watch, clock } = await setup();
    await becomes(qbit, holds);
    // The route can use the clock of the ratio or the clock of the system, so the first one goes a little ahead.
    clock.now = Date.now() + 5_000;

    const res = await client.patch(path, { freeleechHours: 24 });

    expect(res.status).toBe(200);
    const { from, until } = db.data.ratio.trackers[TRACKER]!.freeleech!;
    expect(until - from).toBe(24 * HOUR);
    expect(Math.abs(from - clock.now)).toBeLessThan(10_000);
    expect(res.body.tracker.freeleech).toEqual({ from, until });
    await becomes(qbit, releases);

    clock.now += 1000;
    expect((await client.patch(path, { freeleechHours: null })).status).toBe(200);
    expect(db.data.ratio.trackers[TRACKER]?.freeleech ?? null).toBeNull();
    await watch.tick();
    await becomes(qbit, holds);
  });

  it('keeps the freeleech when a change does not have it, and takes a domain in any case', async () => {
    const { client } = await setup();
    await client.patch(path, { freeleechHours: 720 });
    const freeleech = db.data.ratio.trackers[TRACKER]!.freeleech;

    const res = await client.patch('/ratio/trackers/Tracker.KESTREL.example', { addPurchases: [{ id: 'one', bytes: 1 }] });

    expect(res.status).toBe(200);
    expect(Object.keys(db.data.ratio.trackers)).toEqual([TRACKER]);
    expect(db.data.ratio.trackers[TRACKER]!.freeleech).toEqual(freeleech);
  });

  it.each([
    ['purchases', { deletePurchases: ['one'] }],
    ['purchases', { addPurchases: [{ id: 'more', bytes: -100 }] }],
    ['addPurchases', { addPurchases: { id: 'two', bytes: 1 } }],
    ['addPurchases', { addPurchases: [1] }],
    ['addPurchases', { addPurchases: [{ id: '', bytes: 1 }] }],
    ['addPurchases', { addPurchases: [{ bytes: 1 }] }],
    ['addPurchases', { addPurchases: [{ id: 'two', bytes: 0 }] }],
    ['addPurchases', { addPurchases: [{ id: 'two', bytes: 1.5 }] }],
    ['addPurchases', { addPurchases: [{ id: 'two', bytes: '1' }] }],
    ['deletePurchases', { deletePurchases: 'one' }],
    ['deletePurchases', { deletePurchases: [1] }],
    ['freeleechHours', { freeleechHours: 0 }],
    ['freeleechHours', { freeleechHours: 721 }],
    ['freeleechHours', { freeleechHours: 1.5 }],
    ['freeleechHours', { freeleechHours: '24' }],
  ])('refuses a wrong %s, and changes nothing: %j', async (field, change) => {
    const { client } = await setup();
    await client.patch(path, { addPurchases: [{ id: 'one', bytes: 30 }, { id: 'back', bytes: -20 }] });
    const before = structuredClone(db.data.ratio.trackers);

    // A good part of the same change is not applied.
    const res = await client.patch(path, { freeleechHours: 1, ...change });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_quota', field });
    expect(db.data.ratio.trackers).toEqual(before);
  });

  it('refuses a domain that is not valid', async () => {
    const { client } = await setup();

    const res = await client.patch('/ratio/trackers/nope', { addPurchases: [{ id: 'one', bytes: 1 }] });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_quota', field: 'domain' });
    expect(db.data.ratio.trackers).toEqual({});
  });
});

describe('the history of a deleted client', () => {
  // What client `gone` counted: a torrent that the new client also has, and one that only the old client had.
  function gone() {
    const total = { domains: [TRACKER], addedOn: 1000, removed: false, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] };
    db.data.ratio.totals[key(SEED, 'gone')] = { ...total, uploaded: 500, downloaded: 300, past: [{ domains: [TRACKER], uploaded: 100, downloaded: 40 }] };
    db.data.ratio.totals[key(NEW, 'gone')] = { ...structuredClone(total), uploaded: 20, downloaded: 30 };
  }

  async function moved({ answers = true } = {}) {
    db.data.ratio.testMode = true;
    db.data.ratio.rules = [structuredClone(KESTREL)];
    gone();
    const qbit = await addClient('b');
    torrent(qbit, SEED, { progress: 1, state: 'uploading', uploaded: 500, downloaded: 300 });
    qbit.control.down = !answers;
    const services = start();
    await services.watch.tick();
    api = await startTestApp({ services: { queue: {} as Queue, finder: {} as Finder, poller: {} as Poller, clients: services.clients, ratio: services.ratio } }, database);
    return { qbit, client: api, ...services };
  }

  const sums = async () => (await view()).rules.map(({ uploaded, downloaded }: { uploaded: number; downloaded: number }) => ({ uploaded, downloaded }))[0];

  it('is listed for each client that is gone, not for one that is off', async () => {
    const { client } = await moved();
    db.data.downloadClients.push(config('off', 1, { enabled: false }));
    db.data.ratio.totals[key(DL, 'off')] = structuredClone(db.data.ratio.totals[key(NEW, 'gone')]!);

    const { body } = await client.get('/ratio');

    expect(body.history).toHaveLength(1);
    expect(body.history[0]).toMatchObject({ clientId: 'gone', torrents: 2 });
  });

  it('moves to the new client, which keeps its counters and adds the old past', async () => {
    const { client, watch } = await moved();
    expect(await sums()).toEqual({ uploaded: 1120, downloaded: 670 });

    const res = await client.post('/ratio/history/move', { from: 'gone', to: 'b' });

    expect(res.status).toBe(200);
    expect(await sums()).toEqual({ uploaded: 620, downloaded: 370 });
    await watch.tick();
    expect(await sums()).toEqual({ uploaded: 620, downloaded: 370 });
    expect((await view()).history).toEqual([]);
    expect(Object.keys(db.data.ratio.totals).filter((name) => name.startsWith('gone:'))).toEqual([]);
  });

  it('is not counted two times when it moves before the first read of the new client', async () => {
    const { qbit, client, watch } = await moved({ answers: false });

    expect((await client.post('/ratio/history/move', { from: 'gone', to: 'b' })).status).toBe(200);
    qbit.control.down = false;
    await watch.tick();

    expect(await sums()).toEqual({ uploaded: 620, downloaded: 370 });
  });

  it.each([
    [{ from: 'b', to: 'b' }, 404, { error: 'not_found' }],
    [{ from: 'nope', to: 'b' }, 404, { error: 'not_found' }],
    [{ from: 'gone', to: 'nope' }, 400, { error: 'invalid_client' }],
    [{ from: 'gone' }, 400, { error: 'invalid_client' }],
  ])('refuses %j', async (body, status, error) => {
    const { client } = await moved();
    const before = structuredClone(db.data.ratio.totals);

    const res = await client.post('/ratio/history/move', body);

    expect(res.status).toBe(status);
    expect(res.body).toEqual(error);
    expect(db.data.ratio.totals).toEqual(before);
  });
});

describe('ratio.changed', () => {
  it('is published after a change that a route makes', async () => {
    const { client, published } = await setup();
    published.length = 0;

    expect((await client.patch('/ratio/rules/kestrel', { enabled: false })).status).toBe(200);

    await expect.poll(() => published, { timeout: 7_000 }).toContain('ratio.changed');
  }, 10_000);

  it('is published 5 seconds apart at least, and the last change is not lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: T0 });
    db.data.downloadClients = [config('a', 1)];
    const times: number[] = [];
    const ratio = createRatio({ clients: createClients(), save: async () => {}, events: { publish: (type: string) => void (type === 'ratio.changed' && times.push(Date.now())) } });
    const read = (uploaded: number) => {
      const list: ClientRead = { clientId: 'a', address: 'http://127.0.0.1:1', torrents: new Map([[SEED, { name: 'Seed', tags: '', uploaded, downloaded: 100, dlLimit: -1, state: 'uploading', progress: 1, addedOn: 1, domains: [TRACKER] }]]) };
      return ratio.read([list]);
    };

    for (const uploaded of [10, 20, 30]) {
      await read(uploaded);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(20_000);
    ratio.stop();

    expect(times.length).toBeGreaterThanOrEqual(1);
    expect(times.length).toBeLessThanOrEqual(2);
    if (times.length === 2) expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(5_000);
    // The change of the third read comes 2 seconds after the first one.
    expect(times.at(-1)).toBeGreaterThanOrEqual(T0 + 2_000);
  });
});

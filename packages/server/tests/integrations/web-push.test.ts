import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { WebhookEventType } from '@ladarr/shared/enums';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyData, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { closeLog, logToFile, recentLogs } from '../../src/core/log.ts';
import { PUSH, pushKeys } from '../../src/core/push.ts';
import { createWebhooks, MAX_ATTEMPTS } from '../../src/core/webhook.ts';
import { createWorker } from '../../src/core/worker.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { pushDeliverHandler } from '../../src/jobs/push-deliver.ts';
import { AUTO_UPGRADE, createQueue, USER_UPGRADE } from '../../src/library/downloads/queue.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { episode, movie, NOW, title } from '../helpers/test-fixtures.ts';
import { startPipeline, until } from '../helpers/test-pipeline.ts';
import { move } from '../helpers/test-queue.ts';
import type { Db, DeliveryPayload, QueueEntry, WebhookEvent } from '../../src/types.ts';

type Seen = { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer };
type Payload = { endpoint: string; event: WebhookEvent };

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// A stand-in for a push service on a local port. `respond` gets the path and returns a status, or "hang" for no answer.
async function startReceiver() {
  const state = { seen: [] as Seen[], respond: (_path: string): number | 'hang' => 201, location: 'http://127.0.0.1:1/elsewhere' };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      state.seen.push({ method: req.method!, path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const answer = state.respond(req.url!);
      if (answer === 'hang') return;
      res.writeHead(answer, answer >= 300 && answer < 400 ? { location: state.location } : {}).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { state, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// A browser that subscribed: its keys, and the subscription that it gives to the server.
function browser(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  const subscription = { endpoint, keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') } };
  // Decrypts the body of a request as the browser does it: RFC 8291, with the aes128gcm coding of RFC 8188.
  const decrypt = (body: Buffer) => {
    const salt = body.subarray(0, 16);
    const idLength = body[20]!;
    const serverKey = body.subarray(21, 21 + idLength);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, serverKey]);
    const secret = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(serverKey), auth, info, 32));
    const expand = (name: string, length: number) => Buffer.from(hkdfSync('sha256', secret, salt, `Content-Encoding: ${name}\0`, length));
    const record = body.subarray(21 + idLength);
    const decipher = createDecipheriv('aes-128-gcm', expand('aes128gcm', 16), expand('nonce', 12));
    decipher.setAuthTag(record.subarray(-16));
    const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
    // The one record holds the data, a delimiter byte of 2, and zeros of padding.
    return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString()) as WebhookEvent & { language: string };
  };
  return { subscription, decrypt };
}

// The claims of a VAPID header, after the check of its signature with the public key of the server.
function vapidClaims(header: string, publicKey: string) {
  const match = /^vapid t=([\w.-]+), ?k=([\w-]+)$/.exec(header);
  expect(match, header).not.toBeNull();
  expect(match![2]).toBe(publicKey);
  const [head, claims, signature] = match![1]!.split('.');
  const point = Buffer.from(publicKey, 'base64url');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  return JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { aud: string; sub: string; exp: number };
}

const jobsOf = (db: Db, type: string = PUSH) => Object.values(db.data.jobs).filter((job) => job.type === type);

// A series with the bell on, and the end of the download of its episode through a queue that has the hook.
const series = () => title({ episodes: [episode(1, 2)], notify: true });
function downloads(deps: Parameters<typeof createWebhooks>[0]) {
  const queue = createQueue(createEvents(), () => {}, createWebhooks(deps).onState);
  const finish = () => move(queue, queue.ensure('tv:1', 1, 2), { stage: 'available' }, 'imported');
  return { queue, finish };
}

const EVENT = {
  schemaVersion: 1,
  id: expect.any(String),
  type: 'title_downloaded',
  timestamp: '2024-06-01T00:00:00.000Z',
  title: { key: 'tv:1', mediaType: 'tv', name: 'Show Name', year: 2020, ids: { tmdb: 1, tvdb: 55, imdb: null } },
  episode: { season: 1, number: 2, name: 'Episode 2' },
  reason: null,
  problem: null,
};

describe('API', () => {
  async function start() {
    const app = await startTestApp();
    closers.push(app.close);
    const subscriptions = () => app.db.data.push.subscriptions;
    const save = (body: unknown) => app.post('/push/subscriptions', body);
    const remove = (body?: unknown) => app.fetchJson('DELETE', '/push/subscriptions', body);
    return { app, subscriptions, save, remove };
  }

  const phone = browser('https://push.example.com/send/phone').subscription;
  const laptop = browser('https://push.example.com/send/laptop').subscription;
  const bytes = (length: number) => Buffer.alloc(length, 1).toString('base64url');

  it('needs a session', async () => {
    const { app, subscriptions } = await start();
    app.db.data.push.subscriptions = [phone];
    const call = async (method: string, path: string, body?: unknown) =>
      (await fetch(`${app.base}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })).status;
    expect(await call('GET', '/push')).toBe(401);
    expect(await call('POST', '/push/subscriptions', laptop)).toBe(401);
    expect(await call('DELETE', '/push/subscriptions', { endpoint: phone.endpoint })).toBe(401);
    expect(subscriptions()).toEqual([phone]);
  });

  it('needs the CSRF token for a change', async () => {
    const { app, subscriptions } = await start();
    app.db.data.push.subscriptions = [phone];
    for (const [method, body] of [['POST', laptop], ['DELETE', { endpoint: phone.endpoint }]] as const) {
      const res = await fetch(`${app.base}/push/subscriptions`, { method, headers: { cookie: app.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid_csrf_token' });
    }
    expect(subscriptions()).toEqual([phone]);
  });

  it('gives the same public key each time, and nothing else', async () => {
    const { app } = await start();
    expect(app.db.data.push).toEqual({ keys: null, subscriptions: [] });
    const first = await app.get('/push');
    expect(first).toEqual({ status: 200, body: { publicKey: expect.any(String) } });
    expect(Buffer.from(first.body.publicKey, 'base64url')).toHaveLength(65);
    expect(await app.get('/push')).toEqual(first);
    expect(app.db.data.push.keys!.publicKey).toBe(first.body.publicKey);
  });

  // The events of a new subscription with no events in the body.
  const bell: WebhookEventType[] = ['title_downloaded'];

  it('saves a subscription as the browser sends it, with the downloads of the titles with the bell', async () => {
    const { save, subscriptions } = await start();
    expect(await save({ endpoint: phone.endpoint, expirationTime: null, keys: phone.keys })).toEqual({ status: 200, body: { events: bell } });
    expect(subscriptions()).toEqual([{ ...phone, events: bell }]);
  });

  it('keeps one subscription for each endpoint', async () => {
    const { save, subscriptions } = await start();
    await save(phone);
    const next = { endpoint: phone.endpoint, keys: laptop.keys };
    expect((await save(next)).status).toBe(200);
    expect(subscriptions()).toEqual([{ ...next, events: bell }]);
    expect((await save(laptop)).status).toBe(200);
    expect(subscriptions()).toEqual([{ ...next, events: bell }, { ...laptop, events: bell }]);
  });

  it('saves the events without duplicates, in a fixed order', async () => {
    const { save, subscriptions } = await start();
    const events = ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted'];
    expect(await save({ ...phone, events: ['torrent_deleted', 'title_downloaded', 'upgraded', 'stuck', 'title_downloaded', 'available', 'stuck'] })).toEqual({ status: 200, body: { events } });
    expect(subscriptions()).toEqual([{ ...phone, events }]);
  });

  it('replaces the events of an endpoint, and keeps them when the body has none', async () => {
    const { save, subscriptions } = await start();
    await save({ ...phone, events: ['stuck', 'available'] });
    expect(await save({ ...phone, events: ['stuck'] })).toEqual({ status: 200, body: { events: ['stuck'] } });
    const next = { endpoint: phone.endpoint, keys: laptop.keys };
    expect(await save(next)).toEqual({ status: 200, body: { events: ['stuck'] } });
    expect(subscriptions()).toEqual([{ ...next, events: ['stuck'] }]);
  });

  it('gives a saved subscription with no events the downloads of the titles with the bell', async () => {
    const { app, save, subscriptions } = await start();
    app.db.data.push.subscriptions = [phone];
    expect(await save(phone)).toEqual({ status: 200, body: { events: bell } });
    expect(subscriptions()).toEqual([{ ...phone, events: bell }]);
  });

  it.each<[string, unknown]>([
    ['that are text', 'stuck'],
    ['that are an object', { stuck: true }],
    ['that are null', null],
    ['with an unknown type', ['stuck', 'test']],
    ['with a value that is not text', ['stuck', 42]],
  ])('refuses events %s, and changes nothing', async (_name, events) => {
    const { app, save, subscriptions } = await start();
    const saved = { ...phone, events: ['available' as const] };
    app.db.data.push.subscriptions = [saved];
    for (const subscription of [{ ...phone, keys: laptop.keys }, laptop]) {
      expect(await save({ ...subscription, events })).toEqual({ status: 400, body: { error: 'invalid_subscription' } });
    }
    expect(subscriptions()).toEqual([saved]);
  });

  it.each<[string, unknown]>([
    ['an empty body', {}],
    ['a list', [phone]],
    ['no endpoint', { keys: phone.keys }],
    ['an endpoint that is not text', { ...phone, endpoint: 42 }],
    ['an endpoint that is not an address', { ...phone, endpoint: 'push.example.com/send' }],
    ['an http endpoint', { ...phone, endpoint: 'http://push.example.com/send' }],
    ['an ftp endpoint', { ...phone, endpoint: 'ftp://push.example.com/send' }],
    ['no keys', { endpoint: phone.endpoint }],
    ['keys that are not an object', { ...phone, keys: 'keys' }],
    ['no p256dh', { ...phone, keys: { auth: phone.keys.auth } }],
    ['no auth', { ...phone, keys: { p256dh: phone.keys.p256dh } }],
    ['a p256dh that is not text', { ...phone, keys: { ...phone.keys, p256dh: 65 } }],
    ['an auth that is not text', { ...phone, keys: { ...phone.keys, auth: ['auth'] } }],
    ['a p256dh that is not base64url', { ...phone, keys: { ...phone.keys, p256dh: '!'.repeat(87) } }],
    ['a p256dh of 64 bytes', { ...phone, keys: { ...phone.keys, p256dh: bytes(64) } }],
    ['a p256dh of 66 bytes', { ...phone, keys: { ...phone.keys, p256dh: bytes(66) } }],
    ['an auth of 15 bytes', { ...phone, keys: { ...phone.keys, auth: bytes(15) } }],
    ['an auth of 17 bytes', { ...phone, keys: { ...phone.keys, auth: bytes(17) } }],
  ])('refuses a subscription with %s', async (_name, body) => {
    const { save, subscriptions } = await start();
    expect(await save(body)).toEqual({ status: 400, body: { error: 'invalid_subscription' } });
    expect(subscriptions()).toEqual([]);
  });

  it('removes a subscription by its endpoint', async () => {
    const { app, remove, subscriptions } = await start();
    app.db.data.push.subscriptions = [phone, laptop];
    expect((await remove({ endpoint: phone.endpoint })).status).toBe(204);
    expect(subscriptions()).toEqual([laptop]);
    expect((await remove({ endpoint: phone.endpoint })).status).toBe(204);
    expect(subscriptions()).toEqual([laptop]);
  });

  it.each([undefined, {}, { endpoint: 42 }, { endpoint: null }])('refuses a removal with the body %j', async (body) => {
    const { app, remove, subscriptions } = await start();
    app.db.data.push.subscriptions = [phone];
    expect(await remove(body)).toEqual({ status: 400, body: { error: 'invalid_subscription' } });
    expect(subscriptions()).toEqual([phone]);
  });
});

describe('keys', () => {
  async function start() {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    return db;
  }

  it('makes the keys on the first use and keeps them', async () => {
    const db = await start();
    const keys = pushKeys();
    expect(Buffer.from(keys.publicKey, 'base64url')).toHaveLength(65);
    expect(Buffer.from(keys.privateKey, 'base64url')).toHaveLength(32);
    expect(db.data.push.keys).toEqual(keys);
    expect(pushKeys()).toEqual(keys);
  });

  it('uses the keys that the data has', async () => {
    const db = await start();
    db.data.push.keys = { publicKey: 'saved-public', privateKey: 'saved-private' };
    expect(pushKeys()).toEqual({ publicKey: 'saved-public', privateKey: 'saved-private' });
  });
});

describe('events', () => {
  it('sends only title_downloaded to a subscription with no events', async () => {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    db.data.webhooks = (['available', 'stuck', 'title_downloaded'] as const).map((type) => ({ id: type, type, url: 'http://receiver.test/hook' }));
    const [phone, laptop] = [browser('https://push.test/phone'), browser('https://push.test/laptop')];
    db.data.push.subscriptions = [phone.subscription, laptop.subscription];
    db.data.titles['tv:1'] = series();
    const { queue, finish } = downloads({ enqueue, now: () => NOW });

    move(queue, queue.ensure('tv:1', 1, 2), { reason: { code: 'file_not_found' } }, 'import blocked');
    expect(jobsOf(db)).toEqual([]);
    finish();
    expect(jobsOf(db).map((job) => job.payload as Payload)).toEqual([
      { endpoint: phone.subscription.endpoint, event: EVENT },
      { endpoint: laptop.subscription.endpoint, event: EVENT },
    ]);
    expect(jobsOf(db, 'webhook.deliver')).toHaveLength(3);
  });

  // One subscription for each selection. Its name is the last part of its endpoint.
  const SELECTIONS: Record<string, WebhookEventType[] | undefined> = {
    old: undefined,
    stuck: ['stuck'],
    completed: ['available'],
    bell: ['title_downloaded'],
    both: ['available', 'title_downloaded'],
    all: ['stuck', 'available', 'title_downloaded'],
  };

  // A download of a title with the bell is one notice, so a subscription with both types gets only "available".
  it.each<[string, boolean, Record<string, WebhookEventType[]>]>([
    ['with the bell', true, { old: ['title_downloaded'], stuck: ['stuck'], completed: ['available'], bell: ['title_downloaded'], both: ['available'], all: ['stuck', 'available'] }],
    ['without the bell', false, { old: [], stuck: ['stuck'], completed: ['available'], bell: [], both: ['available'], all: ['stuck', 'available'] }],
  ])('sends each subscription the events that it has, for a title %s', async (_name, notify, expected) => {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    const types = ['stuck', 'available', 'title_downloaded'] as const;
    db.data.webhooks = types.map((type) => ({ id: type, type, url: 'http://receiver.test/hook' }));
    db.data.push.subscriptions = Object.entries(SELECTIONS).map(([name, events]) => ({ ...browser(`https://push.test/${name}`).subscription, ...(events && { events }) }));
    db.data.titles['tv:1'] = { ...series(), notify };
    const { queue, finish } = downloads({ enqueue, now: () => NOW });

    move(queue, queue.ensure('tv:1', 1, 2), { reason: { code: 'file_not_found' } }, 'import blocked');
    finish();

    const sent = jobsOf(db).map((job) => job.payload as Payload);
    const typesOf = (name: string) => sent.filter((payload) => payload.endpoint.endsWith(`/${name}`)).map((payload) => payload.event.type);
    expect(Object.fromEntries(Object.keys(SELECTIONS).map((name) => [name, typesOf(name)]))).toEqual(expected);
    // The webhooks do not change: each one gets its event.
    expect(jobsOf(db, 'webhook.deliver').map((job) => (job.payload as DeliveryPayload).event.type)).toEqual(notify ? types : ['stuck', 'available']);
  });

  const ALL: WebhookEventType[] = ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted'];
  const webhooksOfAll = () => ALL.map((type) => ({ id: type, type, url: 'http://receiver.test/hook' }));

  it.each([AUTO_UPGRADE, USER_UPGRADE])('sends one upgraded notice to a subscription that has it, after the %s', async (reason) => {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    db.data.webhooks = webhooksOfAll();
    const selections: Record<string, WebhookEventType[]> = { upgraded: ['upgraded'], all: ALL, completed: ['available'], bell: ['title_downloaded'] };
    db.data.push.subscriptions = Object.entries(selections).map(([name, events]) => ({ ...browser(`https://push.test/${name}`).subscription, events }));
    db.data.titles['tv:1'] = series();
    const { queue, finish } = downloads({ enqueue, now: () => NOW });
    const typesOf = (name: string) => jobsOf(db).map((job) => job.payload as Payload).filter((payload) => payload.endpoint.endsWith(`/${name}`)).map((payload) => payload.event.type);
    const sent = () => Object.fromEntries(Object.keys(selections).map((name) => [name, typesOf(name)]));
    const hooks = () => jobsOf(db, 'webhook.deliver').map((job) => (job.payload as DeliveryPayload).event.type).sort();

    // A normal download is not an upgrade.
    finish();
    expect(sent()).toEqual({ upgraded: [], all: ['available'], completed: ['available'], bell: ['title_downloaded'] });
    expect(hooks()).toEqual(['available', 'title_downloaded']);

    db.data.jobs = {};
    expect(queue.request(queue.ensure('tv:1', 1, 2), reason)).toBe(true);
    finish();
    expect(sent()).toEqual({ upgraded: ['upgraded'], all: ['upgraded'], completed: ['available'], bell: ['title_downloaded'] });
    expect(hooks()).toEqual(['available', 'title_downloaded', 'upgraded']);
  });

  it('sends torrent_deleted only to the webhook and the subscription of that type', async () => {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    db.data.webhooks = webhooksOfAll();
    const [phone, laptop] = [browser('https://push.test/phone').subscription, browser('https://push.test/laptop').subscription];
    db.data.push.subscriptions = [{ ...phone, events: ['torrent_deleted'] }, laptop];
    db.data.titles['tv:1'] = series();

    createWebhooks({ enqueue, now: () => NOW }).onDeleted(createQueue(createEvents(), () => {}).ensure('tv:1', 1, 2));

    const event = { ...EVENT, type: 'torrent_deleted' };
    expect(jobsOf(db).map((job) => job.payload)).toEqual([{ endpoint: phone.endpoint, event }]);
    expect(jobsOf(db, 'webhook.deliver').map((job) => job.payload)).toEqual([{ webhookId: 'torrent_deleted', event }]);
  });

  describe('of a series with several episodes', () => {
    // Two series and a movie, with the bell on, and one subscription for each selection.
    async function start(selections: Record<string, WebhookEventType[]>) {
      const db = await open('unused.json');
      Object.assign(db.data, emptyData());
      db.data.webhooks = webhooksOfAll();
      db.data.push.subscriptions = Object.entries(selections).map(([name, events]) => ({ ...browser(`https://push.test/${name}`).subscription, events }));
      const shown = { notify: true, episodes: [episode(1, 1), episode(1, 2), episode(1, 3), episode(2, 1)] };
      db.data.titles = { 'tv:1': title(shown), 'tv:3': title({ ...shown, key: 'tv:3', tmdbId: 3 }), 'movie:2': movie({ notify: true }) };
      const { queue } = downloads({ enqueue, now: () => NOW });
      const add = (season: number | null, number: number | null, reason = 'missing', titleKey = 'tv:1') => {
        const entry = queue.ensure(titleKey, season, number);
        expect(queue.request(entry, reason)).toBe(true);
        return entry;
      };
      const finish = (entry: QueueEntry) => {
        move(queue, entry, { stage: 'available' }, 'imported');
        expect(entry.state.kind).toBe('available');
      };
      const eventsOf = (name: string) => jobsOf(db).map((job) => job.payload as Payload).filter((payload) => payload.endpoint.endsWith(`/${name}`)).map((payload) => payload.event);
      // The type and the episode of each push, such as "stuck 1x2".
      const sent = (name: string) => eventsOf(name).map(label);
      const hooks = (type: string) => jobsOf(db, 'webhook.deliver').map((job) => (job.payload as DeliveryPayload).event).filter((event) => event.type === type).map(label);
      return { queue, add, finish, eventsOf, sent, hooks };
    }
    const label = ({ type, episode }: WebhookEvent) => `${type} ${episode ? `${episode.season}x${episode.number}` : null}`;

    it.each<[string, Parameters<typeof move>[2]]>([
      ['queued', {}],
      ['searching', { stage: 'searching' }],
      ['downloading', { stage: 'downloading' }],
      ['waiting', { branch: 'waiting', reason: { code: 'no_results' } }],
      ['blocked', { reason: { code: 'file_not_found' } }],
      ['paused', { branch: 'paused' }],
    ])('sends one available push for the series, after an episode that is %s', async (kind, change) => {
      const { queue, add, finish, eventsOf } = await start({ completed: ['available'], both: ['available', 'title_downloaded'] });
      const [first, last] = [add(1, 1), add(2, 1)];
      Object.assign(last, { transferHash: 'hash', clientId: 'client' });
      move(queue, last, change, 'arranged');
      expect(last.state.kind).toBe(kind);

      finish(first);
      expect([eventsOf('completed'), eventsOf('both')]).toEqual([[], []]);
      finish(last);
      const event = { ...EVENT, type: 'available', episode: null };
      expect([eventsOf('completed'), eventsOf('both')]).toEqual([[event], [event]]);
    });

    it('does not hold the available push for a cancelled episode, a different series, or a movie', async () => {
      const { queue, add, finish, eventsOf } = await start({ completed: ['available'] });
      const done = add(1, 1);
      move(queue, add(1, 2), { branch: 'cancelled' }, 'cancelled');
      add(1, 1, 'missing', 'tv:3');
      add(null, null, 'missing', 'movie:2');
      finish(done);
      expect(eventsOf('completed')).toEqual([{ ...EVENT, type: 'available', episode: null }]);
    });

    it('sends one more available push for an episode that downloads later', async () => {
      const { add, finish, sent } = await start({ completed: ['available'] });
      for (const entry of [add(1, 1), add(1, 2)]) finish(entry);
      expect(sent('completed')).toEqual(['available null']);
      finish(add(1, 3));
      expect(sent('completed')).toEqual(['available null', 'available null']);
    });

    it.each([AUTO_UPGRADE, USER_UPGRADE])('does not hold the available push of a download for the %s of another episode', async (reason) => {
      const { add, finish, sent } = await start({ completed: ['available'], mixed: ['available', 'upgraded'] });
      const [download, upgrade] = [add(1, 1), add(1, 2, reason)];
      finish(download);
      expect([sent('completed'), sent('mixed')]).toEqual([['available null'], ['available null']]);
      finish(upgrade);
      expect([sent('completed'), sent('mixed')]).toEqual([['available null', 'available null'], ['available null', 'upgraded 1x2']]);
    });

    it.each([
      ['another upgrade', AUTO_UPGRADE],
      ['a download', 'missing'],
    ])('holds the available push of an upgrade for %s', async (_name, reason) => {
      const { add, finish, sent } = await start({ completed: ['available'] });
      const [upgrade, last] = [add(1, 1, AUTO_UPGRADE), add(1, 2, reason)];
      finish(upgrade);
      expect(sent('completed')).toEqual([]);
      finish(last);
      expect(sent('completed')).toEqual(['available null']);
    });

    it('sends the webhooks and the other pushes for each episode', async () => {
      const { queue, add, finish, sent, hooks } = await start({ bell: ['title_downloaded'], stuck: ['stuck'], upgraded: ['upgraded'], mixed: ['available', 'upgraded'] });
      const upgrades = [add(1, 1, AUTO_UPGRADE), add(1, 2, USER_UPGRADE)];
      for (const entry of upgrades) move(queue, entry, { reason: { code: 'file_not_found' } }, 'import blocked');
      for (const entry of upgrades) finish(entry);
      const each = (type: string) => [`${type} 1x1`, `${type} 1x2`];
      expect(sent('bell')).toEqual(each('title_downloaded'));
      expect(sent('stuck')).toEqual(each('stuck'));
      expect(sent('upgraded')).toEqual(each('upgraded'));
      expect(sent('mixed')).toEqual(each('upgraded'));
      for (const type of ['available', 'title_downloaded', 'stuck', 'upgraded']) expect(hooks(type)).toEqual(each(type));
    });

    it('sends the available push of a movie at its import', async () => {
      const { add, finish, sent } = await start({ completed: ['available'] });
      add(1, 1);
      finish(add(null, null, 'missing', 'movie:2'));
      expect(sent('completed')).toEqual(['available null']);
    });
  });
});

describe('delivery', () => {
  // One subscription of a browser, no webhook, and a worker that sends.
  async function deliver() {
    const receiver = await startReceiver();
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    const phone = browser(`${receiver.origin}/push/phone`);
    db.data.push.subscriptions = [phone.subscription];
    db.data.titles['tv:1'] = series();
    const worker = createWorker(async () => {}, pushDeliverHandler({ timeoutMs: 300 }), { tickMs: 15 });
    worker.start();
    closers.push(() => worker.stop());
    const send = downloads({ enqueue: (input) => worker.enqueue(input), now: () => NOW }).finish;
    const jobs = () => jobsOf(db);
    // The test does not wait for the pause between two tries.
    const skipWaits = () => {
      for (const job of jobs()) if (job.state === 'waiting') job.runAt = 0;
      return false;
    };
    return { receiver, db, phone, worker, send, jobs, skipWaits };
  }

  const quiet = () => new Promise((resolve) => setTimeout(resolve, 100));

  it('runs like the webhook delivery', () => {
    expect(PUSH).toBe('push.deliver');
    expect(pushDeliverHandler({})[PUSH]).toMatchObject({ concurrency: 2, separate: true, maxAttempts: MAX_ATTEMPTS });
    expect(jobHandlers({ finder: {} } as never)[PUSH]).toMatchObject({ separate: true, maxAttempts: MAX_ATTEMPTS });
  });

  it('posts the encrypted event with the VAPID header and the TTL, and ends the job', async () => {
    const { receiver, db, phone, send, jobs } = await deliver();
    send();
    await until(() => receiver.state.seen.length === 1 && jobs().length === 0);
    const [seen] = receiver.state.seen;
    expect(seen).toMatchObject({ method: 'POST', path: '/push/phone', headers: { 'content-encoding': 'aes128gcm', ttl: expect.stringMatching(/^\d+$/) } });
    const claims = vapidClaims(seen!.headers.authorization!, db.data.push.keys!.publicKey);
    expect(claims).toMatchObject({ aud: receiver.origin, sub: 'https://github.com/blcktwr/ladarr' });
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    expect(seen!.body.includes('Show Name')).toBe(false);
    expect(phone.decrypt(seen!.body)).toEqual({ ...EVENT, language: 'en' });
    expect(db.data.push.subscriptions).toEqual([phone.subscription]);
  });

  it('sends the language of the settings', async () => {
    const { receiver, db, phone, send } = await deliver();
    db.data.settings.language = 'es';
    send();
    await until(() => receiver.state.seen.length === 1);
    expect(phone.decrypt(receiver.state.seen[0]!.body)).toEqual({ ...EVENT, language: 'es' });
  });

  it('encrypts the same event for each subscription', async () => {
    const { receiver, db, phone, send, jobs } = await deliver();
    const laptop = browser(`${receiver.origin}/push/laptop`);
    db.data.push.subscriptions.push(laptop.subscription);
    send();
    await until(() => receiver.state.seen.length === 2 && jobs().length === 0);
    const bodyOf = (path: string) => receiver.state.seen.find((seen) => seen.path === path)!.body;
    expect(laptop.decrypt(bodyOf('/push/laptop'))).toEqual(phone.decrypt(bodyOf('/push/phone')));
  });

  it.each([404, 410])('removes a subscription that the push service answers with status %i, and ends the job', async (status) => {
    const { receiver, db, send, jobs } = await deliver();
    const laptop = browser(`${receiver.origin}/push/laptop`);
    db.data.push.subscriptions.push(laptop.subscription);
    receiver.state.respond = (path) => (path === '/push/phone' ? status : 201);
    send();
    await until(() => receiver.state.seen.length === 2 && jobs().length === 0);
    expect(db.data.push.subscriptions).toEqual([laptop.subscription]);
  });

  it.each([408, 425, 429, 500, 503])('tries again after status %i, with the same event', async (status) => {
    const { receiver, db, phone, send, jobs, skipWaits } = await deliver();
    receiver.state.respond = () => (receiver.state.seen.length === 1 ? status : 201);
    send();
    await until(() => jobs()[0]?.lastError);
    expect(jobs()[0]).toMatchObject({ state: 'waiting', attempts: 1, lastError: { kind: 'outage' } });
    expect(db.data.push.subscriptions).toHaveLength(1);
    await until(() => skipWaits() || (receiver.state.seen.length === 2 && jobs().length === 0));
    expect(phone.decrypt(receiver.state.seen[1]!.body)).toEqual(phone.decrypt(receiver.state.seen[0]!.body));
  });

  it('tries again when the push service does not answer', async () => {
    const { receiver, db, send, jobs } = await deliver();
    receiver.state.respond = () => 'hang';
    send();
    await until(() => jobs()[0]?.lastError);
    expect(jobs()[0]).toMatchObject({ state: 'waiting', attempts: 1, lastError: { kind: 'outage' } });
    expect(db.data.push.subscriptions).toHaveLength(1);
  });

  it('stops after the attempt limit and keeps the failed job', async () => {
    const { receiver, send, jobs, skipWaits } = await deliver();
    receiver.state.respond = () => 500;
    send();
    await until(() => skipWaits() || jobs()[0]?.state === 'failed');
    await quiet();
    expect(receiver.state.seen).toHaveLength(MAX_ATTEMPTS);
    expect(jobs()[0]).toMatchObject({ state: 'failed', attempts: MAX_ATTEMPTS, lastError: { kind: 'outage' } });
  });

  it.each([400, 401, 403, 413])('does not retry status %i', async (status) => {
    const { receiver, db, send, jobs, skipWaits } = await deliver();
    receiver.state.respond = () => status;
    send();
    await until(() => skipWaits() || jobs()[0]?.state === 'failed');
    await quiet();
    expect(receiver.state.seen).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ state: 'failed', attempts: 1, lastError: { kind: 'invalid_input' } });
    expect(db.data.push.subscriptions).toHaveLength(1);
  });

  it('does not follow a redirect', async () => {
    const { receiver, send, jobs, skipWaits } = await deliver();
    const target = await startReceiver();
    receiver.state.location = `${target.origin}/elsewhere`;
    receiver.state.respond = () => 307;
    send();
    await until(() => skipWaits() || jobs()[0]?.state === 'failed');
    expect(target.state.seen).toEqual([]);
    expect(receiver.state.seen).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ lastError: { kind: 'invalid_input' } });
  });

  it('sends nothing to a subscription that went away while the event waited', async () => {
    const { receiver, db, worker, send, jobs } = await deliver();
    await worker.pause();
    send();
    expect(jobs()).toHaveLength(1);
    db.data.push.subscriptions = [];
    worker.resume();
    await until(() => jobs().length === 0);
    expect(receiver.state.seen).toEqual([]);
  });

  it('sends nothing about a title that was banned while the event waited', async () => {
    const { receiver, db, worker, send, jobs } = await deliver();
    await worker.pause();
    send();
    expect(jobs()).toHaveLength(1);
    db.data.settings.bannedLanguages = ['en'];
    worker.resume();
    await until(() => jobs().length === 0);
    expect(receiver.state.seen).toEqual([]);
    expect(db.data.push.subscriptions).toHaveLength(1);
  });
});

describe('redaction', () => {
  const secret = 'S3CR3T-TOKEN-4711';

  it('keeps the endpoint and the private key out of the log and out of the API answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ladarr-push-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    logToFile(join(dir, 'logs', 'ladarr.log'));
    closers.push(closeLog);

    const receiver = await startReceiver();
    const answers: Record<string, number> = { ok: 201, gone: 410, bad: 400, down: 500 };
    receiver.state.respond = (path) => answers[path.split('/').at(-1)!]!;
    const pipe = await startPipeline({ handlers: () => pushDeliverHandler({ timeoutMs: 300 }) });
    closers.push(() => pipe.stop());
    const api = await pipe.api();
    closers.push(api.close);
    pipe.db.data.titles['tv:1'] = series();

    // The routes get the endpoint too.
    const saved = browser(`https://push.example.com/${secret}`).subscription;
    expect((await api.post('/push/subscriptions', saved)).status).toBe(200);
    expect((await api.post('/push/subscriptions', { ...saved, endpoint: `http://push.example.com/${secret}` })).status).toBe(400);
    expect((await api.fetchJson('DELETE', '/push/subscriptions', { endpoint: saved.endpoint })).status).toBe(204);

    // One subscription for each kind of answer, and one on a port that nobody listens on.
    pipe.db.data.push.subscriptions = [
      ...Object.keys(answers).map((name) => browser(`${receiver.origin}/${secret}/${name}`).subscription),
      browser(`http://127.0.0.1:1/${secret}/refused`).subscription,
    ];
    downloads({ enqueue: (input) => pipe.worker.enqueue(input) }).finish();

    const jobOf = (name: string) => jobsOf(pipe.db).find((job) => (job.payload as Payload).endpoint.endsWith(`/${name}`));
    await until(() => {
      for (const job of jobsOf(pipe.db)) if (job.state === 'waiting') job.runAt = 0;
      return !jobOf('ok') && !jobOf('gone') && jobOf('bad')?.state === 'failed' && (jobOf('down')?.attempts ?? 0) >= 2 && jobOf('refused')?.lastError;
    });

    const key = await api.get('/push');
    expect(key.body).toEqual({ publicKey: pipe.db.data.push.keys!.publicKey });
    const seen: unknown[] = [key.body, jobsOf(pipe.db).map((job) => job.lastError)];
    for (const path of ['/queue/jobs', '/queue', '/system/logs?limit=1000', '/system/logs?limit=1000&kind=requests', '/system/status', '/alerts']) {
      const res = await api.get(path);
      expect(res.status, path).toBe(200);
      seen.push(res.body);
    }
    await closeLog();
    const entries = [...(await recentLogs(1000)), ...(await recentLogs(1000, { kind: 'requests' }))];
    // The log has the requests to the push service, so the check below is not empty.
    expect(entries.find((entry) => (entry as { system?: string }).system === 'Web Push')).toMatchObject({ request: { method: 'POST', url: '[hidden]' } });
    const text = JSON.stringify([...seen, entries]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(pipe.db.data.push.keys!.privateKey);
  }, 20_000);
});

describe('service worker', () => {
  type Listener = (event: unknown) => void;

  // The script in a stand-in for the scope of a service worker. Each load is a new worker, because a browser can stop a
  // worker between two events.
  function load(scope = 'https://host.test/') {
    const shown = Promise.resolve();
    const opened = Promise.resolve(null);
    const showNotification = vi.fn((_title: string, _options: Record<string, unknown>) => shown);
    const openWindow = vi.fn((_url: string) => opened);
    const listeners: Record<string, Listener> = {};
    const global: Record<string, unknown> = {
      registration: { scope, showNotification },
      clients: { openWindow },
      addEventListener: (type: string, listener: Listener) => void (listeners[type] = listener),
      URL,
    };
    global.self = global;
    runInNewContext(readFileSync(new URL('../../../webapp/public/sw.js', import.meta.url), 'utf8'), global);
    const listener = (type: string) => listeners[type] ?? (global[`on${type}`] as Listener | undefined);
    const dispatch = (type: string, event: object) => {
      const waitUntil = vi.fn((_work: unknown) => {});
      listener(type)!({ ...event, waitUntil });
      return waitUntil;
    };
    const push = (payload: unknown) => dispatch('push', { data: { json: () => payload } });
    return { shown, opened, showNotification, openWindow, listener, dispatch, push };
  }

  // A movie has no episode.
  const payload = (language: string, mediaType: 'movie' | 'tv' = 'tv', season = 1, number = 2, type: WebhookEventType = 'title_downloaded') => ({
    schemaVersion: 1,
    id: 'event-1',
    type,
    timestamp: '2024-06-01T00:00:00.000Z',
    title: { key: `${mediaType}:1396`, mediaType, name: 'Title Name', year: 2020, ids: { tmdb: 1396, tvdb: null, imdb: null } },
    episode: mediaType === 'tv' ? { season, number, name: 'Episode 2' } : null,
    reason: null,
    problem: null,
    language,
  });

  it.each([
    ['title_downloaded', 'en', 'tv', 1, 2, 'S01E02: Downloaded'],
    ['title_downloaded', 'es', 'tv', 1, 2, 'S01E02: Descargado'],
    ['title_downloaded', 'en', 'tv', 12, 105, 'S12E105: Downloaded'],
    ['title_downloaded', 'en', 'movie', 0, 0, 'Downloaded'],
    ['title_downloaded', 'es', 'movie', 0, 0, 'Descargado'],
    ['available', 'en', 'tv', 1, 2, 'S01E02: Downloaded'],
    ['available', 'es', 'movie', 0, 0, 'Descargado'],
    ['stuck', 'en', 'tv', 1, 2, 'S01E02: Stuck'],
    ['stuck', 'es', 'tv', 12, 105, 'S12E105: Atascado'],
    ['stuck', 'en', 'movie', 0, 0, 'Stuck'],
    ['stuck', 'es', 'movie', 0, 0, 'Atascado'],
    ['upgraded', 'en', 'tv', 1, 2, 'S01E02: Upgraded'],
    ['upgraded', 'es', 'movie', 0, 0, 'Mejorado'],
    ['torrent_deleted', 'en', 'movie', 0, 0, 'Torrent deleted'],
    ['torrent_deleted', 'es', 'tv', 12, 105, 'S12E105: Torrent borrado'],
  ] as const)('shows the title and the event (%s, %s, %s, season %i, episode %i)', (type, language, mediaType, season, number, body) => {
    const worker = load();
    const waitUntil = worker.push(payload(language, mediaType, season, number, type));
    expect(worker.showNotification.mock.calls).toEqual([['Title Name', expect.objectContaining({ body, tag: 'event-1' })]]);
    expect(waitUntil.mock.calls).toHaveLength(1);
    expect(waitUntil.mock.calls[0]![0]).toBe(worker.shown);
  });

  it.each([
    ['tv', 'https://host.test/'],
    ['tv', 'https://host.test/ladarr/'],
    ['movie', 'https://host.test/ladarr/'],
  ] as const)('opens the page of the %s on a click, under the scope %s', (mediaType, scope) => {
    const first = load(scope);
    first.push(payload('en', mediaType));
    const [name, options] = first.showNotification.mock.calls[0]!;

    const worker = load(scope);
    const notification = { data: null, ...options, title: name, close: vi.fn() };
    const waitUntil = worker.dispatch('notificationclick', { notification });
    expect(notification.close).toHaveBeenCalled();
    expect(worker.openWindow.mock.calls).toEqual([[`${scope}catalog/${mediaType}/1396`]]);
    expect(waitUntil.mock.calls).toHaveLength(1);
    expect(waitUntil.mock.calls[0]![0]).toBe(worker.opened);
  });

  it('has no fetch handler', () => {
    const worker = load();
    expect(worker.listener('push')).toBeTypeOf('function');
    expect(worker.listener('fetch')).toBeUndefined();
  });
});

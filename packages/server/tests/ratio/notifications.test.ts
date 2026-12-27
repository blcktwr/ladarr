// The events of the ratio, from fake qBittorrent clients to the delivery jobs, and to the service worker.
// Test mode sends no hold and no release that it only reports. The other events are facts, so it sends them.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { WebhookEventType } from '@ladarr/shared/enums';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, open } from '../../src/core/db.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { createRatio } from '../../src/library/ratio/ratio.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { until } from '../helpers/test-pipeline.ts';
import { addClient, DL, HOUR, KESTREL, MERIDIAN, NEW, recover, seedBelowLimit, stopRatios, T0, torrent, TRACKER } from '../helpers/test-ratio.ts';
import type { Finder, Queue, WebhookEvent } from '../../src/types.ts';

const TYPES = ['ratio_held', 'ratio_released', 'ratio_error', 'freeleech_ending'] as string[] as WebhookEventType[];

const services: { ratio: ReturnType<typeof createRatio>; watch: ReturnType<typeof createWatch> }[] = [];
let logs: ReturnType<typeof startLogs>;

beforeEach(async () => {
  logs = startLogs();
  await open('unused.json');
  db.data.ratio.testMode = false;
  db.data.ratio.rules = [structuredClone(KESTREL)];
  db.data.webhooks = TYPES.map((type) => ({ id: type, type, url: 'http://receiver.test/hook' }));
});

afterEach(async () => {
  for (const { ratio, watch } of services.splice(0)) {
    await watch.pause();
    ratio.stop();
  }
  await stopRatios();
  await logs.stop();
});

// The ratio gets `enqueue`, as the finder and the poller do, for the delivery jobs of its events.
function start(now: () => number = () => T0) {
  const clients = createClients();
  const deps = { clients, save: async () => {}, now, enqueue };
  const ratio = createRatio(deps);
  const watch = createWatch({ queue: {} as Queue, finder: {} as Finder, clients, ratio, now });
  services.push({ ratio, watch });
  return { ratio, watch };
}

const jobs = (type: 'webhook.deliver' | 'push.deliver') =>
  Object.values(db.data.jobs)
    .filter((job) => job.type === type)
    .map((job) => job.payload as { webhookId?: string; endpoint?: string; event: WebhookEvent });
const events = () => jobs('webhook.deliver').map(({ event }) => event);
const types = () => events().map((event) => event.type as string);
const sent = (type: string) => events().filter((event) => event.type === type);
const about = (name: string, ratio: number) => ({ tracker: { name, ratio: expect.closeTo(ratio, 2) } });

describe('ratio_held', () => {
  it('is one event for the torrents that a rule holds together, with the tracker and its ratio and no title', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    torrent(qbit, NEW);
    const { watch } = start();

    await watch.tick();
    await watch.tick();

    expect(types()).toEqual(['ratio_held']);
    expect(jobs('webhook.deliver')[0]!.webhookId).toBe('ratio_held');
    expect(events()[0]).toMatchObject({ schemaVersion: 1, ...about('Kestrel', 400 / 1100) });
    expect(events()[0]!.title ?? null).toBeNull();
  });

  it('is sent again for a new download, with no change of state', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { watch } = start();
    await watch.tick();

    torrent(qbit, NEW);
    await watch.tick();

    expect(types()).toEqual(['ratio_held', 'ratio_held']);
  });

  it('is sent only when the rule has a torrent to hold', async () => {
    const qbit = await addClient();
    torrent(qbit, 'd'.repeat(40), { progress: 1, state: 'uploading', uploaded: 400, downloaded: 1100 });
    const { watch } = start();
    await watch.tick();
    expect(db.data.ratio.rules[0]!.state).toBe('held');
    expect(types()).toEqual([]);

    torrent(qbit, DL);
    await watch.tick();

    expect(types()).toEqual(['ratio_held']);
  });

  it('is one event for each rule that holds', async () => {
    db.data.ratio.rules.push({ ...structuredClone(KESTREL), id: 'meridian', name: 'Meridian', domains: ['meridian.example'] });
    const qbit = await addClient();
    seedBelowLimit(qbit);
    torrent(qbit, NEW, { uploaded: 20, downloaded: 100 }, [MERIDIAN]);
    const { watch } = start();

    await watch.tick();

    expect(types()).toEqual(['ratio_held', 'ratio_held']);
    expect(events()).toEqual(expect.arrayContaining([expect.objectContaining(about('Kestrel', 400 / 1100)), expect.objectContaining(about('Meridian', 0.2))]));
  });

  it('is not sent again for the holds that a restart finds', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    await start().watch.tick();

    const { watch } = start();
    await watch.tick();
    await watch.tick();

    expect(types()).toEqual(['ratio_held']);
  });
});

describe('ratio_released', () => {
  it('is one event for the torrents that the ratio releases together', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    torrent(qbit, NEW);
    const { watch } = start();
    await watch.tick();

    recover(qbit);
    await watch.tick();
    await watch.tick();

    expect(types()).toEqual(['ratio_held', 'ratio_released']);
    expect(sent('ratio_released')[0]).toMatchObject(about('Kestrel', 2000 / 1100));
  });

  it('is sent when a paused rule releases its torrents, with no change of state', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    db.data.ratio.rules[0]!.enabled = false;
    await ratio.evaluate();

    expect(db.data.ratio.rules[0]!.state).toBe('held');
    expect(types()).toEqual(['ratio_held', 'ratio_released']);
  });

  it('is sent for the release before a client goes off, also in test mode', async () => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();

    db.data.ratio.testMode = true;
    await ratio.suspend('a', async () => void (db.data.downloadClients[0]!.enabled = false));

    expect(types()).toEqual(['ratio_held', 'ratio_released']);
  });
});

describe('test mode', () => {
  it('sends no event for a hold or a release that it only reports', async () => {
    db.data.ratio.testMode = true;
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { ratio, watch } = start();
    await watch.tick();
    recover(qbit);
    await watch.tick();
    expect(types()).toEqual([]);

    // With test mode off, the same rule holds for real.
    Object.assign(db.data.ratio.rules[0]!, { holdBelow: 3, releaseAbove: 4 });
    db.data.ratio.testMode = false;
    await ratio.evaluate();

    expect(types()).toEqual(['ratio_held']);
  });
});

describe('ratio_error', () => {
  it.each([
    ['hold', 'torrents/setDownloadLimit'],
    ['release', 'torrents/removeTags'],
  ])('is one event when a %s fails, also when the next reads try again', async (action, path) => {
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { watch } = start();
    if (action === 'release') {
      await watch.tick();
      recover(qbit);
    }
    qbit.control.failing.add(path);

    await watch.tick();
    await watch.tick();
    await watch.tick();

    expect(sent('ratio_error')).toHaveLength(1);
  });

  it.each([false, true])('is one event when a client stops to answer, and one when it answers again (test mode %s)', async (testMode) => {
    db.data.ratio.testMode = testMode;
    const qbit = await addClient();
    seedBelowLimit(qbit);
    const { watch } = start();
    await watch.tick();
    expect(sent('ratio_error')).toEqual([]);

    qbit.control.down = true;
    await watch.tick();
    await watch.tick();
    expect(sent('ratio_error')).toHaveLength(1);

    qbit.control.down = false;
    await watch.tick();
    await watch.tick();
    expect(sent('ratio_error')).toHaveLength(2);
  });
});

describe('freeleech_ending', () => {
  it.each([false, true])('is one event, one hour before the end, with no client (test mode %s)', async (testMode) => {
    db.data.ratio.testMode = testMode;
    db.data.ratio.totals['gone:hash'] = { domains: [TRACKER], addedOn: 1, removed: true, uploaded: 400, downloaded: 1100, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] };
    db.data.ratio.trackers[TRACKER] = { purchases: [], freeleech: { from: Date.now() - HOUR, until: Date.now() + HOUR + 500 } };
    const { ratio } = start(Date.now);

    await ratio.evaluate();
    expect(types()).toEqual([]);

    await until(() => sent('freeleech_ending').length, 3_000);
    await ratio.evaluate();

    expect(types()).toEqual(['freeleech_ending']);
    // The name of the rule, or the domain.
    expect(events()[0]).toMatchObject({ tracker: { name: expect.stringMatching(/kestrel/i), ratio: expect.closeTo(400 / 1100, 2) } });
  });
});

describe('delivery', () => {
  it('puts the same event in a push job of each subscription that selected its type', async () => {
    const keys = { p256dh: 'p256dh', auth: 'auth' };
    db.data.push.subscriptions = [
      { endpoint: 'https://push.test/phone', keys, events: TYPES },
      // No choice: the titles with the bell only.
      { endpoint: 'https://push.test/laptop', keys },
    ];
    const qbit = await addClient();
    seedBelowLimit(qbit);

    await start().watch.tick();

    expect(jobs('push.deliver')).toEqual([{ endpoint: 'https://push.test/phone', event: events()[0] }]);
  });

  it('saves a webhook and a push subscription of each type of the ratio', async () => {
    const app = await startTestApp();
    try {
      for (const type of TYPES) expect((await app.post('/webhook', { type, url: 'https://receiver.test/hook' })).status, type).toBe(201);
      const keys = { p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') };
      const saved = await app.post('/push/subscriptions', { endpoint: 'https://push.test/phone', keys, events: TYPES });
      expect(saved.status).toBe(200);
      expect([...saved.body.events].sort()).toEqual([...TYPES].sort());
    } finally {
      app.close();
    }
  });
});

describe('service worker', () => {
  const SCOPE = 'https://host.test/ladarr/';

  // Sends one push to a new worker, and returns the notice that it shows.
  function show(payload: object) {
    const showNotification = vi.fn((_title: string, _options: { body: string; tag: string; data: unknown }) => Promise.resolve());
    const openWindow = vi.fn((_url: string) => Promise.resolve(null));
    const listeners: Record<string, (event: unknown) => void> = {};
    const global: Record<string, unknown> = {
      registration: { scope: SCOPE, showNotification },
      clients: { openWindow },
      addEventListener: (type: string, listener: (event: unknown) => void) => void (listeners[type] = listener),
      URL,
    };
    global.self = global;
    runInNewContext(readFileSync(new URL('../../../webapp/public/sw.js', import.meta.url), 'utf8'), global);
    listeners.push!({ data: { json: () => payload }, waitUntil: () => {} });
    const [title, options] = showNotification.mock.calls[0]!;
    const click = () => {
      listeners.notificationclick!({ notification: { ...options, close: () => {} }, waitUntil: () => {} });
      return openWindow.mock.calls[0]?.[0];
    };
    return { title, body: options.body, tag: options.tag, text: `${title}\n${options.body}`, click };
  }

  const push = (type: string, language: string, tracker?: { name: string; ratio: number | null }) => ({
    schemaVersion: 1,
    id: 'event-1',
    type,
    timestamp: '2026-01-01T00:00:00.000Z',
    title: null,
    episode: null,
    reason: null,
    problem: null,
    ...(tracker && { tracker }),
    language,
  });
  const kestrel = { name: 'Kestrel', ratio: 0.36 };

  it.each(TYPES)('shows %s with its tracker, and opens the page Trackers on a click', (type) => {
    for (const language of ['en', 'es']) {
      // A ratio with nothing downloaded has no limit, and it is null in the JSON.
      for (const ratio of [0.36, null]) {
        const notice = show(push(type, language, { name: 'Kestrel', ratio }));
        expect(notice.tag).toBe('event-1');
        expect(notice.text).toContain('Kestrel');
        expect(notice.text).not.toMatch(/undefined|null|NaN|Infinity/);
        expect(notice.click()).toBe(`${SCOPE}trackers`);
      }
    }
  });

  it('has a text for each type in each language', () => {
    const bodies = (language: string) => TYPES.map((type) => show(push(type, language, kestrel)).body);
    for (const language of ['en', 'es']) {
      // A type with no text of its own must not read as a download.
      const download = show({ ...push('title_downloaded', language), title: { name: 'Title Name', mediaType: 'movie', ids: { tmdb: 1 } } }).body;
      expect(new Set([...bodies(language), download]).size).toBe(TYPES.length + 1);
    }
    bodies('en').forEach((body, i) => expect(body).not.toBe(bodies('es')[i]));
  });

  it('shows an error that has no tracker', () => {
    const notice = show(push('ratio_error', 'en'));
    expect(notice.title).toBeTruthy();
    expect(notice.body).toBeTruthy();
    expect(notice.text).not.toMatch(/undefined|null/);
    expect(notice.click()).toBe(`${SCOPE}trackers`);
  });
});

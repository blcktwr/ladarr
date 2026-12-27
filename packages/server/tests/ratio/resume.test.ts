// The paths of ladarr that start a torrent leave a held torrent stopped. A pause in ladarr stays after the release.
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { queueRetryHandler } from '../../src/jobs/queue-retry.ts';
import { createQueue } from '../../src/library/downloads/queue.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { movie } from '../helpers/test-fixtures.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { entryOf } from '../helpers/test-queue.ts';
import { addClient, changes, DL, gate, held, KESTREL, key, recover, seedBelowLimit, start, stopRatios, TAG, tagsOf, type Qbit } from '../helpers/test-ratio.ts';
import type { Db, Finder, Job, Poller, QueueEntry } from '../../src/types.ts';

let database: Db;
let logs: ReturnType<typeof startLogs>;
let api: Awaited<ReturnType<typeof startTestApp>> | undefined;

beforeEach(async () => {
  logs = startLogs();
  database = await open('unused.json');
  db.data.ratio.testMode = false;
  db.data.ratio.rules = [{ ...structuredClone(KESTREL), action: 'stop' }];
  db.data.titles['movie:2'] = movie({ rootId: 'root' });
});

afterEach(async () => {
  api?.close();
  api = undefined;
  await stopRatios();
  await logs.stop();
});

// Kestrel holds the download `DL`, which is the torrent of a target of the queue.
async function setup() {
  const qbit = await addClient();
  seedBelowLimit(qbit);
  const services = start();
  await services.watch.tick();
  const events = createEvents();
  const queue = createQueue(events, () => {});
  return { qbit, events, queue, ...services };
}

async function app({ clients, ratio, queue, events }: Awaited<ReturnType<typeof setup>>) {
  const poller = { transfer: () => undefined } as unknown as Poller;
  api = await startTestApp({ events, services: { queue, clients, ratio, poller, finder: {} as Finder } }, database);
  return api;
}

function target(extra: Partial<Parameters<typeof entryOf>[0]> = {}): QueueEntry {
  return (db.data.queue['movie:2'] = entryOf({ id: 'movie:2', titleKey: 'movie:2', stage: 'downloading', transferHash: DL, clientId: 'a', ...extra }));
}

const stateOf = (qbit: Qbit) => qbit.torrents.get(DL)!.state;
const starts = (qbit: Qbit) => changes(qbit).filter((call) => call.startsWith('start '));
async function release(ratio: ReturnType<typeof start>['ratio']) {
  db.data.ratio.rules[0]!.enabled = false;
  await ratio.evaluate();
}

describe('a pause and a resume in ladarr', () => {
  it('keeps a held torrent stopped after the release when the user paused it', async () => {
    const services = await setup();
    const { qbit, ratio } = services;
    target();
    const client = await app(services);
    expect(stateOf(qbit)).toBe('stoppedDL');

    expect((await client.post('/queue/actions', { action: 'pause', ids: ['movie:2'] })).status).toBe(200);
    expect(held()[key(DL)]).toMatchObject({ userPaused: true });

    await release(ratio);

    expect(stateOf(qbit)).toBe('stoppedDL');
    expect(starts(qbit)).toEqual([]);
    expect(tagsOf(qbit)).toEqual([]);
    expect(held()).toEqual({});
  });

  it('keeps a throttled torrent stopped after the release when the user paused it', async () => {
    db.data.ratio.rules[0]!.action = 'throttle';
    const services = await setup();
    const { qbit, ratio } = services;
    target();
    const client = await app(services);
    expect(tagsOf(qbit)).toEqual([TAG]);

    expect((await client.post('/queue/actions', { action: 'pause', ids: ['movie:2'] })).status).toBe(200);
    expect(held()[key(DL)]).toMatchObject({ userPaused: true });
    await release(ratio);

    expect(qbit.torrents.get(DL)).toMatchObject({ state: 'stoppedDL', dl_limit: -1, tags: '' });
  });

  it('does not start a held torrent at a resume, and starts it at the release', async () => {
    const services = await setup();
    const { qbit, ratio, watch } = services;
    const entry = target();
    const client = await app(services);
    expect((await client.post('/queue/actions', { action: 'pause', ids: ['movie:2'] })).status).toBe(200);

    expect((await client.post('/queue/actions', { action: 'resume', ids: ['movie:2'] })).status).toBe(200);
    await watch.tick();

    expect(entry.state.kind).toBe('downloading');
    expect(held()[key(DL)]).toMatchObject({ userPaused: false });
    expect(stateOf(qbit)).toBe('stoppedDL');
    expect(starts(qbit)).toEqual([]);

    await release(ratio);

    expect(stateOf(qbit)).toBe('downloading');
    expect(held()).toEqual({});
  });

  it('waits for a release that runs on the same torrent', async () => {
    const services = await setup();
    const { qbit, ratio } = services;
    target();
    const client = await app(services);
    expect(stateOf(qbit)).toBe('stoppedDL');
    const starting = gate();
    let reached = false;
    qbit.control.gate = (path) => {
      if (path !== 'torrents/start') return;
      reached = true;
      return starting.wait;
    };

    const releasing = release(ratio);
    await expect.poll(() => reached).toBe(true);
    const pausing = client.post('/queue/actions', { action: 'pause', ids: ['movie:2'] });
    await delay(150);
    starting.open();
    const [answer] = await Promise.all([pausing, releasing]);

    expect(answer.status).toBe(200);
    // The pause is the last thing that the user asked for.
    expect(stateOf(qbit)).toBe('stoppedDL');
  });

  it('starts a torrent that test mode only reports', async () => {
    db.data.ratio.testMode = true;
    const services = await setup();
    const { qbit } = services;
    target();
    const client = await app(services);

    expect((await client.post('/queue/actions', { action: 'pause', ids: ['movie:2'] })).status).toBe(200);
    expect((await client.post('/queue/actions', { action: 'resume', ids: ['movie:2'] })).status).toBe(200);

    expect(stateOf(qbit)).toBe('downloading');
  });
});

describe('ratio.resume', () => {
  it('starts a torrent only when no rule holds it', async () => {
    const { qbit, ratio, clients } = await setup();
    const handle = clients.get('a')!;
    expect(stateOf(qbit)).toBe('stoppedDL');

    await ratio.resume(handle, DL);
    expect(stateOf(qbit)).toBe('stoppedDL');

    await release(ratio);
    await handle.api.setPaused(DL, true);
    await ratio.resume(handle, DL);
    expect(stateOf(qbit)).toBe('downloading');
  });
});

// The retry job and the attach start a torrent that the client keeps stopped. Each one runs for a torrent that a rule
// holds, and for a torrent that the user stopped.
describe.each([
  ['that a rule holds', true, 'stoppedDL'],
  ['that the user stopped', false, 'downloading'],
])('a torrent %s', (_name, holds, state) => {
  async function stopped() {
    if (!holds) db.data.ratio.rules = [];
    const services = await setup();
    services.qbit.torrents.get(DL)!.state = 'stoppedDL';
    expect(Object.keys(held())).toEqual(holds ? [key(DL)] : []);
    return services;
  }

  const run = async ({ clients, ratio, queue, events }: Awaited<ReturnType<typeof setup>>, payload: unknown) => {
    const handler = queueRetryHandler({ queue, clients, ratio, events, finder: {} as Finder, enqueue: () => ({}) as Job });
    await handler.run({ payload } as Job, { signal: new AbortController().signal } as never);
  };

  it(`is ${state} after the check of a blocked download`, async () => {
    const services = await stopped();
    const entry = target({ reason: { code: 'client_unreachable' } });

    await run(services, { entryIds: ['movie:2'], checkDownload: true, revisions: { 'movie:2': entry.revision } });

    expect(entry.state.kind).toBe('downloading');
    expect(stateOf(services.qbit)).toBe(state);
  });

  it(`is ${state} after the retry of an upload`, async () => {
    const services = await stopped();
    const entry = target({
      stage: 'queued',
      release: { guid: 'upload', indexerId: 0, indexerName: 'Upload', title: 'Nosferatu.1922', sizeBytes: 1000, infoHash: DL, link: null, magnet: null, kind: 'single', seeders: null, manual: true, external: false, uploadPath: 'Nosferatu.1922.mkv', uploadOwner: 'a' },
    });

    await run(services, { entryIds: ['movie:2'], uploadHash: DL, uploadAttempt: entry.attempt });

    expect(entry.state.kind).toBe('downloading');
    expect(stateOf(services.qbit)).toBe(state);
  });

  it(`is ${state} after an attach`, async () => {
    const services = await stopped();
    const entry = target({ reason: { code: 'torrent_missing' }, transferHash: null, clientId: null });
    const client = await app(services);
    const preview = await client.post('/queue/entries/movie:2/attach', { hash: DL, preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);

    const answer = await client.post('/queue/entries/movie:2/attach', { hash: DL, version: preview.body.version, confirmOwner: true, confirmTitle: true });

    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(entry.state.kind).toBe('downloading');
    expect(stateOf(services.qbit)).toBe(state);
  });
});

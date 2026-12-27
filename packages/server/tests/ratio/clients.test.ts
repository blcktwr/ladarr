// Before a client goes off, gets deleted, or moves to another address, the ratio releases its torrents.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { startLogs } from '../helpers/test-logs.ts';
import { addClient, DL, gate, held, KESTREL, key, seedBelowLimit, start, startQbit, stopRatios, TAG } from '../helpers/test-ratio.ts';
import type { Db, Finder, Poller, Queue } from '../../src/types.ts';

let database: Db;
let logs: ReturnType<typeof startLogs>;
let api: Awaited<ReturnType<typeof startTestApp>> | undefined;

beforeEach(async () => {
  logs = startLogs();
  database = await open('unused.json');
  db.data.ratio.testMode = false;
  db.data.ratio.rules = [structuredClone(KESTREL)];
});

afterEach(async () => {
  api?.close();
  api = undefined;
  await stopRatios();
  await logs.stop();
});

// Client `a` has a download with a limit of 5000 that Kestrel holds.
async function setup() {
  const qbit = await addClient();
  seedBelowLimit(qbit, { dl_limit: 5000 });
  const services = start();
  await services.watch.tick();
  expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
  const events = createEvents();
  api = await startTestApp({ events, services: { queue: {} as Queue, finder: {} as Finder, poller: {} as Poller, clients: services.clients, ratio: services.ratio } }, database);
  const body = (extra: Record<string, unknown> = {}) => ({ name: 'a', type: 'qbittorrent', host: '127.0.0.1', port: qbit.port, auth: { type: 'password', username: 'admin' }, enabled: true, ...extra });
  return { qbit, client: api, body, ...services };
}

const released = { dl_limit: 5000, tags: '' };

describe('a change of a client', () => {
  it('releases the torrents of a client that is deleted', async () => {
    const { qbit, client, watch } = await setup();

    expect((await client.del('/clients/a')).status).toBe(204);

    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(held()).toEqual({});
    await watch.tick();
    expect(qbit.torrents.get(DL)).toMatchObject(released);
  });

  it('releases the torrents of a client that goes off', async () => {
    const { qbit, client, body, watch } = await setup();

    expect((await client.fetchJson('PUT', '/clients/a', body({ enabled: false }))).status).toBe(200);

    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(held()).toEqual({});
    await watch.tick();
    expect(qbit.torrents.get(DL)).toMatchObject(released);
  });

  it('releases the torrents on the old address when the port changes', async () => {
    const { qbit, client, body, watch } = await setup();
    const moved = await startQbit();

    expect((await client.fetchJson('PUT', '/clients/a', body({ port: moved.port }))).status).toBe(200);

    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(held()).toEqual({});
    await watch.tick();
    expect(qbit.torrents.get(DL)).toMatchObject(released);
  });

  it('releases before the host changes, and holds again at the new address', async () => {
    const { qbit, client, body, watch } = await setup();

    expect((await client.fetchJson('PUT', '/clients/a', body({ host: 'localhost' }))).status).toBe(200);
    expect(qbit.torrents.get(DL)).toMatchObject(released);

    await watch.tick();

    expect(qbit.torrents.get(DL)).toMatchObject({ dl_limit: 1024, tags: TAG });
    expect(held()[key(DL)]).toMatchObject({ dlLimit: 5000, recovered: false });
  });

  it('keeps the holds when another setting changes', async () => {
    const { qbit, client, body } = await setup();
    qbit.calls.length = 0;

    expect((await client.fetchJson('PUT', '/clients/a', body({ name: 'renamed', maxDownloads: 3 }))).status).toBe(200);

    expect(qbit.calls.filter(({ path }) => path.startsWith('torrents/'))).toEqual([]);
    expect(Object.keys(held())).toEqual([key(DL)]);
  });

  it('releases also in test mode', async () => {
    const { qbit, client } = await setup();
    db.data.ratio.testMode = true;

    expect((await client.del('/clients/a')).status).toBe(204);

    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(held()).toEqual({});
  });

  it.each([
    ['is deleted', 204],
    ['goes off', 200],
  ])('continues when a client that does not answer %s, and keeps its record', async (name, status) => {
    const { qbit, client, body } = await setup();
    qbit.control.down = true;

    const answer = name === 'is deleted' ? await client.del('/clients/a') : await client.fetchJson('PUT', '/clients/a', body({ enabled: false }));

    expect(answer.status).toBe(status);
    expect(db.data.downloadClients.filter((item) => item.enabled)).toEqual([]);
    expect(held()[key(DL)]).toMatchObject({ dlLimit: 5000 });
  });

  it('does not hold again while the client is deleted', async () => {
    const { qbit, client, watch } = await setup();
    const removing = gate();
    let reached = false;
    qbit.control.gate = (path) => {
      if (path !== 'torrents/removeTags') return;
      reached = true;
      return removing.wait;
    };

    const deleting = client.del('/clients/a');
    await expect.poll(() => reached).toBe(true);
    // A read of the watch that runs while the release waits.
    const reads = qbit.syncs.length;
    const tick = watch.tick();
    await expect.poll(() => qbit.syncs.length).toBeGreaterThan(reads);
    removing.open();
    await Promise.all([deleting, tick]);

    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(held()).toEqual({});
  });
});

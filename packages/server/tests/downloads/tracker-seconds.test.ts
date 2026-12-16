import { afterEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';
import type { ClientConfig, Data } from '../../src/types.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>> | undefined;
afterEach(async () => {
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
});

// A valid client body. The password is left out, so a saved client keeps the stored one.
const client = (port: number, extra = {}) => ({ name: 'Main', type: 'qbittorrent', host: '127.0.0.1', port, auth: { type: 'password', username: 'admin' }, enabled: true, ...extra });

async function start() {
  pipe = await startPipeline();
  api = await pipe.api();
  return pipe.db.data.downloadClients[0]!.id;
}

describe('client tracker seconds over the API', () => {
  it('lists the tracker seconds of each client', async () => {
    await start();
    expect((await api!.get('/clients')).body.clients[0].trackerSeconds).toBe(2);
  });

  it('saves the tracker seconds of a client', async () => {
    const id = await start();
    const saved = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: 30 }));
    expect(saved.status).toBe(200);
    expect(saved.body.client.trackerSeconds).toBe(30);
    expect((await api!.get('/clients')).body.clients[0].trackerSeconds).toBe(30);
    expect(pipe!.db.data.downloadClients[0]!.trackerSeconds).toBe(30);
  });

  it('keeps the tracker seconds when the body leaves them out', async () => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: 30 }));
    const renamed = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { name: 'Renamed' }));
    expect(renamed.status).toBe(200);
    expect(renamed.body.client).toMatchObject({ name: 'Renamed', trackerSeconds: 30 });
    expect((await api!.get('/clients')).body.clients[0].trackerSeconds).toBe(30);
  });

  it('gives 2 to a saved client that has no value, when the body leaves it out', async () => {
    const id = await start();
    delete (pipe!.db.data.downloadClients[0] as Partial<ClientConfig>).trackerSeconds;
    const saved = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port));
    expect(saved.status).toBe(200);
    expect(saved.body.client.trackerSeconds).toBe(2);
  });

  it('adds a client with tracker seconds, and 2 when the body leaves them out', async () => {
    await start();
    const withValue = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Slow', trackerSeconds: 600 }));
    expect(withValue.status).toBe(201);
    expect(withValue.body.client.trackerSeconds).toBe(600);
    const without = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Default' }));
    expect(without.status).toBe(201);
    expect(without.body.client.trackerSeconds).toBe(2);
    expect(pipe!.db.data.downloadClients.map((item) => item.trackerSeconds)).toEqual([2, 600, 2]);
  });

  it.each([1, 3600])('accepts %s', async (value) => {
    const id = await start();
    const saved = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: value }));
    expect(saved.status).toBe(200);
    expect(saved.body.client.trackerSeconds).toBe(value);
    const added = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Added', trackerSeconds: value }));
    expect(added.status).toBe(201);
    expect(added.body.client.trackerSeconds).toBe(value);
  });

  it.each([0, 3601, 1.5, 'abc'])('refuses %j, and keeps the saved value', async (value) => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: 30 }));

    const rejected = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: value }));
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ error: 'invalid_setting', field: 'trackerSeconds' });
    expect(pipe!.db.data.downloadClients[0]!.trackerSeconds).toBe(30);

    const refused = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Added', trackerSeconds: value }));
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'invalid_setting', field: 'trackerSeconds' });
    expect(pipe!.db.data.downloadClients).toHaveLength(1);
  });

  it('gives the same error status for a wrong tracker seconds as for a wrong max downloads', async () => {
    const id = await start();
    const wrongMax = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { maxDownloads: 101 }));
    const wrongSeconds = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { trackerSeconds: 0 }));
    expect(wrongSeconds.status).toBe(wrongMax.status);
  });
});

describe('client tracker seconds in an older database', () => {
  const saved = (extra: object = {}) => ({ id: 'c1', name: 'Main', type: 'qbittorrent', host: '127.0.0.1', port: 8080, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, ...extra });

  it('gives 2 to a saved client with no value, and keeps a saved value', () => {
    const data = withDefaults({ ...emptyData(), downloadClients: [saved(), saved({ id: 'c2', trackerSeconds: 45 })] } as unknown as Data);
    expect(data.downloadClients.map((item) => item.trackerSeconds)).toEqual([2, 45]);
  });

  it('gives 2 to the client that the old settings make', () => {
    const data = withDefaults({ ...emptyData(), downloadClient: { url: 'http://nas:8080', username: 'admin', password: 'secret', downloadPath: '/data/downloads' } } as unknown as Data);
    expect(data.downloadClients).toHaveLength(1);
    expect(data.downloadClients[0]!.trackerSeconds).toBe(2);
  });
});

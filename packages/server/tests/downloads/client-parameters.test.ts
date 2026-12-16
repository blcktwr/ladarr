import { afterEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { parse, view } from '../../src/helpers/clients.ts';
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

const DEFAULTS = { maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true };

// The three settings that hold a whole number, with their default, a saved value that is not the default, and their top limit.
const NUMBERS = [
  { field: 'pollSeconds', fallback: 10, saved: 30, max: 3600 },
  { field: 'timeoutSeconds', fallback: 15, saved: 20, max: 3600 },
  { field: 'rereadMinutes', fallback: 15, saved: 45, max: 1440 },
] as const;
const FLAGS = ['replaceDeleted', 'deleteFiles'] as const;

describe.each(NUMBERS)('client $field over the API', ({ field, fallback, saved, max }) => {
  const saveable = (port: number, value: unknown, extra = {}) => client(port, { [field]: value, ...extra });

  it('lists the value of each client', async () => {
    await start();
    expect((await api!.get('/clients')).body.clients[0][field]).toBe(fallback);
  });

  it('saves the value of a client', async () => {
    const id = await start();
    const result = await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, saved));
    expect(result.status).toBe(200);
    expect(result.body.client[field]).toBe(saved);
    expect((await api!.get('/clients')).body.clients[0][field]).toBe(saved);
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(saved);
  });

  it('keeps the saved value when the body leaves it out', async () => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, saved));
    const renamed = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { name: 'Renamed' }));
    expect(renamed.status).toBe(200);
    expect(renamed.body.client).toMatchObject({ name: 'Renamed', [field]: saved });
    expect((await api!.get('/clients')).body.clients[0][field]).toBe(saved);
  });

  it('gives the default to a saved client that has no value, when the body leaves it out', async () => {
    const id = await start();
    delete (pipe!.db.data.downloadClients[0] as Partial<ClientConfig>)[field];
    const result = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port));
    expect(result.status).toBe(200);
    expect(result.body.client[field]).toBe(fallback);
  });

  it('adds a client with the value, and with the default when the body leaves it out', async () => {
    await start();
    const withValue = await api!.post('/clients', saveable(pipe!.qbit.port, saved, { name: 'Custom' }));
    expect(withValue.status).toBe(201);
    expect(withValue.body.client[field]).toBe(saved);
    const without = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Default' }));
    expect(without.status).toBe(201);
    expect(without.body.client[field]).toBe(fallback);
    expect(pipe!.db.data.downloadClients.map((item) => item[field])).toEqual([fallback, saved, fallback]);
  });

  it.each([1, max])('accepts %s', async (value) => {
    const id = await start();
    const result = await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, value));
    expect(result.status).toBe(200);
    expect(result.body.client[field]).toBe(value);
    const added = await api!.post('/clients', saveable(pipe!.qbit.port, value, { name: 'Added' }));
    expect(added.status).toBe(201);
    expect(added.body.client[field]).toBe(value);
  });

  it.each([0, -1, max + 1, 1.5, 'abc', true, []])('refuses %j, and keeps the saved value', async (value) => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, saved));

    const rejected = await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, value));
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ error: 'invalid_setting', field });
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(saved);

    const refused = await api!.post('/clients', saveable(pipe!.qbit.port, value, { name: 'Added' }));
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'invalid_setting', field });
    expect(pipe!.db.data.downloadClients).toHaveLength(1);
  });

  it('gives the same error status as a wrong max downloads', async () => {
    const id = await start();
    const wrongMax = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { maxDownloads: 101 }));
    const wrong = await api!.fetchJson('PUT', `/clients/${id}`, saveable(pipe!.qbit.port, 0));
    expect(wrong.status).toBe(wrongMax.status);
  });

  it('checks the value in the two test routes', async () => {
    const id = await start();
    const body = (value: unknown) => ({ ...saveable(pipe!.qbit.port, value), auth: { type: 'password', username: 'admin', password: 'secret' } });
    for (const value of [0, max + 1, 1.5, 'abc']) {
      const form = await api!.post('/clients/test', body(value));
      expect(form.status).toBe(400);
      expect(form.body).toEqual({ error: 'invalid_setting', field });
      const savedClient = await api!.post(`/clients/${id}/test`, body(value));
      expect(savedClient.status).toBe(400);
      expect(savedClient.body).toEqual({ error: 'invalid_setting', field });
    }
    for (const value of [1, max]) {
      expect((await api!.post('/clients/test', body(value))).body).toMatchObject({ ok: true });
      expect((await api!.post(`/clients/${id}/test`, body(value))).body).toMatchObject({ ok: true });
    }
  });
});

describe.each(FLAGS)('client %s over the API', (field) => {
  it('is on by default', async () => {
    await start();
    expect((await api!.get('/clients')).body.clients[0][field]).toBe(true);
    const added = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Default' }));
    expect(added.body.client[field]).toBe(true);
  });

  it('saves both values of the flag', async () => {
    const id = await start();
    const off = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { [field]: false }));
    expect(off.status).toBe(200);
    expect(off.body.client[field]).toBe(false);
    expect((await api!.get('/clients')).body.clients[0][field]).toBe(false);
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(false);
    const on = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { [field]: true }));
    expect(on.body.client[field]).toBe(true);
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(true);
  });

  it('keeps an off flag when the body leaves it out', async () => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { [field]: false }));
    const renamed = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { name: 'Renamed' }));
    expect(renamed.status).toBe(200);
    expect(renamed.body.client).toMatchObject({ name: 'Renamed', [field]: false });
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(false);
  });

  it('gives the default to a saved client that has no value, when the body leaves it out', async () => {
    const id = await start();
    delete (pipe!.db.data.downloadClients[0] as Partial<ClientConfig>)[field];
    const result = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port));
    expect(result.status).toBe(200);
    expect(result.body.client[field]).toBe(true);
  });

  it('adds a client with the flag off', async () => {
    await start();
    const added = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Off', [field]: false }));
    expect(added.status).toBe(201);
    expect(added.body.client[field]).toBe(false);
    expect(pipe!.db.data.downloadClients.map((item) => item[field])).toEqual([true, false]);
  });

  it.each(['yes', 'false', 1, 0, []])('refuses %j, and keeps the saved value', async (value) => {
    const id = await start();
    await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { [field]: false }));

    const rejected = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, { [field]: value }));
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ error: 'invalid_setting', field });
    expect(pipe!.db.data.downloadClients[0]![field]).toBe(false);

    const refused = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Added', [field]: value }));
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'invalid_setting', field });
    expect(pipe!.db.data.downloadClients).toHaveLength(1);
  });

  it('checks the value in the two test routes', async () => {
    const id = await start();
    const body = (value: unknown) => client(pipe!.qbit.port, { [field]: value, auth: { type: 'password', username: 'admin', password: 'secret' } });
    for (const value of ['yes', 1]) {
      const form = await api!.post('/clients/test', body(value));
      expect(form.status).toBe(400);
      expect(form.body).toEqual({ error: 'invalid_setting', field });
      const savedClient = await api!.post(`/clients/${id}/test`, body(value));
      expect(savedClient.status).toBe(400);
      expect(savedClient.body).toEqual({ error: 'invalid_setting', field });
    }
    for (const value of [true, false]) {
      expect((await api!.post('/clients/test', body(value))).body).toMatchObject({ ok: true });
      expect((await api!.post(`/clients/${id}/test`, body(value))).body).toMatchObject({ ok: true });
    }
  });
});

describe('client parameters together', () => {
  const VALUES = { maxDownloads: 3, trackerSeconds: 5, pollSeconds: 6, timeoutSeconds: 7, rereadMinutes: 8, replaceDeleted: false, deleteFiles: false };

  it('saves the seven settings of a client in one call, and lists them', async () => {
    const id = await start();
    const result = await api!.fetchJson('PUT', `/clients/${id}`, client(pipe!.qbit.port, VALUES));
    expect(result.status).toBe(200);
    expect(result.body.client).toMatchObject(VALUES);
    expect((await api!.get('/clients')).body.clients[0]).toMatchObject(VALUES);
    expect(pipe!.db.data.downloadClients[0]).toMatchObject(VALUES);
  });

  it('adds a client with the seven settings in one call', async () => {
    await start();
    const added = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Custom', ...VALUES }));
    expect(added.status).toBe(201);
    expect(added.body.client).toMatchObject(VALUES);
    expect(pipe!.db.data.downloadClients[1]).toMatchObject(VALUES);
  });

  it('gives the defaults to a client that is added with none of them', async () => {
    await start();
    const added = await api!.post('/clients', client(pipe!.qbit.port, { name: 'Plain' }));
    expect(added.status).toBe(201);
    expect(added.body.client).toMatchObject(DEFAULTS);
  });

  it('does not show a secret in the list', async () => {
    await start();
    const body = (await api!.get('/clients')).body;
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});

describe('parse and view of the client parameters', () => {
  const body = (extra = {}) => ({ name: 'Main', type: 'qbittorrent', host: '127.0.0.1', port: 8080, auth: { type: 'password', username: 'admin', password: 'secret' }, ...extra });
  const existing = (extra = {}): ClientConfig => ({ id: 'c1', name: 'Main', type: 'qbittorrent', host: '127.0.0.1', port: 8080, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, ...DEFAULTS, ...extra });

  it('uses the default of each setting when the body and the saved client have none', () => {
    expect(parse(body())).toMatchObject({ config: DEFAULTS });
  });

  it('takes the value of the body before the saved value', () => {
    const saved = existing({ pollSeconds: 20, timeoutSeconds: 21, rereadMinutes: 22, replaceDeleted: false, deleteFiles: false });
    expect(parse(body({ pollSeconds: 5, timeoutSeconds: 6, rereadMinutes: 7, replaceDeleted: true, deleteFiles: true }), saved)).toMatchObject({ config: { pollSeconds: 5, timeoutSeconds: 6, rereadMinutes: 7, replaceDeleted: true, deleteFiles: true } });
  });

  it('takes the saved value when the body has none, and an off flag stays off', () => {
    const saved = existing({ pollSeconds: 20, timeoutSeconds: 21, rereadMinutes: 22, replaceDeleted: false, deleteFiles: false });
    expect(parse(body(), saved)).toMatchObject({ config: { pollSeconds: 20, timeoutSeconds: 21, rereadMinutes: 22, replaceDeleted: false, deleteFiles: false } });
  });

  it.each([
    ['pollSeconds', 0],
    ['pollSeconds', 3601],
    ['timeoutSeconds', 0],
    ['timeoutSeconds', 3601],
    ['rereadMinutes', 0],
    ['rereadMinutes', 1441],
    ['rereadMinutes', 2.5],
    ['replaceDeleted', 'true'],
    ['deleteFiles', 1],
  ])('names the field when %s is %j', (field, value) => {
    expect(parse(body({ [field]: value }))).toEqual({ invalid: field });
    expect(parse(body({ [field]: value }), existing())).toEqual({ invalid: field });
  });

  it('shows the five settings in the view of a client, with no secret', () => {
    const shown = view({ ...existing(), pollSeconds: 11, timeoutSeconds: 12, rereadMinutes: 13, replaceDeleted: false, deleteFiles: false });
    expect(shown).toMatchObject({ pollSeconds: 11, timeoutSeconds: 12, rereadMinutes: 13, replaceDeleted: false, deleteFiles: false });
    expect(JSON.stringify(shown)).not.toContain('secret');
  });
});

describe('client parameters in an older database', () => {
  const saved = (extra: object = {}) => ({ id: 'c1', name: 'Main', type: 'qbittorrent', host: '127.0.0.1', port: 8080, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, ...extra });

  it('gives the defaults to a saved client with no value, and keeps the saved values', () => {
    const custom = { pollSeconds: 30, timeoutSeconds: 20, rereadMinutes: 45, replaceDeleted: false, deleteFiles: false };
    const data = withDefaults({ ...emptyData(), downloadClients: [saved(), saved({ id: 'c2', ...custom })] } as unknown as Data);
    expect(data.downloadClients[0]).toMatchObject(DEFAULTS);
    expect(data.downloadClients[1]).toMatchObject(custom);
  });

  it('gives the defaults to the client that the old settings make', () => {
    const data = withDefaults({ ...emptyData(), downloadClient: { url: 'http://nas:8080', username: 'admin', password: 'secret', downloadPath: '/data/downloads' } } as unknown as Data);
    expect(data.downloadClients).toHaveLength(1);
    expect(data.downloadClients[0]).toMatchObject(DEFAULTS);
  });

  it('gives the missing settings only to the client that lacks them', () => {
    const data = withDefaults({ ...emptyData(), downloadClients: [saved({ pollSeconds: 30, deleteFiles: false })] } as unknown as Data);
    expect(data.downloadClients[0]).toMatchObject({ ...DEFAULTS, pollSeconds: 30, deleteFiles: false });
  });
});

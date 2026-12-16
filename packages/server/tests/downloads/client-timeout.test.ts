import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, createQbittorrent } from '../../src/library/downloads/qbittorrent.ts';
import { startFakeQbit } from '../helpers/test-qbit.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';
import type { ClientConfig } from '../../src/types.ts';

let fake: Awaited<ReturnType<typeof startFakeQbit>>;
const config = (overrides: Partial<ClientConfig> = {}): ClientConfig => ({ id: 'c1', name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: fake.port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true, ...overrides });

beforeEach(async () => {
  fake = await startFakeQbit();
});
afterEach(() => fake.close());

describe('request timeout of the client', () => {
  it('gives up on a request that the client answers after the timeout of the config', async () => {
    fake.control.delayInfoMs = 2_500;
    const started = Date.now();
    const error = await createQbittorrent(config({ timeoutSeconds: 1 })).list().catch((e) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error.code).toBe('unreachable');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('waits for a request that the client answers before the timeout of the config', async () => {
    const client = createQbittorrent(config({ timeoutSeconds: 3 }));
    await client.add({ magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}` });
    fake.control.delayInfoMs = 1_200;
    const list = await client.list();
    expect(list.map((torrent) => torrent.hash)).toEqual(['a'.repeat(40)]);
  });

  it('uses the option timeoutMs before the timeout of the config', async () => {
    fake.control.delayInfoMs = 1_000;
    const started = Date.now();
    const error = await createQbittorrent(config({ timeoutSeconds: 3600 }), { timeoutMs: 100 }).list().catch((e) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(900);
  });

  it('lets the option timeoutMs wait longer than the timeout of the config', async () => {
    fake.control.delayInfoMs = 1_500;
    const list = await createQbittorrent(config({ timeoutSeconds: 1 }), { timeoutMs: 5_000 }).list();
    expect(list).toEqual([]);
  });
});

describe('request timeout of a saved client', () => {
  it('reads the timeout from the saved config each time the client is used', async () => {
    const pipe = await startPipeline();
    try {
      pipe.qbit.control.delayInfoMs = 1_500;
      pipe.db.data.downloadClients[0]!.timeoutSeconds = 1;
      const slow = await pipe.clients.get('client-1')!.api.list().catch((e) => e);
      expect(slow).toMatchObject({ code: 'unreachable' });
      pipe.db.data.downloadClients[0]!.timeoutSeconds = 5;
      expect(await pipe.clients.get('client-1')!.api.list()).toEqual([]);
    } finally {
      await pipe.stop();
    }
  });
});

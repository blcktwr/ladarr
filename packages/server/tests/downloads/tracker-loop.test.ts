import { afterEach, describe, expect, it } from 'vitest';
import { startPipeline, until } from '../helpers/test-pipeline.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
let api: Awaited<ReturnType<Awaited<ReturnType<typeof startPipeline>>['api']>> | undefined;
afterEach(async () => {
  api?.close();
  await pipe?.stop();
  pipe = api = undefined;
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The timers are real. The loop of the client waits `trackerSeconds` after each read.
describe('the loop of the watch', () => {
  it('reads the client once for each tracker second, and stops when it is told to stop', async () => {
    pipe = await startPipeline();
    pipe.db.data.downloadClients[0]!.trackerSeconds = 1;

    pipe.watch.start();
    await wait(3_300);
    const reads = pipe.qbit.syncs.length;
    // The first read has no wait, so the reads are at about 0, 1, 2, and 3 seconds. The default of 2 seconds gives two reads.
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(reads).toBeLessThanOrEqual(5);
    // The first read is a full one, and each next read has the changes only.
    expect(pipe.qbit.syncs[0]).toMatchObject({ requested: 0, full: true });
    expect(pipe.qbit.syncs.slice(1).every(({ full }) => !full)).toBe(true);

    pipe.watch.stop();
    await wait(200);
    const stopped = pipe.qbit.syncs.length;
    await wait(1_300);
    expect(pipe.qbit.syncs.length).toBe(stopped);
  }, 15_000);

  it('uses a new tracker seconds from the next read, with no restart', async () => {
    pipe = await startPipeline();
    api = await pipe.api();
    const id = pipe.db.data.downloadClients[0]!.id;
    pipe.db.data.downloadClients[0]!.trackerSeconds = 1;

    pipe.watch.start();
    await until(() => pipe!.qbit.syncs.length >= 2);

    // The user saves a long wait in the modal. The wait that runs now ends, one last read follows, and the next one is far away.
    const saved = await api.fetchJson('PUT', `/clients/${id}`, { name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: pipe.qbit.port, auth: { type: 'password', username: 'admin' }, enabled: true, trackerSeconds: 3600 });
    expect(saved.status).toBe(200);
    await wait(1_500);
    const reads = pipe.qbit.syncs.length;
    await wait(2_200);
    expect(pipe.qbit.syncs.length).toBe(reads);
  }, 15_000);

  it('waits the whole tracker seconds after the first read', async () => {
    pipe = await startPipeline();
    pipe.db.data.downloadClients[0]!.trackerSeconds = 3600;

    pipe.watch.start();
    await until(() => pipe!.qbit.syncs.length >= 1);
    await wait(1_500);
    expect(pipe.qbit.syncs).toHaveLength(1);
  }, 15_000);
});

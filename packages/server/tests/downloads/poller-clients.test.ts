import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyData, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { createPoller } from '../../src/library/downloads/poller.ts';
import { createQueue } from '../../src/library/downloads/queue.ts';
import { ClientError } from '../../src/library/downloads/qbittorrent.ts';
import { entryOf } from '../helpers/test-queue.ts';
import type { ClientHandle, Clients, Torrent } from '../../src/types.ts';

// The poller of the app, with fake clients and fake timers. The fake client counts the reads, and a test sets what it lists.
const MIB = 1024 * 1024;

type Spec = { id: string; pollSeconds: number; downloads?: boolean };

const torrentOf = (hash: string, progress: number) =>
  ({ hash, name: hash, sizeBytes: 100 * MIB, progress, amountLeft: 0, downloadRate: 1, uploadRate: 0, etaSeconds: 10, state: 'downloading', status: 'downloading', complete: false, savePath: '/d', contentPath: '/d', category: '', seeds: 1, peers: 1, addedAt: 0, ratio: 0, seedingSeconds: 0, tracker: '', queuePosition: null, swarmSeeds: null, swarmPeers: null, availability: null }) as Torrent;

let poller: ReturnType<typeof createPoller> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  poller?.stop();
  poller = undefined;
  vi.useRealTimers();
});

async function build(specs: Spec[], options: { intervalMs?: number } = {}) {
  const db = await open('unused.json');
  Object.assign(db.data, emptyData());
  const handles = specs.map((spec) => ({ id: spec.id, api: { files: async () => [] }, config: { id: spec.id, name: spec.id, pollSeconds: spec.pollSeconds } }) as unknown as ClientHandle);
  const reads: Record<string, number> = Object.fromEntries(specs.map((spec) => [spec.id, 0]));
  const progress: Record<string, number> = Object.fromEntries(specs.map((spec) => [spec.id, 0.1]));
  const failing = new Map<string, 'unreachable' | 'rejected'>();
  const hashOf = (id: string) => id.padEnd(40, '0');
  const entryFor = (spec: Spec) => entryOf({ id: `movie:${spec.id}`, titleKey: `movie:${spec.id}`, stage: 'downloading', transferHash: hashOf(spec.id), clientId: spec.id });
  for (const spec of specs) if (spec.downloads !== false) db.data.queue[`movie:${spec.id}`] = entryFor(spec);
  const clients = {
    all: () => handles,
    list: async (handle: ClientHandle) => {
      reads[handle.id]!++;
      const failure = failing.get(handle.id);
      if (failure) throw new ClientError(failure, 'The download client did not answer.');
      return [torrentOf(hashOf(handle.id), progress[handle.id]!)];
    },
  } as unknown as Clients;
  const events = createEvents();
  poller = createPoller({ queue: createQueue(events, () => {}), events, clients, enqueue: vi.fn() as never, ...options });
  return { poller, handles, reads, progress, failing, hashOf, db, entryFor };
}

const clientOf = (handles: ClientHandle[], id: string) => handles.find((handle) => handle.id === id)!;

describe('poll time of each client', () => {
  it('reads each client at its own pollSeconds', async () => {
    const { poller, reads } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 60 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(17_000);
    expect(reads.fast).toBe(4);
    expect(reads.slow).toBe(1);
    await vi.advanceTimersByTimeAsync(48_000);
    expect(reads.slow).toBe(2);
    expect(reads.fast).toBe(13);
  });

  it('reads every client at the first wake', async () => {
    const { poller, reads } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 3600 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(reads).toEqual({ fast: 1, slow: 1 });
  });

  it('keeps the numbers of a client that is not due, and they are not old', async () => {
    const { poller, reads, progress, hashOf } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 60 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(poller.transfer(hashOf('slow'))).toMatchObject({ progress: 0.1, stale: false });
    progress.slow = 0.5;
    progress.fast = 0.7;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(reads.slow).toBe(1);
    expect(poller.transfer(hashOf('fast'))).toMatchObject({ progress: 0.7, stale: false });
    expect(poller.transfer(hashOf('slow'))).toMatchObject({ progress: 0.1, stale: false });
    expect(poller.transfers()).toHaveLength(2);
  });

  it('marks as old only the numbers of the client that failed', async () => {
    const { poller, failing, progress, hashOf } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 60 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    failing.set('fast', 'unreachable');
    progress.slow = 0.9;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(poller.transfer(hashOf('fast'))).toMatchObject({ progress: 0.1, stale: true });
    expect(poller.transfer(hashOf('slow'))).toMatchObject({ progress: 0.1, stale: false });
    failing.delete('fast');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(poller.transfer(hashOf('fast'))).toMatchObject({ stale: false });
    expect(poller.transfer(hashOf('slow'))).toMatchObject({ progress: 0.1, stale: false });
  });

  it('reads the setting again at each wake', async () => {
    const { poller, handles, reads } = await build([{ id: 'main', pollSeconds: 60 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads.main).toBe(1);
    clientOf(handles, 'main').config.pollSeconds = 1;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads.main).toBeGreaterThanOrEqual(4);
    const before = reads.main!;
    clientOf(handles, 'main').config.pollSeconds = 3600;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads.main).toBe(before);
  });

  it('wakes every 250 ms when intervalMs is larger, and reads a client when its time has passed', async () => {
    const { poller, reads } = await build([{ id: 'main', pollSeconds: 1 }], { intervalMs: 1_000 });
    poller.start();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(reads.main).toBe(3);
  });
});

describe('intervalMs of the poller', () => {
  it('reads every client at intervalMs, and pollSeconds has no effect', async () => {
    const { poller, reads } = await build([{ id: 'one', pollSeconds: 3600 }, { id: 'two', pollSeconds: 1 }], { intervalMs: 20 });
    poller.start();
    await vi.advanceTimersByTimeAsync(210);
    expect(reads.one).toBeGreaterThanOrEqual(8);
    expect(reads.two).toBeGreaterThanOrEqual(8);
    expect(Math.abs(reads.one! - reads.two!)).toBeLessThanOrEqual(1);
  });
});

describe('tick with no argument', () => {
  it('reads every client that has a download, and no other client', async () => {
    const { poller, reads, hashOf } = await build([{ id: 'one', pollSeconds: 3600 }, { id: 'two', pollSeconds: 3600 }, { id: 'idle', pollSeconds: 3600, downloads: false }]);
    await poller.tick();
    expect(reads).toEqual({ one: 1, two: 1, idle: 0 });
    expect(poller.transfer(hashOf('one'))).toMatchObject({ progress: 0.1, stale: false });
    expect(poller.transfer(hashOf('two'))).toMatchObject({ progress: 0.1, stale: false });
  });

  it('reads a client whose time has not passed', async () => {
    const { poller, reads } = await build([{ id: 'slow', pollSeconds: 3600 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(reads.slow).toBe(1);
    await poller.tick();
    expect(reads.slow).toBe(2);
  });
});

describe('state of the poller', () => {
  const state = (poller: ReturnType<typeof createPoller>) => poller.status().state;

  it('is ok when every client answers, and keeps the time of the last read that was ok', async () => {
    const { poller } = await build([{ id: 'one', pollSeconds: 5 }, { id: 'two', pollSeconds: 5 }]);
    expect(state(poller)).toBe('unconfigured');
    await poller.tick();
    expect(poller.status()).toEqual({ state: 'ok', lastOkAt: Date.now() });
  });

  it.each([
    ['unreachable', 'ok', 'unreachable'],
    ['ok', 'unreachable', 'unreachable'],
    ['rejected', 'ok', 'rejected'],
    ['unreachable', 'rejected', 'rejected'],
    ['rejected', 'unreachable', 'rejected'],
    ['rejected', 'rejected', 'rejected'],
    ['unreachable', 'unreachable', 'unreachable'],
  ] as const)('is the worst state of the clients: %s and %s give %s', async (first, second, expected) => {
    const { poller, failing } = await build([{ id: 'one', pollSeconds: 5 }, { id: 'two', pollSeconds: 5 }]);
    if (first !== 'ok') failing.set('one', first);
    if (second !== 'ok') failing.set('two', second);
    await poller.tick();
    expect(state(poller)).toBe(expected);
  });

  it('counts a client with no download as ok', async () => {
    const { poller, failing, db } = await build([{ id: 'one', pollSeconds: 5 }, { id: 'two', pollSeconds: 5 }]);
    failing.set('one', 'unreachable');
    await poller.tick();
    expect(state(poller)).toBe('unreachable');
    delete db.data.queue['movie:one'];
    await poller.tick();
    expect(state(poller)).toBe('ok');
  });

  it('changes lastOkAt only when the state after a read is ok', async () => {
    const { poller, failing } = await build([{ id: 'one', pollSeconds: 5 }, { id: 'two', pollSeconds: 5 }]);
    await poller.tick();
    const first = poller.status().lastOkAt;
    expect(first).toBe(Date.now());

    await vi.advanceTimersByTimeAsync(10_000);
    failing.set('two', 'unreachable');
    await poller.tick();
    expect(poller.status()).toEqual({ state: 'unreachable', lastOkAt: first });

    await vi.advanceTimersByTimeAsync(10_000);
    failing.delete('two');
    await poller.tick();
    expect(poller.status().state).toBe('ok');
    expect(poller.status().lastOkAt).toBe(Date.now());
    expect(poller.status().lastOkAt).toBeGreaterThan(first!);
  });

  it('uses the last state of a client that is not read at a wake', async () => {
    const { poller, failing } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 3600 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(state(poller)).toBe('ok');
    failing.set('slow', 'rejected');
    await poller.tick();
    expect(state(poller)).toBe('rejected');
    failing.delete('slow');
    // Only the fast client is due, so the state of the slow client is the one of its last read.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(state(poller)).toBe('rejected');
    await poller.tick();
    expect(state(poller)).toBe('ok');
  });

  it('is unconfigured when there is no client', async () => {
    const { poller } = await build([]);
    await poller.tick();
    expect(poller.status()).toEqual({ state: 'unconfigured', lastOkAt: null });
  });
});

describe('a client that is turned off', () => {
  it('marks as old its numbers at the next wake, and the state is unconfigured when no client is on', async () => {
    const { poller, handles, hashOf } = await build([{ id: 'main', pollSeconds: 3600 }]);
    poller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(poller.transfer(hashOf('main'))).toMatchObject({ stale: false });
    expect(poller.status().state).toBe('ok');

    // The list of the clients that are on is empty, so no client is due.
    handles.length = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poller.transfer(hashOf('main'))).toMatchObject({ progress: 0.1, stale: true });
    expect(poller.status().state).toBe('unconfigured');
  });
});

describe('reset of the poller', () => {
  it('forgets the numbers, the state, and the time of the last read of every client', async () => {
    const { poller, reads, failing } = await build([{ id: 'fast', pollSeconds: 5 }, { id: 'slow', pollSeconds: 3600 }]);
    failing.set('fast', 'unreachable');
    poller.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poller.status().state).toBe('unreachable');
    expect(reads).toEqual({ fast: 1, slow: 1 });

    poller.reset();
    expect(poller.status()).toEqual({ state: 'unconfigured', lastOkAt: null });
    expect(poller.transfers()).toEqual([]);

    failing.delete('fast');
    await vi.advanceTimersByTimeAsync(300);
    // The slow client is not due for an hour, and it is read again because its time of the last read is gone.
    expect(reads).toEqual({ fast: 2, slow: 2 });
    expect(poller.status().state).toBe('ok');
  });
});

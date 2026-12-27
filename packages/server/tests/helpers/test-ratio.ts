// Clients, torrents, and a ratio for the ratio tests. The watch reads fake qBittorrent clients and calls the ratio.
import { vi } from 'vitest';
import { db } from '../../src/core/db.ts';
import { closeLog, recentLogs } from '../../src/core/log.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { totals } from '../../src/library/ratio/engine.ts';
import { createRatio } from '../../src/library/ratio/ratio.ts';
import { startFakeQbit, type FakeTorrent } from './test-qbit.ts';
import type { ClientConfig, Data, Finder, Queue } from '../../src/types.ts';

export type Qbit = Awaited<ReturnType<typeof startFakeQbit>>;
export type Rule = Data['ratio']['rules'][number];

export const HOUR = 3_600_000;
export const T0 = Date.UTC(2026, 0, 1);
export const TRACKER = 'tracker.kestrel.example';
export const ANNOUNCE = `https://${TRACKER}/announce/PASSKEY123`;
export const MERIDIAN = 'https://meridian.example/announce/PASSKEY456';
export const SEED = 'a'.repeat(40);
export const DL = 'b'.repeat(40);
export const NEW = 'c'.repeat(40);
export const KESTREL: Rule = { id: 'kestrel', name: 'Kestrel', domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false, action: 'throttle', enabled: true, state: 'ok' };
export const TAG = 'ladarr-hold';

export const key = (hash: string, client = 'a') => `${client}:${hash}`;
export const config = (id: string, port: number, extra: Partial<ClientConfig> = {}): ClientConfig => ({ id, name: id, type: 'qbittorrent', host: '127.0.0.1', port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true, ...extra });

const fakes: Qbit[] = [];
const ratios: ReturnType<typeof createRatio>[] = [];
const watches: ReturnType<typeof createWatch>[] = [];

export async function stopRatios() {
  for (const fake of fakes) {
    fake.control.gate = undefined;
    fake.control.failing.clear();
  }
  for (const watch of watches.splice(0)) await watch.pause();
  for (const ratio of ratios.splice(0)) ratio.stop();
  for (const fake of fakes.splice(0)) fake.close();
}

export async function startQbit(options: Parameters<typeof startFakeQbit>[0] = {}) {
  const qbit = await startFakeQbit(options);
  fakes.push(qbit);
  return qbit;
}

export async function addClient(id = 'a', options: Parameters<typeof startFakeQbit>[0] = {}) {
  const qbit = await startQbit(options);
  db.data.downloadClients.push(config(id, qbit.port));
  return qbit;
}

export function announce(qbit: Qbit, hash: string, ...addresses: string[]) {
  qbit.trackers.set(hash, addresses.map((url) => ({ url, status: 2, tier: 0, num_peers: 0, num_seeds: 0, num_leeches: 0, num_downloaded: 0, msg: '' })));
}

export function torrent(qbit: Qbit, hash: string, fields: Partial<FakeTorrent> = {}, addresses = [ANNOUNCE]) {
  qbit.torrents.set(hash, { hash, name: 'Nosferatu.1922', size: 1000, progress: 0.4, state: 'downloading', category: '', tags: '', save_path: '/downloads', content_path: '/downloads/torrent', dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: 1000, uploaded: 0, downloaded: 0, dl_limit: -1, ...fields });
  announce(qbit, hash, ...addresses);
}

export const set = (qbit: Qbit, hash: string, fields: Partial<FakeTorrent>) => Object.assign(qbit.torrents.get(hash)!, fields);

// A complete torrent and a download that put Kestrel at 400 / 1100.
export function seedBelowLimit(qbit: Qbit, download: Partial<FakeTorrent> = {}) {
  torrent(qbit, SEED, { name: 'Seed', progress: 1, state: 'uploading', uploaded: 400, downloaded: 1000 });
  torrent(qbit, DL, { downloaded: 100, ...download });
}

// Puts Kestrel above its release ratio at the next read.
export const recover = (qbit: Qbit) => set(qbit, SEED, { uploaded: 2000 });

export function start(options: { now?: () => number; save?: () => Promise<unknown>; events?: { publish: (type: string, data?: unknown) => void } } = {}) {
  const clock = { now: T0 };
  const now = options.now ?? (() => clock.now);
  const save = vi.fn(options.save ?? (async () => {}));
  const clients = createClients();
  const ratio = createRatio({ clients, save, now, events: options.events });
  // The queue and the finder are only for a torrent that the tracker deleted.
  const watch = createWatch({ queue: {} as Queue, finder: {} as Finder, clients, ratio, now });
  ratios.push(ratio);
  watches.push(watch);
  return { ratio, watch, clients, save, clock };
}

// The changes that ladarr asked of the client, such as "setDownloadLimit <hash> 1024".
export const changes = (qbit: Qbit) =>
  qbit.calls
    .filter(({ path }) => /^torrents\/(setDownloadLimit|stop|start|pause|resume|addTags|removeTags|delete)$/.test(path))
    .map(({ path, body }) => {
      const form = JSON.parse(body!) as { hashes: string; limit?: string; tags?: string };
      return [path.replace('torrents/', ''), form.hashes, form.limit ?? form.tags].filter(Boolean).join(' ');
    });

export const tagsOf = (qbit: Qbit, hash = DL) => qbit.torrents.get(hash)!.tags.split(',').map((tag) => tag.trim()).filter(Boolean);
export const held = () => db.data.ratio.held;
export const sum = (domain: string) => totals({ domains: [domain] }, db.data.ratio);

// A promise that the test opens.
export function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

// Closes the log. Call it at the end of a test.
export async function lines(message: string) {
  await closeLog();
  return (await recentLogs(1000)).filter((line) => line.message === message);
}

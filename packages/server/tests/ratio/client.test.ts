import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeLog, logToFile, recentLogs } from '../../src/core/log.ts';
import { createQbittorrent } from '../../src/library/downloads/qbittorrent.ts';
import { startFakeQbit } from '../helpers/test-qbit.ts';
import type { ClientConfig } from '../../src/types.ts';

let fake: Awaited<ReturnType<typeof startFakeQbit>>;
const dirs: string[] = [];
const config = (): ClientConfig => ({ id: 'c1', name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: fake.port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true });

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ANNOUNCE = 'https://Tracker.Kestrel.example/announce/PASSKEY123';

beforeEach(async () => {
  fake = await startFakeQbit();
});
afterEach(async () => {
  fake.close();
  await closeLog();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A client that gets these answers of sync/maindata, one for each call.
function answering(...bodies: unknown[]) {
  const fetch = async (input: string | URL | Request) =>
    String(input).includes('auth/login') ? new Response('Ok.') : new Response(JSON.stringify(bodies.shift()), { headers: { 'content-type': 'application/json' } });
  return createQbittorrent(config(), { fetch: fetch as typeof globalThis.fetch });
}

describe('what maindata returns', () => {
  it('returns only the fields of a torrent that ladarr uses', async () => {
    const used = { has_tracker_error: false, progress: 0.5, name: 'Nosferatu.1922', tags: 'one, two', uploaded: 10, downloaded: 20, dl_limit: 1024, state: 'downloading', added_on: 1_700_000_000 };
    const secret = { magnet_uri: `magnet:?xt=urn:btih:${A}&tr=${ANNOUNCE}`, tracker: ANNOUNCE, comment: ANNOUNCE, save_path: '/downloads', size: 1000 };
    const client = answering({ rid: 1, full_update: true, torrents: { [A]: { ...used, ...secret } } }, { rid: 2, torrents: { [A]: { uploaded: 11, tracker: ANNOUNCE } } });

    expect((await client.maindata(0)).torrents).toEqual({ [A]: used });
    // A partial answer has no value for a field that did not change.
    expect((await client.maindata(1)).torrents).toStrictEqual({ [A]: { uploaded: 11 } });
  });

  it('returns each tracker with a hash of its address, its domain, and its torrents, and never the address', async () => {
    const client = answering({
      rid: 1,
      full_update: true,
      trackers: {
        [ANNOUNCE]: [A.toUpperCase(), B],
        'udp://OPEN.example:1337/announce': [B],
        'http://tracker.kestrel.example/announce/PASSKEY456': [A],
        'not an address': [A],
      },
    });

    const answer = await client.maindata(0);

    expect(Object.values(answer.trackers)).toEqual([
      { domain: 'tracker.kestrel.example', hashes: [A, B] },
      { domain: 'open.example', hashes: [B] },
      { domain: 'tracker.kestrel.example', hashes: [A] },
    ]);
    expect(answer.removedTrackers).toEqual([]);
    expect(JSON.stringify(answer)).not.toMatch(/PASSKEY|announce/i);
  });

  it('names a removed tracker by the same hash as before', async () => {
    const client = answering({ rid: 1, full_update: true, trackers: { [ANNOUNCE]: [A] } }, { rid: 2, trackers_removed: [ANNOUNCE] });

    const first = await client.maindata(0);
    const second = await client.maindata(first.rid);

    expect(second.removedTrackers).toEqual(Object.keys(first.trackers));
    expect(second.removedTrackers).toHaveLength(1);
    expect(JSON.stringify(second)).not.toContain('PASSKEY');
  });
});

describe('the requests log', () => {
  it.each([
    ['a short answer', 1],
    ['a long answer', 600],
  ])('does not record the body of sync/maindata, for %s', async (_name, count) => {
    const dir = mkdtempSync(join(tmpdir(), 'ladarr-maindata-'));
    dirs.push(dir);
    logToFile(join(dir, 'ladarr.log'));
    const addresses = Array.from({ length: count }, (_, i) => `${ANNOUNCE}-${i}`);
    const client = answering(
      { rid: 1, full_update: true, torrents: { [A]: { name: 'Nosferatu.1922' } }, trackers: Object.fromEntries(addresses.map((url) => [url, [A]])) },
      { rid: 2, trackers_removed: addresses },
    );

    await client.maindata(0);
    const second = await client.maindata(1);
    expect(second.removedTrackers).toHaveLength(count);

    await closeLog();
    const entries = await recentLogs(50, { kind: 'requests' });
    const reads = entries.filter((entry) => JSON.stringify(entry.request).includes('sync/maindata'));
    expect(reads).toHaveLength(2);
    for (const read of reads) expect(read.response).toMatchObject({ status: 200 });
    expect(JSON.stringify(entries)).not.toMatch(/PASSKEY|announce|Nosferatu/i);
    // The other answers keep their body.
    const login = entries.find((entry) => JSON.stringify(entry.request).includes('auth/login'));
    expect(login?.response).toMatchObject({ body: 'Ok.' });
  });
});

describe('the changes of a torrent', () => {
  async function added() {
    const client = createQbittorrent(config());
    await client.add({ magnet: `magnet:?xt=urn:btih:${A}` });
    return client;
  }
  const sent = (path: string) => fake.calls.filter((call) => call.path === path).map(({ body }) => JSON.parse(body!) as Record<string, string>);

  it('sets the download limit of a torrent, and removes it', async () => {
    const client = await added();

    await client.setDownloadLimit(A, 1024);
    expect(fake.torrents.get(A)!.dl_limit).toBe(1024);
    await client.setDownloadLimit(A, -1);
    expect(fake.torrents.get(A)!.dl_limit).toBe(-1);

    expect(sent('torrents/setDownloadLimit')).toEqual([{ hashes: A, limit: '1024' }, { hashes: A, limit: '-1' }]);
  });

  it('adds and removes one tag, and keeps the other tags', async () => {
    const client = await added();
    fake.torrents.get(A)!.tags = 'mine';

    await client.addTag(A, 'ladarr-hold');
    expect(fake.torrents.get(A)!.tags).toBe('mine, ladarr-hold');
    await client.removeTag(A, 'ladarr-hold');
    expect(fake.torrents.get(A)!.tags).toBe('mine');

    expect(sent('torrents/addTags')).toEqual([{ hashes: A, tags: 'ladarr-hold' }]);
    expect(sent('torrents/removeTags')).toEqual([{ hashes: A, tags: 'ladarr-hold' }]);
  });
});

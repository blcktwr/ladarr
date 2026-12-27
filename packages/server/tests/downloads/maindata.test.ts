import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, createQbittorrent } from '../../src/library/downloads/qbittorrent.ts';
import { startFakeQbit } from '../helpers/test-qbit.ts';
import { dead, DELETED, row } from '../helpers/test-deleted.ts';
import type { ClientConfig } from '../../src/types.ts';

let fake: Awaited<ReturnType<typeof startFakeQbit>>;
const config = (overrides: Partial<ClientConfig> = {}): ClientConfig => ({ id: 'c1', name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: fake.port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true, ...overrides });
const hashA = 'abcdef0123456789abcdef0123456789abcdef01';
const hashB = '0123456789abcdef0123456789abcdef01234567';
const magnet = (hash: string) => `magnet:?xt=urn:btih:${hash}`;

beforeEach(async () => {
  fake = await startFakeQbit();
});
afterEach(() => fake.close());

describe('maindata of the client', () => {
  it('reads every torrent with the fields that the client sent, and the flag of the tracker error', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    await client.add({ magnet: magnet(hashB) });
    fake.progress(hashA, 1, 'stalledUP');
    fake.trackers.set(hashA, dead());

    const answer = await client.maindata(0);
    expect(answer).toMatchObject({ full: true, removed: [] });
    expect(answer.rid).toBeGreaterThan(0);
    expect(Object.keys(answer.torrents).sort()).toEqual([hashA, hashB].sort());
    expect(answer.torrents[hashA]).toMatchObject({ has_tracker_error: true, progress: 1, state: 'stalledUP' });
    expect(answer.torrents[hashB]).toMatchObject({ has_tracker_error: false, progress: 0, state: 'metaDL' });
  });

  it('gives the flag true for a torrent that has a tracker with status 5, and false for the others', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    await client.add({ magnet: magnet(hashB) });
    fake.trackers.set(hashA, [row('Unregistered torrent'), { ...row(''), status: 2 }]);
    fake.trackers.set(hashB, [{ ...row(''), status: 4 }]);

    const { torrents } = await client.maindata(0);
    expect(torrents[hashA]!.has_tracker_error).toBe(true);
    expect(torrents[hashB]!.has_tracker_error).toBe(false);
  });

  it('sends the rid of the last answer, and the second answer has only the changes', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    await client.add({ magnet: magnet(hashB) });

    const first = await client.maindata(0);
    const second = await client.maindata(first.rid);
    expect(second).toMatchObject({ full: false, torrents: {}, removed: [] });
    expect(fake.syncs.map(({ requested, full }) => ({ requested, full }))).toEqual([{ requested: 0, full: true }, { requested: first.rid, full: false }]);

    fake.trackers.set(hashA, dead());
    const third = await client.maindata(second.rid);
    expect(third.full).toBe(false);
    expect(third.torrents).toEqual({ [hashA]: { has_tracker_error: true } });
    expect(fake.syncs.at(-1)).toMatchObject({ requested: second.rid, full: false });
  });

  it('reports a torrent that the client removed', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    await client.add({ magnet: magnet(hashB) });
    const first = await client.maindata(0);

    await client.remove(hashA);
    const second = await client.maindata(first.rid);
    expect(second).toMatchObject({ full: false, removed: [hashA] });
    expect(Object.keys(second.torrents)).toEqual([]);
  });

  it('gives a full answer for a rid that is not the last one of the session', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    const first = await client.maindata(0);

    expect((await client.maindata(first.rid + 40)).full).toBe(true);
    const again = await client.maindata(0);
    expect(again.full).toBe(true);
    expect(Object.keys(again.torrents)).toEqual([hashA]);
  });

  it.each([
    ['text that is not JSON', '<html>not an answer</html>'],
    ['JSON null', 'null'],
    ['a JSON text', '"ok"'],
  ])('throws the error unexpected for an answer that is %s', async (_name, text) => {
    const fetch = async (input: string | URL | Request) => new Response(String(input).includes('auth/login') ? 'Ok.' : text, { status: 200 });
    const error = await createQbittorrent(config(), { fetch: fetch as typeof globalThis.fetch }).maindata(0).catch((e) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error.code).toBe('unexpected');
  });

  it('reads an answer with the fields that the contract names, and makes every hash lowercase', async () => {
    const upper = hashA.toUpperCase();
    const body = JSON.stringify({ rid: 7, full_update: true, torrents: { [upper]: { has_tracker_error: true, progress: 1 } }, torrents_removed: [hashB.toUpperCase()] });
    const fetch = async (input: string | URL | Request) => new Response(String(input).includes('auth/login') ? 'Ok.' : body, { status: 200 });
    const answer = await createQbittorrent(config(), { fetch: fetch as typeof globalThis.fetch }).maindata(3);
    expect(answer).toEqual({ rid: 7, full: true, torrents: { [hashA]: { has_tracker_error: true, progress: 1 } }, removed: [hashB], trackers: {}, removedTrackers: [] });
  });

  it('has an empty map and an empty list, and full false, when the answer has no such field', async () => {
    const fetch = async (input: string | URL | Request) => new Response(String(input).includes('auth/login') ? 'Ok.' : JSON.stringify({ rid: 9 }), { status: 200 });
    expect(await createQbittorrent(config(), { fetch: fetch as typeof globalThis.fetch }).maindata(8)).toEqual({ rid: 9, full: false, torrents: {}, removed: [], trackers: {}, removedTrackers: [] });
  });

  it('asks for sync/maindata with the rid in the query', async () => {
    const urls: string[] = [];
    const fetch = async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(String(input).includes('auth/login') ? 'Ok.' : JSON.stringify({ rid: 12 }), { status: 200 });
    };
    await createQbittorrent(config(), { fetch: fetch as typeof globalThis.fetch }).maindata(11);
    expect(urls.filter((url) => url.includes('sync/maindata'))).toHaveLength(1);
    const url = new URL(urls.find((item) => item.includes('sync/maindata'))!);
    expect(url.pathname.endsWith('/api/v2/sync/maindata')).toBe(true);
    expect(url.searchParams.get('rid')).toBe('11');
  });
});

describe('the session of maindata', () => {
  // Two reads with the rid of the first answer. The second one must be a change answer, and no second login is needed.
  async function twoReads(client: ReturnType<typeof createQbittorrent>) {
    await client.add({ magnet: magnet(hashA) });
    const first = await client.maindata(0);
    const second = await client.maindata(first.rid);
    return { first, second };
  }

  it.each(['SID', 'QBT_SID'] as const)('keeps the cookie %s of a password login, so the second read has only the changes', async (cookie) => {
    fake.close();
    fake = await startFakeQbit({ cookie });
    const { first, second } = await twoReads(createQbittorrent(config()));

    expect(first.full).toBe(true);
    expect(second.full).toBe(false);
    expect(fake.syncs.map(({ full }) => full)).toEqual([true, false]);
    expect(fake.calls.filter(({ path }) => path === 'auth/login')).toHaveLength(1);
  });

  it.each(['SID', 'QBT_SID'] as const)('keeps the cookie %s that comes in the answer of a call that is not a login, when the client needs no login', async (cookie) => {
    fake.close();
    fake = await startFakeQbit({ cookie, bypassAuth: true });
    const { first, second } = await twoReads(createQbittorrent(config()));

    expect(first.full).toBe(true);
    expect(second.full).toBe(false);
    expect(fake.syncs.map(({ full }) => full)).toEqual([true, false]);
  });

  it('signs the calls with the API key, with no login, so the second read has only the changes', async () => {
    fake.close();
    fake = await startFakeQbit({ apiKey: 'qbt_secret-key' });
    const { second } = await twoReads(createQbittorrent(config({ auth: { type: 'apiKey', apiKey: 'qbt_secret-key' } })));

    expect(second.full).toBe(false);
    expect(fake.syncs.map(({ full }) => full)).toEqual([true, false]);
    expect(fake.calls.some(({ path }) => path === 'auth/login')).toBe(false);
  });

  it('gives a full answer after the session ends, and signs in again', async () => {
    fake.close();
    fake = await startFakeQbit({ cookie: 'QBT_SID' });
    const client = createQbittorrent(config());
    const { second } = await twoReads(client);

    fake.expireSessions();
    const third = await client.maindata(second.rid);
    expect(third.full).toBe(true);
    expect(Object.keys(third.torrents)).toEqual([hashA]);
    expect(fake.calls.filter(({ path }) => path === 'auth/login')).toHaveLength(2);
  });
});

describe('the status of a tracker', () => {
  it('maps the client status 5 to tracker_error, and keeps the text of the message', async () => {
    const client = createQbittorrent(config());
    await client.add({ magnet: magnet(hashA) });
    fake.trackers.set(hashA, [
      row(DELETED),
      { ...row('Unregistered torrent'), url: 'https://other.example/announce', status: 4, tier: 1 },
    ]);

    expect(await client.trackers(hashA)).toEqual([
      { host: 'tracker.example', status: 'tracker_error', tier: 0, message: DELETED, seeds: 0, peers: 0, downloaded: 0 },
      { host: 'other.example', status: 'not_working', tier: 1, message: 'Unregistered torrent', seeds: 0, peers: 0, downloaded: 0 },
    ]);
  });
});

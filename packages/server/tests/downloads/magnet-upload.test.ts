import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queueInitialHandler } from '../../src/jobs/queue-initial.ts';
import { createTmdb } from '../../src/metadata/tmdb.ts';
import type { EpisodeRef } from '../../src/types.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { hashOf, makeTorrent, startPipeline, until } from '../helpers/test-pipeline.ts';
import { createTmdbFixture } from '../helpers/test-wholphin.ts';
import { tempCacheDir } from '../helpers/test-cache.ts';

type Pipe = Awaited<ReturnType<typeof startPipeline>>;
type Preview = { hash: string; version: string; files: { path: string; episodes: EpisodeRef[] }[]; catalog: unknown[] };
let pipe: Pipe;
let api: Awaited<ReturnType<Pipe['api']>>;
const point = (number: number, season = 1) => ({ season, number });
const film = () => movie({ rootId: 'movie', manualRelease: true });
const adds = () => pipe.qbit.calls.filter(({ path }) => path === 'torrents/add');
const added = () => adds().map(({ body }) => JSON.parse(body!).urls);
const magnetOf = (name: string, hash: string) => `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`;

// A magnet whose metadata the download client can read.
function known(name: string, files: string[]) {
  const hash = hashOf(name, files);
  pipe.qbit.metadata.set(hash, files.map((file) => `${name}/${file}`));
  return { hash, magnet: magnetOf(name, hash) };
}

async function post(key: string, body: unknown, method = '') {
  const res = await fetch(`${api.base}/library/${key}/torrent${method ? `?method=${method}` : ''}`, {
    method: 'POST', headers: { cookie: api.cookie, 'x-csrf-token': api.csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const upload = (key: string, magnet: string, method = '') => post(key, { magnet }, method);

async function uploadFile(key: string, file: Buffer, method = '') {
  const res = await fetch(`${api.base}/library/${key}/torrent${method ? `?method=${method}` : ''}`, {
    method: 'POST', headers: { cookie: api.cookie, 'x-csrf-token': api.csrfToken, 'content-type': 'application/x-bittorrent' },
    body: new Uint8Array(file), signal: AbortSignal.timeout(6_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function preview(magnet: string, method = ''): Promise<Preview> {
  const result = await upload('tv:1', magnet, method);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
}

const apply = ({ hash, version, files }: Preview, key = 'tv:1') => api.post(`/library/${key}/torrent/apply`, { hash, version, files });

function accepted(result: { status: number; body: unknown }) {
  expect(result.status, JSON.stringify(result.body)).toBeGreaterThanOrEqual(200);
  expect(result.status, JSON.stringify(result.body)).toBeLessThan(300);
}

beforeEach(async () => {
  pipe = await startPipeline({ handlers: (deps) => ({ 'queue.initial': queueInitialHandler(deps) }) });
  const tmdb = createTmdb({ apiKey: 'k', fetch: createTmdbFixture().fetch, baseUrl: 'https://tmdb.test/3', spacingMs: 0, ttlMs: 0, cacheDir: tempCacheDir() });
  api = await pipe.api({ tmdb });
});

afterEach(async () => {
  api.close();
  await pipe.stop();
  rmSync(pipe.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('title magnet upload', () => {
  it('imports a movie from a magnet link, adds it to the client once, and saves no torrent file', async () => {
    const name = 'Movie upload';
    const files = ['Feature.mkv', 'sample.mkv'];
    const { hash, magnet } = known(name, files);
    const item = pipe.db.data.titles['movie:2'] = film();
    pipe.db.data.indexers = {};
    const result = await upload(item.key, magnet);
    accepted(result);
    expect(result.body).toEqual({ hash, targets: 1 });
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
    expect(pipe.queue.get(item.key)?.release).toMatchObject({ magnet, uploadPath: `${name}/Feature.mkv`, infoHash: hash, title: name });
    await until(() => pipe.qbit.torrents.has(hash));
    // qBittorrent names a magnet torrent after it reads the metadata. The fake client names it "torrent".
    Object.assign(pipe.qbit.torrents.get(hash)!, { name, content_path: join(pipe.folders.downloads, name) });
    await upload(item.key, magnet);
    pipe.complete(name, { 'Feature.mkv': 'A'.repeat(1000), 'sample.mkv': 'S'.repeat(1000) }, hash);
    await until(() => pipe.queue.get(item.key)?.state.kind === 'available');
    expect(readFileSync(join(pipe.folders.movies, pipe.db.data.files[item.fileId!]!.path), 'utf8')).toBe('A'.repeat(1000));
    expect(added()).toEqual([magnet]);
    expect(pipe.qbit.receivedTorrents).toEqual([]);
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
  });

  it.each([
    { method: '', paths: ['Show.S01E01.mkv', 'Show.S01E02.mkv', 'sample.mkv', 'notes.nfo'], mapped: [[point(1)], [point(2)]] },
    { method: 'folders', paths: ['Season 1/1.mkv', 'Season 2/1.mkv'], mapped: [[point(1)], [point(2)]] },
  ])('previews a series magnet like the torrent file, method "$method"', async ({ method, paths, mapped }) => {
    pipe.db.data.titles['tv:1'] = title({ rootId: 'tv', episodes: [episode(1, 1), episode(1, 2)] });
    const name = 'Pack';
    const { hash, magnet } = known(name, paths);
    const fromFile = await uploadFile('tv:1', makeTorrent(name, paths), method);
    expect(fromFile.status, JSON.stringify(fromFile.body)).toBe(200);
    expect(Object.keys(fromFile.body).sort()).toEqual(['catalog', 'files', 'hash', 'version']);
    expect((fromFile.body as Preview).files.map(({ episodes }) => episodes)).toEqual(mapped);
    const view = await preview(magnet, method);
    expect(Object.keys(view).sort()).toEqual(['catalog', 'files', 'hash', 'version']);
    expect(view.hash).toBe(hash);
    expect(typeof view.version).toBe('string');
    expect(view.files).toEqual(fromFile.body.files);
    expect(view.catalog).toEqual(fromFile.body.catalog);
    expect(pipe.db.data.queue).toEqual({});
    expect(adds()).toEqual([]);
  });

  it('applies a reviewed series magnet and sends the magnet to the client', async () => {
    pipe.db.data.titles['tv:1'] = title({ rootId: 'tv', episodes: [episode(1, 1), episode(1, 2)] });
    const name = 'Series pack';
    const paths = ['Show.S01E01.mkv', 'Show.S01E02.mkv'];
    const { hash, magnet } = known(name, paths);
    const view = await preview(magnet);
    accepted(await apply(view));
    for (const n of [1, 2]) {
      expect(pipe.queue.get(`tv:1:1x${n}`)?.release).toMatchObject({ magnet, uploadPath: `${name}/Show.S01E0${n}.mkv`, infoHash: hash });
    }
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
    await until(() => [1, 2].every((n) => pipe.queue.get(`tv:1:1x${n}`)?.state.kind === 'downloading'));
    expect(added()).toEqual([magnet]);
    expect(pipe.qbit.receivedTorrents).toEqual([]);
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
  });

  it.each([
    { case: 'no magnet', body: {} },
    { case: 'a number', body: { magnet: 42 } },
    { case: 'plain text', body: { magnet: 'not a magnet link' } },
    { case: 'a web link', body: { magnet: 'https://example.test/release.torrent' } },
    { case: 'a magnet with no hash', body: { magnet: 'magnet:?dn=Movie' } },
    { case: 'a magnet with a bad hash', body: { magnet: 'magnet:?xt=urn:btih:1234' } },
  ])('rejects $case as an invalid magnet before any queue change', async ({ body }) => {
    pipe.db.data.titles['movie:2'] = film();
    const result = await post('movie:2', body);
    expect(result.status, JSON.stringify(result.body)).toBe(400);
    expect(result.body).toEqual({ error: 'invalid_magnet' });
    expect(pipe.db.data.queue).toEqual({});
    expect(adds()).toEqual([]);
  });

  it.each(['movie:2', 'tv:1'])('rejects a magnet that the client cannot read for %s', async (key) => {
    pipe.db.data.titles['movie:2'] = film();
    pipe.db.data.titles['tv:1'] = title({ rootId: 'tv', episodes: [episode(1, 1)] });
    const hash = hashOf('Unknown', ['Show.S01E01.mkv']);
    const result = await upload(key, magnetOf('Unknown', hash));
    expect(result.status, JSON.stringify(result.body)).toBe(422);
    expect(result.body).toEqual({ error: 'magnet_unavailable' });
    expect(pipe.db.data.queue).toEqual({});
    expect(adds()).toEqual([]);
  });

  it('rejects a movie magnet without a video file that is not a sample', async () => {
    pipe.db.data.titles['movie:2'] = film();
    const result = await upload('movie:2', known('Only a sample', ['sample.mkv', 'notes.nfo']).magnet);
    expect(result.status, JSON.stringify(result.body)).toBe(422);
    expect(result.body).toEqual({ error: 'nothing_to_import' });
    expect(pipe.db.data.queue).toEqual({});
    expect(adds()).toEqual([]);
  });

  it('previews every video and every file of a movie magnet with several videos, in torrent order, before any queue change', async () => {
    pipe.db.data.titles['movie:2'] = film();
    const name = 'Two films';
    const { hash, magnet } = known(name, ['Two.mkv', 'sample.mkv', 'notes.nfo', 'One.mkv']);
    const result = await upload('movie:2', magnet);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toEqual({
      hash, version: expect.any(String), catalog: [],
      files: [{ path: `${name}/Two.mkv`, episodes: [] }, { path: `${name}/One.mkv`, episodes: [] }],
      contents: [
        { path: `${name}/Two.mkv`, sizeBytes: null }, { path: `${name}/sample.mkv`, sizeBytes: null },
        { path: `${name}/notes.nfo`, sizeBytes: null }, { path: `${name}/One.mkv`, sizeBytes: null },
      ],
    });
    expect(pipe.db.data.queue).toEqual({});
    expect(pipe.db.data.files).toEqual({});
    expect(adds()).toEqual([]);
  });

  it('gives the size that the client reports for each file of a movie magnet with several videos, and null for a file without a length', async () => {
    pipe.db.data.titles['movie:2'] = film();
    const name = 'Two films';
    const hash = hashOf(name, ['One.mkv', 'notes.nfo', 'sample.mkv', 'Two.mkv']);
    pipe.qbit.metadata.set(hash, [
      { path: `${name}/One.mkv`, length: 2_000_000 }, `${name}/notes.nfo`,
      { path: `${name}/sample.mkv`, length: 1_000 }, { path: `${name}/Two.mkv`, length: 3_000_000 },
    ]);
    const result = await upload('movie:2', magnetOf(name, hash));
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toEqual({
      hash, version: expect.any(String), catalog: [],
      files: [{ path: `${name}/One.mkv`, episodes: [] }, { path: `${name}/Two.mkv`, episodes: [] }],
      contents: [
        { path: `${name}/One.mkv`, sizeBytes: 2_000_000 }, { path: `${name}/notes.nfo`, sizeBytes: null },
        { path: `${name}/sample.mkv`, sizeBytes: 1_000 }, { path: `${name}/Two.mkv`, sizeBytes: 3_000_000 },
      ],
    });
    expect(pipe.db.data.queue).toEqual({});
    expect(adds()).toEqual([]);
  });

  it('gives the release of a movie magnet the total size of all its files, and counts a file without a length as 0', async () => {
    const item = pipe.db.data.titles['movie:2'] = film();
    const name = 'Sized movie';
    const hash = hashOf(name, ['Feature.mkv', 'notes.nfo', 'sample.mkv']);
    pipe.qbit.metadata.set(hash, [{ path: `${name}/Feature.mkv`, length: 4_000_000 }, { path: `${name}/notes.nfo`, length: 2_000 }, `${name}/sample.mkv`]);
    const result = await upload(item.key, magnetOf(name, hash));
    accepted(result);
    expect(result.body).toEqual({ hash, targets: 1 });
    expect(pipe.queue.get(item.key)?.release).toMatchObject({ uploadPath: `${name}/Feature.mkv`, sizeBytes: 4_002_000 });
  });

  it('applies the chosen file of a movie magnet with several videos and sends the magnet to the client', async () => {
    const item = pipe.db.data.titles['movie:2'] = film();
    const name = 'Two films';
    const { hash, magnet } = known(name, ['One.mkv', 'Two.mkv']);
    const result = await upload(item.key, magnet);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const chosen = await apply({ ...result.body, files: [{ path: `${name}/Two.mkv`, episodes: [] }] }, item.key);
    accepted(chosen);
    expect(chosen.body).toEqual({ hash, targets: 1 });
    expect(pipe.queue.get(item.key)).toMatchObject({ source: { magnet }, release: { magnet, uploadPath: `${name}/Two.mkv`, infoHash: hash } });
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
    await until(() => pipe.qbit.torrents.has(hash));
    expect(added()).toEqual([magnet]);
    expect(pipe.qbit.receivedTorrents).toEqual([]);
  });

  it('answers client_missing when no download client is configured', async () => {
    pipe.db.data.titles['movie:2'] = film();
    const { magnet } = known('No client', ['Feature.mkv']);
    pipe.db.data.downloadClients = [];
    const result = await upload('movie:2', magnet);
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body).toEqual({ error: 'client_missing' });
    expect(pipe.db.data.queue).toEqual({});
  });

  it('sends the magnet again when a retry finds that the client lost the torrent', async () => {
    const name = 'Lost movie';
    const { hash, magnet } = known(name, ['Feature.mkv']);
    const item = pipe.db.data.titles['movie:2'] = film();
    accepted(await upload(item.key, magnet));
    const entry = pipe.queue.get(item.key)!;
    await until(() => entry.state.kind === 'downloading');
    pipe.qbit.torrents.delete(hash);
    if (entry.state.kind !== 'blocked') pipe.queue.block(entry, { code: 'torrent_missing' }, 'torrent is not in the client');
    accepted(await api.post('/queue/actions', { action: 'check_download', ids: [entry.id] }));
    await until(() => adds().length === 2 || (entry.state.kind === 'blocked' && entry.state.problem.code === 'upload_source_missing'));
    expect(entry.state).not.toMatchObject({ kind: 'blocked', problem: { code: 'upload_source_missing' } });
    expect(added()).toEqual([magnet, magnet]);
    await until(() => entry.state.kind === 'downloading');
    expect(pipe.qbit.torrents.has(hash)).toBe(true);
    expect(pipe.db.data.torrents[hash]).toBeUndefined();
  });
});

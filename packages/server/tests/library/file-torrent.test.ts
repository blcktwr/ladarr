import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { movie } from '../helpers/test-fixtures.ts';
import { MIB, hashOf, makeTorrent, startPipeline, until } from '../helpers/test-pipeline.ts';
import { entryOf } from '../helpers/test-queue.ts';
import type { ReleaseRef } from '../../src/types.ts';

const NAME = 'Movie.Name.2019.1080p.BluRay-GROUP';
const FILES = ['Movie.Name.mkv', 'Movie.Name.es.srt'];
const HASH = hashOf(NAME, FILES);
const MAGNET = 'magnet:?xt=urn:btih:0123456789012345678901234567890123456789&tr=tracker-key';
const PATH = '/library/movie:2/files/f1/torrent';
// The sizes differ from the sizes in the .torrent, so an answer shows which source gave it.
const CLIENT_FILES = [
  { name: `${NAME}/Movie.Name.mkv`, size: 700, progress: 1 },
  { name: `${NAME}/Movie.Name.es.srt`, size: 30, progress: 1 },
];
const FROM_CLIENT = {
  name: NAME,
  hash: HASH,
  files: CLIENT_FILES.map(({ name, size }) => ({ path: name, sizeBytes: size })),
  totalBytes: 730,
  resolution: 1080,
  quality: 'BluRay',
  source: null,
  createdBy: null,
  createdAt: null,
  pieceLength: null,
  pieceCount: null,
  private: null,
};

let pipe: Awaited<ReturnType<typeof startPipeline>>;
let api: Awaited<ReturnType<typeof pipe.api>>;

beforeEach(async () => {
  pipe = await startPipeline();
  api = await pipe.api({ indexers: pipe.indexers });
  pipe.db.data.titles['movie:2'] = movie({ rootId: 'movie', manualRelease: true });
});
afterEach(async () => {
  api.close();
  await pipe.stop();
});

// The download link that the fake indexer gives for the release.
const link = () => `http://127.0.0.1:${pipe.tracker.port}/1/download?file=${encodeURIComponent(NAME)}`;

// A file of the movie that came from a torrent of a client.
function downloaded(clientId = 'client-1') {
  pipe.db.data.files.f1 = {
    id: 'f1', titleKey: 'movie:2', path: 'Movie.Name.mkv', sizeBytes: 1000, mtimeMs: 1, episodes: [], missing: false, addedAt: 0,
    download: { clientId, hash: HASH, external: false, name: NAME, file: 'Movie.Name.mkv' },
  };
}

// The queue entry that downloaded the release of the file.
function queued(extra: Partial<ReleaseRef> = {}) {
  const release: ReleaseRef = { guid: NAME, indexerId: 1, indexerName: 'Tracker', title: NAME, sizeBytes: 100 * MIB, infoHash: null, link: link(), magnet: null, kind: 'single', seeders: 20, manual: false, ...extra };
  pipe.db.data.queue['movie:2'] = entryOf({ id: 'movie:2', titleKey: 'movie:2', stage: 'available', release, transferHash: HASH, clientId: 'client-1' });
}

// The client has the torrent of the file. A torrent without files still reads its metadata.
function held(files = CLIENT_FILES, state = 'uploading') {
  pipe.qbit.torrents.set(HASH, {
    hash: HASH, name: NAME, size: 730, progress: files.length ? 1 : 0, state, category: '', tags: '',
    save_path: pipe.folders.downloads, content_path: `${pipe.folders.downloads}/${NAME}`,
    dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: 0,
  });
  pipe.qbit.setFiles(HASH, files);
}

describe('the torrent of a file of the library', () => {
  it('reads the .torrent of the indexer after an import, and hides the links in its comment', async () => {
    pipe.tracker.state.items = [{ title: NAME, size: 100 * MIB, files: FILES, comment: `Page ${link()} or ${MAGNET}` }];
    const [entry] = pipe.finder.requestSearch('movie:2');
    await until(() => stageOf(entry!) === 'downloading');
    pipe.complete(NAME, { 'Movie.Name.mkv': 'video', 'Movie.Name.es.srt': 'subtitle' }, HASH);
    await until(() => stageOf(entry!) === 'available');
    const file = Object.values(pipe.db.data.files).find(({ titleKey }) => titleKey === 'movie:2')!;
    expect(file.download).toMatchObject({ clientId: 'client-1', hash: HASH });
    expect(pipe.db.data.torrents[HASH]).toBeUndefined();

    const answer = await api.get(`/library/movie:2/files/${file.id}/torrent`);
    expect(answer).toEqual({
      status: 200,
      body: {
        name: NAME,
        hash: HASH,
        files: FILES.map((path) => ({ path: `${NAME}/${path}`, sizeBytes: 1000 })),
        totalBytes: 2000,
        resolution: 1080,
        quality: 'BluRay',
        comment: 'Page [redacted] or [redacted]',
        source: null,
        createdBy: null,
        createdAt: null,
        pieceLength: 16384,
        pieceCount: 1,
        private: false,
      },
    });
  });

  it('reads the saved copy before the indexer and the client, and hides the links in its comment', async () => {
    downloaded();
    queued();
    held();
    pipe.db.data.torrents[HASH] = makeTorrent(NAME, FILES, `Saved ${link()} or ${MAGNET}`).toString('base64');

    const answer = await api.get(PATH);
    expect(answer).toMatchObject({
      status: 200,
      body: { hash: HASH, totalBytes: 2000, pieceLength: 16384, comment: 'Saved [redacted] or [redacted]' },
    });
    expect(pipe.tracker.state.downloads).toEqual([]);
  });

  it('reads the client when the indexer gives a torrent with another hash', async () => {
    downloaded();
    queued({ comment: `Page ${link()} or ${MAGNET}` });
    held();
    // Without an item, the fake indexer makes a torrent with one file, so its hash is not the hash of the library file.
    const answer = await api.get(PATH);

    expect(pipe.tracker.state.downloads).toEqual([NAME]);
    expect(answer).toMatchObject({ status: 200, body: FROM_CLIENT });
    expect(JSON.stringify(answer.body)).not.toContain(link());
    expect(JSON.stringify(answer.body)).not.toContain('magnet:');
  });

  it('reads the client for a file that has no queue entry', async () => {
    downloaded();
    held();
    // The entry of another torrent of the same title does not give the torrent of this file.
    queued();
    pipe.db.data.queue['movie:2']!.transferHash = 'b'.repeat(40);

    expect(await api.get(PATH)).toEqual({ status: 200, body: { ...FROM_CLIENT, comment: null } });
    expect(pipe.tracker.state.downloads).toEqual([]);
  });

  it('answers 202 while the client reads the metadata', async () => {
    downloaded();
    held([], 'metaDL');

    expect(await api.get(PATH)).toEqual({ status: 202, body: null });
  });

  it('answers client_unreachable when the client does not answer', async () => {
    downloaded();
    pipe.qbit.control.down = true;

    expect(await api.get(PATH)).toEqual({ status: 502, body: { error: 'client_unreachable' } });
  });

  it('answers torrent_unavailable when no source has the torrent, and asks no other client', async () => {
    downloaded();
    expect(await api.get(PATH)).toEqual({ status: 409, body: { error: 'torrent_unavailable' } });

    // The enabled client has the hash, but the file names a client that is gone.
    downloaded('retired');
    held();
    expect(await api.get(PATH)).toEqual({ status: 409, body: { error: 'torrent_unavailable' } });
  });

  it('answers indexer_unreachable only when the client cannot give the torrent either', async () => {
    downloaded();
    queued();
    pipe.tracker.state.fail = true;
    expect(await api.get(PATH)).toEqual({ status: 502, body: { error: 'indexer_unreachable' } });

    held();
    expect(await api.get(PATH)).toMatchObject({ status: 200, body: FROM_CLIENT });
  });

  it('answers not_found for an unknown title or file, a file of another title, and a file without a torrent', async () => {
    downloaded();
    held();
    // The good path answers, so each 404 below comes from the check and not from a missing route.
    expect((await api.get(PATH)).status).toBe(200);

    pipe.db.data.titles['movie:3'] = movie({ key: 'movie:3', tmdbId: 3, rootId: 'movie' });
    const { download: _, ...scanned } = pipe.db.data.files.f1!;
    pipe.db.data.files.scanned = { ...scanned, id: 'scanned' };
    const paths = [
      '/library/movie:99/files/f1/torrent',
      '/library/movie:2/files/nope/torrent',
      '/library/movie:3/files/f1/torrent',
      '/library/movie:2/files/scanned/torrent',
    ];
    for (const path of paths) expect(await api.get(path), path).toEqual({ status: 404, body: { error: 'not_found' } });
  });
});

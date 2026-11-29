import type { QueueTorrent, QueueTorrentDetail } from '@ladarr/shared/types';
import type { Response } from 'express';
import { db } from '../core/db.ts';
import { ClientError } from '../library/downloads/qbittorrent.ts';
import { downloaderOf } from '../library/grab/grab.ts';
import { sourceLabel } from '../library/grab/quality.ts';
import { parseRelease } from '../library/grab/release.ts';
import { torrentInfo } from '../library/grab/torrent.ts';
import { IndexerError } from '../library/grab/torznab.ts';
import type { ClientHandle, IndexerService, ReleaseRef } from '../types.ts';
import { publicText } from './queue.ts';

export function detailOf(hash: string, release: Pick<ReleaseRef, 'title' | 'link' | 'comment'>, files: QueueTorrentDetail['files'], totalBytes: number, name = release.title): QueueTorrentDetail {
  const parsed = parseRelease(release.title);
  return {
    name, hash, files, totalBytes, resolution: parsed.resolution,
    quality: parsed.source === 'unknown' ? null : sourceLabel(parsed.source),
    comment: release.comment ? publicText(release.comment, release.link) : null,
    source: null, createdBy: null, createdAt: null, pieceLength: null, pieceCount: null, private: null,
  };
}

type TorrentSource = { torrent: QueueTorrent } | { magnet: string } | { error: 'torrent_unavailable' | 'no_indexers' | 'indexer_unreachable' };

export async function readTorrent(indexers: IndexerService, link: string | null, magnet: string | null): Promise<TorrentSource> {
  const fallback = magnet?.startsWith('magnet:') ? { magnet } : null;
  if (!link) return fallback ?? { error: 'torrent_unavailable' };
  const indexer = downloaderOf(link);
  if (!indexer) return fallback ?? { error: 'no_indexers' };
  let got: Awaited<ReturnType<IndexerService['download']>>;
  try {
    got = await indexers.download(indexer, link);
  } catch (error) {
    if (!(error instanceof IndexerError)) throw error;
    return fallback ?? { error: 'indexer_unreachable' };
  }
  if ('magnet' in got) return got;
  try {
    return { torrent: torrentInfo(got.torrent) };
  } catch {
    return fallback ?? { error: 'torrent_unavailable' };
  }
}

// Answers with the torrent of a hash, from the first source that has it: the saved copy, the .torrent of the indexer when
// `read` is true, the download client, and the file list that the queue kept.
export async function sendTorrentDetail(res: Response, indexers: IndexerService, { hash, release, read, handle, manifest }: {
  hash: string | null; release: ReleaseRef | null; read: boolean; handle: ClientHandle | undefined; manifest?: string[];
}) {
  const saved = hash && db.data.torrents[hash];
  if (saved) {
    try {
      const torrent = torrentInfo(Buffer.from(saved, 'base64'));
      if (torrent.hash === hash) return void res.json({ ...torrent, comment: torrent.comment ? publicText(torrent.comment, release?.link) : null } satisfies QueueTorrent);
    } catch {
      // The saved copy cannot supply the file list.
    }
  }

  // After acceptance the queue can discard the saved torrent. Read the original metadata before using the client file list.
  const got = read ? await readTorrent(indexers, release?.link ?? null, null) : undefined;
  if (got && 'torrent' in got && (!hash || got.torrent.hash === hash)) {
    return void res.json({ ...got.torrent, comment: got.torrent.comment ? publicText(got.torrent.comment, release?.link) : null });
  }
  if (handle && hash) {
    try {
      const torrent = await handle.api.find(hash);
      if (torrent) {
        const files = (await handle.api.files(hash)).map(({ name, sizeBytes }) => ({ path: name, sizeBytes }));
        if (files.length) {
          const named = release ?? { title: torrent.name, link: null };
          return void res.json(detailOf(torrent.hash, named, files, files.reduce((sum, file) => sum + file.sizeBytes, 0), torrent.name || named.title));
        }
        if (torrent.status === 'metadata') return void res.status(202).json(null);
      }
    } catch (error) {
      if (error instanceof ClientError) return void res.status(502).json({ error: 'client_unreachable' });
      throw error;
    }
  }

  if (hash && release && manifest?.length) return void res.json(detailOf(hash, release, manifest.map((path) => ({ path, sizeBytes: null })), release.sizeBytes));
  const error = got && 'error' in got ? got.error : 'torrent_unavailable';
  res.status(error === 'indexer_unreachable' ? 502 : 409).json({ error });
}

// A magnet can contain a tracker key. Only an owner session can read the magnet.
export function sendMagnet(res: Response, magnet: string) {
  if (!res.locals.session) return void res.status(403).json({ error: 'session_required' });
  res.json({ magnet });
}

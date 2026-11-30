import type { RequestHandler } from 'express';
import { db } from '../../../../../../core/db.ts';
import { bannedKey } from '../../../../../../helpers/banned.ts';
import { sendTorrentDetail } from '../../../../../../helpers/torrent.ts';
import type { Clients, IndexerService } from '../../../../../../types.ts';

// The torrent that gave a file of the library.
export function libraryFileTorrentGet(indexers: IndexerService, clients: Clients): RequestHandler<{ key: string; fileId: string }> {
  return async (req, res) => {
    const file = db.data.files[req.params.fileId];
    const download = file?.titleKey === req.params.key && !bannedKey(file.titleKey) ? file.download : null;
    if (!download) return void res.status(404).json({ error: 'not_found' });
    // Only the queue keeps the release, with the link to the .torrent of the indexer.
    const release = Object.values(db.data.queue).find((entry) => entry.transferHash === download.hash && entry.release)?.release ?? null;
    await sendTorrentDetail(res, indexers, { hash: download.hash, release, read: Boolean(release?.link), handle: clients.get(download.clientId) });
  };
}

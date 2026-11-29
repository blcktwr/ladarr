import type { RequestHandler } from 'express';
import { db } from '../../../../../core/db.ts';
import { rejectedId, shown } from '../../../../../helpers/queue.ts';
import { sendTorrentDetail } from '../../../../../helpers/torrent.ts';
import { itemFor } from '../../../../../library/downloads/queue.ts';
import type { Clients, IndexerService } from '../../../../../types.ts';

export function queueEntryTorrentGet(indexers: IndexerService, clients: Clients): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const entry = db.data.queue[req.params.id];
    if (!entry || !shown(entry)) return void res.status(404).json({ error: 'not_found' });
    const key = typeof req.query.selection === 'string' ? req.query.selection : null;
    const item = itemFor(entry);
    const selected = item && (key
      ? (Object.hasOwn(item.selected, key) ? item.selected[key] : Object.values(item.selected).find(({ release }) => rejectedId(release) === key))
      : Object.values(item.selected).find(({ matches }) => Object.hasOwn(matches, entry.id)));
    const inspecting = key && item?.candidate && rejectedId(item.candidate) === key;
    const release = selected?.release ?? entry.release;
    if (key && !selected && inspecting) return void res.status(202).json(null);
    if (!release || (key && !selected && key !== (entry.transferHash ?? release.infoHash ?? rejectedId(release)))) return void res.status(404).json({ error: 'not_found' });

    await sendTorrentDetail(res, indexers, {
      hash: selected?.hash ?? entry.transferHash ?? release.infoHash,
      release,
      read: !selected || (selected.status === 'accepted' && Boolean(release.link)),
      handle: selected ? (selected.status === 'accepted' ? clients.get(selected.clientId) : undefined) : (entry.transferHash ? clients.get(entry.clientId) : undefined),
      manifest: selected?.manifest,
    });
  };
}

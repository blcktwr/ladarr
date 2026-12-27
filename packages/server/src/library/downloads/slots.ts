import { db } from '../../core/db.ts';
import { isActive, phaseOfEntry } from './queue.ts';
import type { Clients, QueueEntry } from '../../types.ts';

const busy = (entry: QueueEntry) => isActive(entry) && ['sending', 'downloading'].includes(phaseOfEntry(entry));

// A torrent that the ratio stopped uses no slot. A throttled torrent still uses one.
const stopped = (clientId: string, hash: string) => db.data.ratio.held[`${clientId}:${hash}`]?.action === 'stop';

// True when the torrent is one of the downloads of the queue.
export const usesSlot = (clientId: string, hash: string) => Object.values(db.data.queue).some((entry) => entry.clientId === clientId && entry.transferHash === hash && busy(entry));

// The downloads that a client runs now: one for each torrent in Sending or Downloading, and one for each send job that
// still waits for its slot. The targets of the same torrent count once.
export function runningDownloads(clients: Clients, clientId: string, own: ReadonlySet<string>) {
  const hashes = new Set<string>();
  for (const entry of Object.values(db.data.queue)) {
    if (entry.clientId !== clientId || entry.state.kind === 'cancelled' || own.has(entry.id)) continue;
    if (busy(entry) && entry.transferHash) hashes.add(entry.transferHash);
  }
  for (const item of Object.values(db.data.queueItems)) {
    const active = ['fetching', 'downloading', 'importing'].includes(item.state.kind);
    for (const torrent of Object.values(item.selected)) {
      if (torrent.status !== 'uncertain' || torrent.clientId !== clientId) continue;
      const ids = Object.keys(torrent.matches);
      // A send of a season goes on in each state of its item, as long as a target of it is not finished.
      const sending = torrent.send && ids.some((id) => db.data.queue[id] && isActive(db.data.queue[id]!));
      if (!active && !sending && !(item.state.kind === 'blocked' && torrent.sendMapped && ids.some((id) => db.data.queue[id]?.state.kind === 'fetching'))) continue;
      if (!ids.some((id) => own.has(id))) hashes.add(torrent.hash);
    }
  }
  for (const job of Object.values(db.data.jobs)) {
    if (job.type !== 'queue.send' || job.state !== 'running') continue;
    const { entryIds: ids, hash, uploadHash } = job.payload as { entryIds?: unknown; hash?: string; uploadHash?: string };
    if (!Array.isArray(ids)) continue;
    const entries = ids
      .filter((id): id is string => typeof id === 'string' && !own.has(id))
      .map((id) => db.data.queue[id])
      .filter((entry): entry is QueueEntry => Boolean(entry));
    if (!entries.length) continue;
    const leader = entries[0]!;
    if ((leader.clientId ?? clients.next()?.id) !== clientId) continue;
    hashes.add(hash ?? uploadHash ?? leader.transferHash ?? leader.release?.infoHash ?? job.id);
  }
  return [...hashes].filter((hash) => !stopped(clientId, hash)).length;
}

// True while the client has room for the torrent of these targets. A limit of zero means no limit.
export function hasFreeSlot(clients: Clients, clientId: string, own: ReadonlySet<string>) {
  const client = clients.get(clientId);
  if (!client || client.config.maxDownloads === 0) return true;
  return runningDownloads(clients, clientId, own) < client.config.maxDownloads;
}

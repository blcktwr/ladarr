import { db } from '../../core/db.ts';
import { log } from '../../core/log.ts';
import { withOutboundRequests } from '../../core/outbound.ts';
import { isBanned } from '../../helpers/banned.ts';
import { clientUrl, downloadLimit } from './qbittorrent.ts';
import { removeTorrent } from '../tools/remove.ts';
import { isActive, queueSeason } from './queue.ts';
import type { ClientHandle, ClientRead, Clients, Finder, MediaFile, Queue, QueueEntry, RatioTorrent, Title } from '../../types.ts';

// What a tracker says when it deleted a torrent. Add a text only when a real tracker sends it.
const DELETED = ['torrent has been deleted'];
// The loop wakes this often to see which client is due. A change of the setting applies at the next wake.
const WAKE_MS = 250;

type Fields = Record<string, unknown>;
type Answer = Awaited<ReturnType<ClientHandle['api']['maindata']>>;
export type WatchDeps = { queue: Queue; finder: Finder; clients: Clients; ratio?: { read: (reads: ClientRead[], silent?: string[]) => Promise<void> }; now?: () => number; onDeleted?: (entry: QueueEntry) => void };

// Reads `sync/maindata` of each client, and gives the reads of one cycle to the ratio. It also finds the torrents that the
// tracker deleted after the download. The client says in `sync/maindata` which torrent has a tracker error. The tracker
// text says why. For such a torrent, the target searches again, and the old torrent leaves the client when the new
// download is in the library.
export function createWatch({ queue, finder, clients, ratio, now = Date.now, onDeleted }: WatchDeps) {
  // The last `rid` of each client, and its torrents and trackers with what the client sent. The key is the id of the client.
  const states = new Map<string, { rid: number; address: string; torrents: Map<string, Fields>; trackers: Map<string, { domain: string; hashes: string[] }> }>();
  // When the trackers of a torrent were read last. The key is the client and the hash.
  const readAt = new Map<string, number>();
  // The torrents that stay in the client although the tracker deleted them, because a file or a download still uses them.
  const kept = new Set<string>();
  const startedAt = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = true;

  const keyOf = (clientId: string, hash: string) => `${clientId}\n${hash}`;

  // What the client sent before. A change of its host or port starts again.
  function known(handle: ClientHandle) {
    const state = states.get(handle.id);
    return state?.address === clientUrl(handle.config) ? state : undefined;
  }

  // Merges the answer of the client into its torrents. Returns the hashes whose flag turned on.
  function merge(handle: ClientHandle, answer: Answer) {
    const before = known(handle);
    const torrents = answer.full || !before ? new Map<string, Fields>() : before.torrents;
    const trackers = answer.full || !before ? new Map<string, { domain: string; hashes: string[] }>() : before.trackers;
    const turned = new Set<string>();
    for (const hash of answer.removed) {
      torrents.delete(hash);
      readAt.delete(keyOf(handle.id, hash));
      kept.delete(keyOf(handle.id, hash));
    }
    for (const [hash, fields] of Object.entries(answer.torrents)) {
      const merged = { ...(answer.full ? undefined : torrents.get(hash)), ...fields };
      if (merged.has_tracker_error === true && before?.torrents.get(hash)?.has_tracker_error !== true) turned.add(hash);
      torrents.set(hash, merged);
    }
    for (const [key, tracker] of Object.entries(answer.trackers)) trackers.set(key, tracker);
    for (const key of answer.removedTrackers) trackers.delete(key);
    states.set(handle.id, { rid: answer.rid, address: clientUrl(handle.config)!, torrents, trackers });
    return turned;
  }

  // The torrents of a client for the ratio, each with the domains of its trackers.
  function snapshot(handle: ClientHandle): ClientRead {
    const { address, torrents, trackers } = states.get(handle.id)!;
    const domains = new Map<string, Set<string>>();
    for (const { domain, hashes } of trackers.values()) {
      for (const hash of hashes) domains.set(hash, (domains.get(hash) ?? new Set()).add(domain));
    }
    const list = new Map<string, RatioTorrent>();
    for (const [hash, fields] of torrents) {
      list.set(hash, {
        name: String(fields.name ?? ''),
        tags: String(fields.tags ?? ''),
        uploaded: Number(fields.uploaded ?? 0),
        downloaded: Number(fields.downloaded ?? 0),
        dlLimit: downloadLimit(fields.dl_limit),
        state: String(fields.state ?? ''),
        progress: Number(fields.progress ?? 0),
        addedOn: Number(fields.added_on ?? 0),
        domains: [...(domains.get(hash) ?? [])],
      });
    }
    return { clientId: handle.id, address, torrents: list };
  }

  // The tracker rows say that the tracker deleted the torrent.
  const isDeleted = (trackers: { status: string; message: string }[] | null) =>
    Boolean(trackers?.length) && trackers!.every((tracker) => tracker.status === 'tracker_error' && DELETED.some((text) => tracker.message.toLowerCase().includes(text)));

  // The file of the torrent, when the torrent is one that ladarr can replace: it is complete, and only one file of one title uses it. Another app can have added it.
  function candidate(handle: ClientHandle, hash: string, fields: Fields, files: MediaFile[]): { file: MediaFile; title: Title } | undefined {
    if (!(Number(fields.progress) >= 1) || kept.has(keyOf(handle.id, hash))) return;
    const [file] = files;
    if (files.length !== 1 || !file || file.episodes.length > 1) return;
    const title = db.data.titles[file.titleKey];
    if (!title || title.paused || isBanned(title.meta.originalLanguage) || !finder.usableIndexers(title).length) return;
    if (title.mediaType !== 'movie' && !file.episodes.length) return;
    return { file, title };
  }

  // Asks the queue for a new search of the target of the file. The target keeps its file until the new download replaces it.
  function request(handle: ClientHandle, hash: string, { file, title }: { file: MediaFile; title: Title }) {
    const episode = file.episodes[0];
    const entry = queue.ensure(title.key, title.mediaType === 'movie' ? null : episode!.season, title.mediaType === 'movie' ? null : episode!.number);
    if (!queue.request(entry, 'tracker deleted')) return;
    // The flag is set at once. Without it, the sweep closes an episode target that has a file before the search runs.
    entry.replaceDestination = true;
    entry.deleted = { clientId: handle.id, hash };
    queue.touch(entry);
    finder.enqueueSearch({ titleKey: entry.titleKey, season: queueSeason(entry), entryIds: [entry.id], fresh: true, replace: true });
    onDeleted?.(entry);
  }

  // True when a library file, or a download of another target, still uses the torrent.
  const used = (clientId: string, hash: string, except?: QueueEntry) =>
    Object.values(db.data.files).some((file) => file.download?.clientId === clientId && file.download.hash === hash) ||
    Object.values(db.data.queue).some((other) => other !== except && isActive(other) && other.clientId === clientId && other.transferHash === hash);

  async function drop(handle: ClientHandle, ref: { clientId: string; hash: string }, title: Title | undefined) {
    try {
      await removeTorrent(handle, ref, title, handle.config.deleteFiles);
      return true;
    } catch (error) {
      log.warn('could not remove deleted torrent', { clientId: ref.clientId, hash: ref.hash, error: String(error) });
      return false;
    }
  }

  // A torrent with the flag and another text is read again after the time of the client. The text can change while the
  // flag stays. Null: the trackers were not read.
  async function trackersOf(handle: ClientHandle, hash: string, turned: Set<string>) {
    const key = keyOf(handle.id, hash);
    const last = readAt.get(key);
    if (!turned.has(hash) && last !== undefined && now() - last < handle.config.rereadMinutes * 60_000) return null;
    try {
      const trackers = await handle.api.trackers(hash);
      readAt.set(key, now());
      return trackers;
    } catch {
      return null;
    }
  }

  // Removes each deleted torrent whose library files have another torrent now. It asks for no search.
  async function removeReplaced(handle: ClientHandle, flagged: string[], turned: Set<string>) {
    for (const hash of flagged) {
      const old = db.data.replacedTorrents[hash];
      // A target that asked for a search removes its old torrent itself.
      if (old?.clientId !== handle.id || used(handle.id, hash) || Object.values(db.data.queue).some((entry) => entry.deleted?.hash === hash)) continue;
      if (isDeleted(await trackersOf(handle, hash, turned))) await drop(handle, { clientId: handle.id, hash }, db.data.titles[old.titleKey]);
    }
  }

  // Reads the changes of one client. Returns the hashes whose flag turned on, or null when the client does not answer.
  async function read(handle: ClientHandle) {
    try {
      return merge(handle, await handle.api.maindata(known(handle)?.rid ?? 0));
    } catch {
      return null;
    }
  }

  // Asks for a search for each torrent that the tracker deleted.
  async function replace(handle: ClientHandle, turned: Set<string>) {
    const flagged: string[] = [];
    for (const [hash, fields] of states.get(handle.id)!.torrents) {
      if (fields.has_tracker_error === true) flagged.push(hash);
      else {
        readAt.delete(keyOf(handle.id, hash));
        kept.delete(keyOf(handle.id, hash));
      }
    }
    if (!flagged.length) return;
    await removeReplaced(handle, flagged, turned);
    const byHash = new Map<string, MediaFile[]>();
    for (const file of Object.values(db.data.files)) {
      if (file.download?.clientId !== handle.id) continue;
      byHash.set(file.download.hash, [...(byHash.get(file.download.hash) ?? []), file]);
    }
    const deleted: { hash: string; found: NonNullable<ReturnType<typeof candidate>> }[] = [];
    for (const hash of flagged) {
      const fields = states.get(handle.id)!.torrents.get(hash);
      const found = fields && candidate(handle, hash, fields, byHash.get(hash) ?? []);
      if (found && isDeleted(await trackersOf(handle, hash, turned))) deleted.push({ hash, found });
    }
    // The requests go together, after the last read of the trackers. A search that starts at the first request then has all the targets of its season.
    for (const { hash, found } of deleted) request(handle, hash, found);
  }

  // Removes the old torrent of each target whose new download is in the library.
  async function remove(handle: ClientHandle) {
    for (const entry of Object.values(db.data.queue)) {
      const deleted = entry.deleted;
      if (!deleted || deleted.clientId !== handle.id || entry.state.kind !== 'available') continue;
      if (entry.transferHash === deleted.hash || used(deleted.clientId, deleted.hash, entry)) kept.add(keyOf(deleted.clientId, deleted.hash));
      else if (!(await drop(handle, deleted, db.data.titles[entry.titleKey]))) continue;
      if (entry.deleted === deleted) {
        delete entry.deleted;
        queue.touch(entry);
      }
    }
  }

  // A client with `replaceDeleted` off gets no search. A target that asked for a search before still gets its old torrent removed.
  async function step(handle: ClientHandle, reads: ClientRead[], silent: string[]) {
    const turned = await read(handle);
    if (turned && ratio) reads.push(snapshot(handle));
    if (!turned) silent.push(handle.id);
    if (handle.config.replaceDeleted) {
      if (!turned) return;
      await replace(handle, turned);
    }
    await remove(handle);
  }

  // The ratio gets the reads of one cycle together, so the order of the answers does not change its result. It also
  // gets the clients that did not answer.
  async function report(reads: ClientRead[], silent: string[]) {
    if (!ratio || (!reads.length && !silent.length)) return;
    try {
      await withOutboundRequests(() => ratio.read(reads, silent));
    } catch (error) {
      log.error('ratio of the clients failed', { error });
    }
  }

  async function tick() {
    const reads: ClientRead[] = [];
    const silent: string[] = [];
    for (const handle of clients.all()) {
      try {
        await withOutboundRequests(() => step(handle, reads, silent));
      } catch (error) {
        log.error('watch of the client failed', { error });
      }
    }
    await report(reads, silent);
  }

  // Each client has its own interval. The loop reads the setting again at each wake.
  async function wake() {
    // The clock does not go back, so a change of the system time does not stop the reads.
    const at = performance.now();
    const due = clients.all().filter((handle) => at - (startedAt.get(handle.id) ?? -Infinity) >= handle.config.trackerSeconds * 1000);
    const reads: ClientRead[] = [];
    const silent: string[] = [];
    await Promise.all(
      due.map(async (handle) => {
        startedAt.set(handle.id, at);
        try {
          await withOutboundRequests(() => step(handle, reads, silent));
        } catch (error) {
          log.error('watch of the client failed', { error });
        }
      }),
    );
    await report(reads, silent);
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = wake().finally(() => {
        running = undefined;
        schedule();
      });
    }, WAKE_MS);
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  return {
    tick,
    start() {
      clearTimeout(timer);
      stopped = false;
      schedule();
    },
    stop,
    async pause() {
      stop();
      await running;
    },
    reset() {
      states.clear();
      readAt.clear();
      kept.clear();
      startedAt.clear();
    },
  };
}

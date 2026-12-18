import { db } from '../../core/db.ts';
import { log } from '../../core/log.ts';
import { withOutboundRequests } from '../../core/outbound.ts';
import { isBanned } from '../../helpers/banned.ts';
import { removeTorrent } from '../tools/remove.ts';
import { isActive, queueSeason } from './queue.ts';
import type { ClientHandle, Clients, Finder, MediaFile, Queue, Title } from '../../types.ts';

// What a tracker says when it deleted a torrent. Add a text only when a real tracker sends it.
const DELETED = ['torrent has been deleted'];
// The loop wakes this often to see which client is due. A change of the setting applies at the next wake.
const WAKE_MS = 250;

type Fields = Record<string, unknown>;
type Answer = Awaited<ReturnType<ClientHandle['api']['maindata']>>;
export type WatchDeps = { queue: Queue; finder: Finder; clients: Clients; now?: () => number };

// Finds the torrents that the tracker deleted after the download. The client says in `sync/maindata` which torrent has a
// tracker error. The tracker text says why. For such a torrent, the target searches again, and the old torrent leaves the
// client when the new download is in the library.
export function createWatch({ queue, finder, clients, now = Date.now }: WatchDeps) {
  // The last `rid` of each client, and its torrents with the fields that the client sent. The key is the id of the client.
  const states = new Map<string, { rid: number; torrents: Map<string, Fields> }>();
  // When the trackers of a torrent were read last. The key is the client and the hash.
  const readAt = new Map<string, number>();
  // The torrents that stay in the client although the tracker deleted them, because a file or a download still uses them.
  const kept = new Set<string>();
  const startedAt = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = true;

  const keyOf = (clientId: string, hash: string) => `${clientId}\n${hash}`;

  // Merges the answer of the client into its torrents. Returns the hashes whose flag turned on.
  function merge(handle: ClientHandle, answer: Answer) {
    const before = states.get(handle.id);
    const torrents = answer.full || !before ? new Map<string, Fields>() : before.torrents;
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
    states.set(handle.id, { rid: answer.rid, torrents });
    return turned;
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
  }

  // Reads the changes of one client, and asks for a search for each torrent that the tracker deleted. False when the client does not answer.
  async function read(handle: ClientHandle) {
    let answer: Answer;
    try {
      answer = await handle.api.maindata(states.get(handle.id)?.rid ?? 0);
    } catch {
      return false;
    }
    const turned = merge(handle, answer);
    const flagged: string[] = [];
    for (const [hash, fields] of states.get(handle.id)!.torrents) {
      if (fields.has_tracker_error === true) flagged.push(hash);
      else {
        readAt.delete(keyOf(handle.id, hash));
        kept.delete(keyOf(handle.id, hash));
      }
    }
    if (!flagged.length) return true;
    const byHash = new Map<string, MediaFile[]>();
    for (const file of Object.values(db.data.files)) {
      if (file.download?.clientId !== handle.id) continue;
      byHash.set(file.download.hash, [...(byHash.get(file.download.hash) ?? []), file]);
    }
    const deleted: { hash: string; found: NonNullable<ReturnType<typeof candidate>> }[] = [];
    for (const hash of flagged) {
      const key = keyOf(handle.id, hash);
      const last = readAt.get(key);
      // A torrent with the flag and another text is read again after the time of the client. The text can change while the flag stays.
      if (!turned.has(hash) && last !== undefined && now() - last < handle.config.rereadMinutes * 60_000) continue;
      const found = candidate(handle, hash, states.get(handle.id)!.torrents.get(hash)!, byHash.get(hash) ?? []);
      if (!found) continue;
      let trackers: Awaited<ReturnType<ClientHandle['api']['trackers']>>;
      try {
        trackers = await handle.api.trackers(hash);
      } catch {
        continue;
      }
      readAt.set(key, now());
      if (isDeleted(trackers)) deleted.push({ hash, found });
    }
    // The requests go together, after the last read of the trackers. A search that starts at the first request then has all the targets of its season.
    for (const { hash, found } of deleted) request(handle, hash, found);
    return true;
  }

  // Removes the old torrent of each target whose new download is in the library.
  async function remove(handle: ClientHandle) {
    for (const entry of Object.values(db.data.queue)) {
      const deleted = entry.deleted;
      if (!deleted || deleted.clientId !== handle.id || entry.state.kind !== 'available') continue;
      const used =
        entry.transferHash === deleted.hash ||
        Object.values(db.data.files).some((file) => file.download?.clientId === deleted.clientId && file.download.hash === deleted.hash) ||
        Object.values(db.data.queue).some((other) => other !== entry && isActive(other) && other.clientId === deleted.clientId && other.transferHash === deleted.hash);
      if (!used) {
        try {
          await removeTorrent(handle, deleted, db.data.titles[entry.titleKey], handle.config.deleteFiles);
        } catch (error) {
          log.warn('could not remove deleted torrent', { clientId: deleted.clientId, hash: deleted.hash, error: String(error) });
          continue;
        }
      } else kept.add(keyOf(deleted.clientId, deleted.hash));
      if (entry.deleted === deleted) {
        delete entry.deleted;
        queue.touch(entry);
      }
    }
  }

  // A client with `replaceDeleted` off is not read. A target that asked for a search before still gets its old torrent removed.
  async function step(handle: ClientHandle) {
    if (handle.config.replaceDeleted && !(await read(handle))) return;
    await remove(handle);
  }

  async function tick() {
    for (const handle of clients.all()) {
      try {
        await withOutboundRequests(() => step(handle));
      } catch (error) {
        log.error('watch of the client failed', { error });
      }
    }
  }

  // Each client has its own interval. The loop reads the setting again at each wake.
  async function wake() {
    // The clock does not go back, so a change of the system time does not stop the reads.
    const at = performance.now();
    const due = clients.all().filter((handle) => at - (startedAt.get(handle.id) ?? -Infinity) >= handle.config.trackerSeconds * 1000);
    await Promise.all(
      due.map(async (handle) => {
        startedAt.set(handle.id, at);
        try {
          await withOutboundRequests(() => step(handle));
        } catch (error) {
          log.error('watch of the client failed', { error });
        }
      }),
    );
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

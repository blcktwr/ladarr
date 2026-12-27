import { db } from '../core/db.ts';
import { JobError } from '../core/jobs.ts';
import { withTitleLock } from '../core/title-lock.ts';
import { isBanned } from '../helpers/banned.ts';
import { attachTorrent } from '../library/downloads/attach.ts';
import * as steps from '../library/downloads/steps.ts';
import { ClientError } from '../library/downloads/qbittorrent.ts';
import { isActive } from '../library/downloads/queue.ts';
import { isMonitored } from '../library/library.ts';
import { scanTitle } from '../library/scan.ts';
import { verificationOf } from '../library/verification.ts';
import type { Db, Handler, LibraryVerifyDeps, QueueEntry, SourceDownload, Title, Torrent, VerificationState } from '../types.ts';

const present = (fileId: string | null) => Boolean(fileId && db.data.files[fileId] && !db.data.files[fileId]!.missing);
const episodeKey = (season: number, number: number) => `${season}x${number}`;

// The source monitors each episode. The season of the source is only the fallback. A difference becomes an override,
// and an agreement removes an old override, so the source decides the state of the episode it knows.
function applyEpisodes(title: Title, state: VerificationState) {
  for (const source of state.episodes) {
    const episode = title.episodes.find((item) => item.season === source.season && item.number === source.number);
    if (!episode) continue;
    if (!episode.airDate && source.airDateUtc) episode.airDate = source.airDateUtc;
    episode.override = null;
    const natural = isMonitored(title, episode);
    episode.override = natural === source.monitored ? null : source.monitored ? 'monitored' : 'unmonitored';
  }
}

export function libraryVerifyHandler({ queue, clients, finder, events, enqueue, ratio }: LibraryVerifyDeps): Handler {
  async function verify(key: string, signal: AbortSignal) {
    const title = db.data.titles[key];
    const state = verificationOf(key);
    // The title left the library while the verification waited. Its work goes with it.
    if (!title) {
      delete db.data.verifications[key];
      return;
    }
    // The work of a banned title stays pending, and it runs after the ban goes.
    if (!state || isBanned(title.meta.originalLanguage)) return;

    // The facts of the title come from the refresh job. The verification waits for them and keeps its work.
    if (title.mediaType === 'tv' && title.episodesLoadedAt === null) throw new JobError('outage', 'The episodes are not loaded yet.');
    if (title.mediaType === 'movie' && title.metaLoadedAt === null) throw new JobError('outage', 'The metadata is not loaded yet.');
    signal.throwIfAborted();

    applyEpisodes(title, state);

    // The folder decides which targets already have a file.
    const scan = await scanTitle(key, clients);
    if (scan.status === 'root_unavailable' || scan.status === 'changed') throw new JobError('outage', 'The folder of the title cannot be read.');

    // The torrents that the backup records: only the ones that are still in a client.
    const handles = clients.all();
    const selected = new Map<string, SourceDownload>();
    let torrents = new Map<string, Torrent>();
    if (handles.length) {
      if (title.mediaType === 'movie') {
        const newest = [...state.downloads].sort((a, b) => b.id - a.id)[0];
        if (newest) selected.set('movie', newest);
      } else {
        for (const download of state.downloads) for (const episode of download.episodes) {
          const episodeOf = episodeKey(episode.season, episode.number);
          const current = selected.get(episodeOf);
          if (!current || download.id > current.id) selected.set(episodeOf, download);
        }
      }
      // A hash that another title works with stays with that title.
      const busy = new Set(Object.values(db.data.queue).filter((entry) => entry.titleKey !== key && entry.transferHash && isActive(entry)).map((entry) => entry.transferHash!));
      const hashes = [...new Set([...selected.values()].map((download) => download.hash))].filter((hash) => !busy.has(hash));
      const found = new Map<string, { handle: (typeof handles)[number]; torrent: Torrent }>();
      for (const handle of handles) {
        let list: Torrent[];
        try {
          list = await clients.byHashes(handle, hashes);
        } catch (error) {
          // An unknown association is not a missing one. The search waits for the client.
          if (error instanceof ClientError) throw new JobError('outage', 'The download client did not answer.');
          throw error;
        }
        for (const torrent of list) if (!found.has(torrent.hash)) found.set(torrent.hash, { handle, torrent });
      }
      torrents = new Map([...found].map(([hash, item]) => [hash, item.torrent]));
      signal.throwIfAborted();

      // A target for each association that the source monitors and that has no file. The air date stops a search only.
      const byHash = new Map<string, QueueEntry[]>();
      for (const [episodeOf, download] of selected) {
        if (!hashes.includes(download.hash)) continue;
        const torrent = torrents.get(download.hash);
        if (!torrent) continue;
        // The newest event failed and the torrent is not complete. A search is better than a known bad download.
        if (download.failed && !torrent.complete) continue;
        let target: QueueEntry | undefined;
        if (title.mediaType === 'movie') {
          if (title.paused || present(title.fileId)) continue;
          target = queue.ensure(key, null, null);
        } else {
          if (title.paused) continue;
          const episode = title.episodes.find((item) => episodeKey(item.season, item.number) === episodeOf);
          if (!episode || !isMonitored(title, episode) || present(episode.fileId)) continue;
          target = queue.ensure(key, episode.season, episode.number);
        }
        // A target that already works with this torrent keeps its work.
        if (target && target.state.kind !== 'blocked' && target.state.kind !== 'paused' && !(target.transferHash === download.hash && isActive(target))) byHash.set(download.hash, [...(byHash.get(download.hash) ?? []), target]);
      }
      // The client can answer slowly. The title and its files may have changed, so each target is checked again.
      for (const [hash, targets] of byHash) {
        const item = found.get(hash);
        if (!item || db.data.titles[key] !== title) continue;
        await attachTorrent({ queue, ratio }, { handle: item.handle, torrent: item.torrent, targets, cause: 'download found in the backup' });
        if (item.torrent.complete) enqueue({ type: 'import.run', payload: { hash }, dedupeKey: `import:${hash}`, priority: targets.some((target) => target.priority !== null) });
      }
    }

    // The scan can find the file of a target that still waits. Its old entry is done, so the queue does not show work
    // that the library already has.
    for (const entry of Object.values(db.data.queue)) {
      if (entry.titleKey !== key || !isActive(entry) || entry.state.kind === 'blocked' || entry.state.kind === 'paused') continue;
      const fileId = title.mediaType === 'movie'
        ? title.fileId
        : (title.episodes.find((episode) => episode.season === entry.season && episode.number === entry.number)?.fileId ?? null);
      if (!present(fileId)) continue;
      queue.enter(entry, 'importing', 'validate the library association');
      queue.endAttempt(entry, 'imported', 'the file is in the library');
      queue.complete(entry, 'file is in the library');
      steps.write(entry, steps.inLibrary(db.data.files[fileId!]!.path));
    }

    // Search every target that is still missing, monitored, and aired. An attached torrent holds its target, so it
    // is not searched again.
    if (!title.paused) finder.requestSearch(key, { reason: 'import verification' });

    // A second import can add hashes while this run waits. It keeps the state pending, and the next run reads them.
    const current = verificationOf(key);
    if (current && current.updatedAt === state.updatedAt) current.pending = false;
    events.publish('library.changed', { key });
  }

  return {
    concurrency: 2,
    // A client or a root can stay off for a long time. The periodic sweep starts the pending work again, so the
    // verification never ends because of the retry budget.
    maxAttempts: 1_000_000,
    run: (job, { signal }) => {
      const key = (job.payload as { key: string }).key;
      return withTitleLock(key, () => verify(key, signal));
    },
  };
}

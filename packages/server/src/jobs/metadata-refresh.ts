import { db } from '../core/db.ts';
import { enqueue } from '../core/jobs.ts';
import { withTitleLock } from '../core/title-lock.ts';
import { isActive } from '../library/downloads/queue.ts';
import * as steps from '../library/downloads/steps.ts';
import { mergeEpisodes } from '../library/library.ts';
import { normalizeNumbering } from '@ladarr/shared/numbering';
import { scanJob } from '../library/scan.ts';
import { verifyJob } from '../library/verification.ts';
import type { Db, Episode, EpisodeMeta, Events, Handler, Title, TitleMeta, Tmdb } from '../types.ts';

// An episode that a saved numbering range, an active acquisition, or a pending import step names. TMDB must not drop it
// while one of them refers to it.
function referenced(title: Title, season: number, number: number) {
  if (normalizeNumbering(title.numbering).ranges.some((range) => range.season === season && number >= range.from && number <= range.to)) return true;
  const inQueue = Object.values(db.data.queue).some((entry) => entry.titleKey === title.key && isActive(entry) && entry.season === season && entry.number === number);
  if (inQueue) return true;
  return Object.values(db.data.imports).some((journal) => journal.titleKey === title.key && journal.steps.some((step) => step.episodes.some((episode) => episode.season === season && episode.number === number)));
}

// The facts of a title that a person reads in its log: the ones that move its searches.
function changesOf(before: { meta: TitleMeta; episodes: Episode[] }, meta: TitleMeta, fetched: EpisodeMeta[]) {
  const point = (episode: EpisodeMeta) => `${episode.season}x${episode.number}`;
  const old = new Map(before.episodes.filter((episode) => !episode.removedFromTmdb).map((episode) => [point(episode), episode]));
  const kept = new Set(fetched.map(point));
  const added = fetched.filter((episode) => !old.has(point(episode))).length;
  const removed = [...old.keys()].filter((key) => !kept.has(key)).length;
  const dates = (facts: TitleMeta) => JSON.stringify([facts.date, facts.releaseDates]);
  return [
    ...(before.meta.title !== meta.title ? ['the title'] : []),
    ...(dates(before.meta) !== dates(meta) ? ['the release dates'] : []),
    ...(added ? [steps.newEpisodes(added)] : []),
    ...(removed ? [steps.removedEpisodes(removed)] : []),
    ...(fetched.some((episode) => old.has(point(episode)) && old.get(point(episode))!.airDate !== episode.airDate) ? ['the air dates'] : []),
  ];
}

export function metadataRefreshHandler({ tmdb, events }: { tmdb: Tmdb; events: Events }): Handler {
  // The first search of a title waits for the episodes. It starts at once when they arrive, so its row does not wait
  // for the retry of the job.
  function resumeInitialSearch(key: string) {
    const dedupeKey = `initial:${key}`;
    if (Object.values(db.data.jobs).some((job) => job.dedupeKey === dedupeKey && job.state === 'waiting')) enqueue({ type: 'queue.initial', payload: { key }, dedupeKey });
  }

  async function refresh(key: string, signal: AbortSignal) {
    const title = db.data.titles[key];
    if (!title) return;

    // Every request comes first. If one fails, the saved data stays as it is, and the job tries again later.
    const meta = await tmdb.details(title.mediaType, title.tmdbId, 0);
    const fetched: EpisodeMeta[] = [];
    if (title.mediaType === 'tv') {
      for (const season of meta.seasons) {
        if (season.episodeCount === 0) continue;
        signal.throwIfAborted();
        fetched.push(...(await tmdb.season(title.tmdbId, season.seasonNumber, 0)));
      }
    }

    // No await from here, so the change lands in one step. The lock keeps a save of the numbering and a search from
    // writing the title between the read and the write.
    await withTitleLock(key, async () => {
      const current = db.data.titles[key];
      if (!current) return;
      const firstMeta = current.metaLoadedAt === null;
      const firstLoad = current.mediaType === 'tv' && current.episodesLoadedAt === null;
      const changes = changesOf(current, meta, fetched);
      // An episode that a map, an acquisition, or a pending import step names stays, also when TMDB drops it.
      current.episodes = current.mediaType === 'tv' ? mergeEpisodes(current.episodes, fetched, (episode) => referenced(current, episode.season, episode.number)) : current.episodes;
      current.meta = meta;
      current.refreshedAt = Date.now();
      if (firstMeta) current.metaLoadedAt = current.refreshedAt;
      if (current.mediaType === 'tv') current.episodesLoadedAt = Date.now();
      if (firstLoad) steps.writeTitle(current, steps.episodesLoaded(current.episodes.length, new Set(current.episodes.map((episode) => episode.season)).size));
      else if (firstMeta && current.mediaType === 'movie') steps.writeTitle(current, steps.movieLoaded());
      else if (changes.length) steps.writeTitle(current, steps.metadataChanged(changes));
      // The files of a series are matched to episodes, so the scan waits for the episodes. A movie that entered the
      // queue first waits for its facts, because the scan matches its file by the name of the title.
      if (current.mediaType === 'tv' && current.folder) enqueue(scanJob(key));
      if (current.mediaType === 'movie' && firstMeta && current.folder) enqueue(scanJob(key));
      if (firstLoad || (current.mediaType === 'movie' && firstMeta)) resumeInitialSearch(key);
      // A verification that waited for the facts of the title starts now.
      if (db.data.verifications[key]?.pending) enqueue(verifyJob(key));
      events.publish('library.changed', { key });
    });
  }

  return {
    concurrency: 2,
    run: (job, { signal }) => refresh((job.payload as { key: string }).key, signal),
    failed: (job, failure) => {
      const title = db.data.titles[(job.payload as { key: string }).key];
      if (!title) return;
      const { error, attempt, retryInMs } = failure;
      steps.writeTitle(title, retryInMs === null ? steps.refreshStopped(error, attempt) : steps.retry(error, 'metadata refresh', { ...failure, retryInMs }));
    },
  };
}

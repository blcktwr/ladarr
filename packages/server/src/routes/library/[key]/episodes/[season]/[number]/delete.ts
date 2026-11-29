import { db } from '../../../../../../core/db.ts';
import { entryId, isActive } from '../../../../../../library/downloads/queue.ts';
import * as steps from '../../../../../../library/downloads/steps.ts';
import { enqueueSelection } from '../../../../../../library/grab/grab.ts';
import { dropTargets } from '../../../../../../library/tools/remove.ts';
import { changed, detail } from '../../../../../../helpers/library.ts';
import type { RequestHandler } from 'express';
import type { EnqueueInput, Events, Job, Queue, QueueEntry, Title } from '../../../../../../types.ts';

// Discards one episode of a series: it stops being monitored, the file association goes, and its target leaves the
// queue. The season can then end without it, because the person decided that the metadata has an episode it lacks.
export function libraryEpisodeDiscard({ events, queue, enqueue }: { events: Events; queue?: Queue; enqueue: (input: EnqueueInput) => Job }): RequestHandler<{ key: string; season: string; number: string }> {
  return async (req, res) => {
    const title: Title = res.locals.title;
    const season = Number(req.params.season);
    const number = Number(req.params.number);
    const episode = title.mediaType === 'tv' ? title.episodes.find((item) => item.season === season && item.number === number) : undefined;
    if (!episode) return void res.status(404).json({ error: 'not_found' });
    const id = entryId(title.key, season, number);
    const entry: QueueEntry | undefined = db.data.queue[id];
    const item = entry && queue?.itemFor(entry);
    if (entry && queue && entry.attempt > 0 && isActive(entry)) {
      queue.endAttempt(entry, 'cancelled', 'episode discarded');
      queue.cancel(entry, 'episode discarded');
    }
    // The log of the title keeps the line. The log of the episode goes with its target.
    steps.writeFile(title, [{ season, number }], steps.byUser.discarded());
    if (entry) dropTargets([entry]);
    for (const file of Object.values(db.data.files)) {
      if (file.titleKey !== title.key) continue;
      file.episodes = file.episodes.filter((point) => point.season !== season || point.number !== number);
    }
    episode.fileId = null;
    episode.override = 'unmonitored';
    const stop = item?.state.kind === 'blocked' ? item.state.problem : null;
    if (queue && item && (stop?.code === 'pack_partial' || (stop?.code === 'no_results' && stop.detail === id))) {
      const remaining = item.entryIds.map((id) => db.data.queue[id]!).filter(isActive);
      if (remaining.length && remaining.every((member) => member.state.kind === 'fetching')) {
        queue.transitionItem(item, { kind: 'fetching' });
        enqueueSelection(item, enqueue);
      }
    }
    // A file that another target chose for this episode no longer names it.
    for (const other of Object.values(db.data.queue)) {
      if (other.titleKey !== title.key || !other.manualMatch) continue;
      const covers = other.manualMatch.covers.filter((point) => point.season !== season || point.number !== number);
      if (covers.length === other.manualMatch.covers.length) continue;
      other.manualMatch = covers.length ? { ...other.manualMatch, covers } : null;
      queue?.touch(other);
    }
    await changed(events, title.key);
    queue?.notify();
    res.json({ title: detail(title) });
  };
}

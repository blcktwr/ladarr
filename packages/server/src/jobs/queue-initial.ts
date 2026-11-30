import { JobError } from '../core/jobs.ts';
import { withTitleLock } from '../core/title-lock.ts';
import { db } from '../core/db.ts';
import { isBanned } from '../helpers/banned.ts';
import { isActive } from '../library/downloads/queue.ts';
import * as steps from '../library/downloads/steps.ts';
import { movieEligibleAt } from '../library/library.ts';
import type { Db, Finder, Handler, Queue, Title } from '../types.ts';

const MAX_ATTEMPTS = 10;

// Why the search of a title has no target to start.
function nothingDue(title: Title) {
  if (title.mediaType === 'tv') return steps.nothingDue.noEpisode();
  if (title.fileId && db.data.files[title.fileId]?.missing === false) return steps.nothingDue.hasFile();
  const at = movieEligibleAt(title);
  return at === null ? steps.nothingDue.noDate() : steps.nothingDue.notReleased(at);
}

export function queueInitialHandler({ queue, finder }: { queue: Queue; finder: Finder }): Handler {
  return {
    concurrency: 1,
    maxAttempts: MAX_ATTEMPTS,
    // The search for a title that the user just added, and the search after an import. A series waits until its
    // episodes are loaded.
    run: async (job) => {
      const { key, reason = 'title added' } = job.payload as { key: string; reason?: string };
      const title = db.data.titles[key];
      if (!title || title.paused || isBanned(title.meta.originalLanguage)) return;
      // A title that entered the queue first waits for the facts that the search needs.
      const waits = title.mediaType === 'movie' ? title.metaLoadedAt === null : !title.episodesLoadedAt;
      if (waits) {
        // The first run says why the search waits. The next runs wait without a new line.
        if (job.attempts >= MAX_ATTEMPTS) steps.writeTitle(title, steps.metadataMissing(MAX_ATTEMPTS));
        else if (job.attempts <= 1) steps.writeTitle(title, steps.metadataWait(title.mediaType));
        // The page reads the pending row again, so a failure that ends the job removes it.
        queue.notify();
        throw new JobError('outage', title.mediaType === 'movie' ? 'The metadata is not loaded yet.' : 'The episodes are not loaded yet.');
      }
      // A title with nothing to search leaves the queue. The page learns it from this message.
      await withTitleLock(key, async () => {
        if (finder.requestSearch(title.key, { reason }).length) return;
        // The line of the import says the end of an import, and a title with work has the lines of that work.
        if (reason !== 'import ended' && !Object.values(db.data.queue).some((entry) => entry.titleKey === key && isActive(entry))) {
          steps.writeTitle(title, nothingDue(title));
        }
        queue.notify();
      });
    },
  };
}

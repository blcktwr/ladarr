import { db } from '../core/db.ts';
import { withTitleLock } from '../core/title-lock.ts';
import * as steps from '../library/downloads/steps.ts';
import type { Finder, Handler, SearchPayload } from '../types.ts';

export function queueSearchHandler(finder: Finder): Handler {
  return {
    concurrency: 1,
    maxAttempts: 6,
    canStart: finder.canStartSearch,
    failed: (job, failure) => steps.jobFailed(failure, 'search', (job.payload as SearchPayload).entryIds),
    run: (job, { signal }) => {
      const payload = job.payload as SearchPayload;
      // The verification reads the files and the client for the same title. A search that waits for the lock reads
      // the state that the verification left.
      return withTitleLock(payload.titleKey, async (outside) => {
        if (db.data.jobs[job.id]) await finder.search(payload, signal, job.attempts >= 6, outside);
      });
    },
  };
}

import { db } from '../core/db.ts';
import { withTitleLock } from '../core/title-lock.ts';
import * as steps from '../library/downloads/steps.ts';
import { importLocal } from '../library/imports/local.ts';
import type { Clients, Handler, Queue, RatioService } from '../types.ts';

// Reads the folder of a title again and takes the files that are there. It runs after a match by the user and after a
// restart, so a target that stopped on its folder resolves without a search.
export function importLocalHandler({ queue, clients, ratio }: { queue: Queue; clients: Clients; ratio?: RatioService }): Handler {
  return {
    concurrency: 1,
    maxAttempts: 3,
    failed: (job, failure) => {
      const { titleKey, entryIds } = job.payload as { titleKey: string; entryIds?: string[] };
      steps.jobFailed(failure, 'local import', entryIds ?? Object.values(db.data.queue).filter((entry) => entry.titleKey === titleKey).map(({ id }) => id));
    },
    run: async (job) => {
      const { titleKey, entryIds, localOnly } = job.payload as { titleKey: string; entryIds?: string[]; localOnly?: boolean };
      await withTitleLock(titleKey, () => importLocal({ queue, clients, ratio }, { titleKey, entryIds, localOnly }));
    },
  };
}

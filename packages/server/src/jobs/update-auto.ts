import { db } from '../core/db.ts';
import { log } from '../core/log.ts';
import { UpdateError } from '../system/update.ts';
import { checkForUpdate } from '../system/version.ts';
import type { Handler, UpdateDeps } from '../types.ts';

const EVERY_MS = 24 * 60 * 60_000;

export function updateAutoHandler({ installUpdate, pauseQueue, resumeQueue, restart }: UpdateDeps): Handler {
  let lastTry = -Infinity;

  async function update() {
    try {
      // The check comes first, so a day with no release does not stop the queue.
      if (!(await checkForUpdate()).available) return;
    } catch (error) {
      return log.warn('update check failed', { error });
    }
    try {
      await pauseQueue?.();
      await installUpdate?.();
      restart?.();
    } catch (error) {
      log.warn('automatic update failed', { error });
      // Another install that runs needs the queue to stay paused.
      if (!(error instanceof UpdateError && error.code === 'in_progress')) resumeQueue?.();
    }
  }

  return {
    every: EVERY_MS,
    run: async () => {
      // A paused queue stays as it is: the restart after an update starts the queue.
      if (!db.data.settings.autoUpdate || db.data.queuePaused) return;
      // A resume of the worker runs this job again at once, so a failed install must not repeat in a loop.
      if (Date.now() - lastTry < EVERY_MS) return;
      lastTry = Date.now();
      // Not awaited: the pause waits for the jobs that run, and this job is one of them.
      void update();
    },
  };
}

import { db } from '../core/db.ts';
import { subtitlesSearchJob } from './subtitles-search.ts';
import type { EnqueueInput, Handler, Job } from '../types.ts';

const RETRY_EVERY_MS = 6 * 60 * 60_000;

// A download that lacks a language is searched again until it has it.
export function subtitlesRetryHandler({ enqueue }: { enqueue: (input: EnqueueInput) => Job }): Handler {
  return {
    concurrency: 1,
    every: RETRY_EVERY_MS,
    run: async () => {
      for (const file of Object.values(db.data.files)) {
        if (file.subtitlesPending && !file.missing && db.data.titles[file.titleKey]) enqueue(subtitlesSearchJob(file.id));
      }
    },
  };
}

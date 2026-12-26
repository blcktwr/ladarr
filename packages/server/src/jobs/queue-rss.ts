import type { Finder, Handler } from '../types.ts';

// The sync runs each minute. Each indexer has its own interval.
const RSS_EVERY_MS = 60_000;

export function queueRssHandler(finder: Finder): Handler {
  return {
    concurrency: 1,
    every: RSS_EVERY_MS,
    run: (_job, { signal }) => finder.rss(signal),
  };
}

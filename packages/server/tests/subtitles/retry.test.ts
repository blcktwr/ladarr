import { beforeEach, describe, expect, it } from 'vitest';
import { open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { subtitlesRetryHandler } from '../../src/jobs/subtitles-retry.ts';
import type { Db, IndexDeps, MediaFile } from '../../src/types.ts';
import { movie } from '../helpers/test-fixtures.ts';

let db: Db;
beforeEach(async () => {
  db = await open('unused.json');
});

const file = (id: string, extra: Partial<MediaFile> = {}): MediaFile => ({ id, titleKey: 'movie:2', path: `${id}.mkv`, sizeBytes: 1, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, ...extra });

async function retry() {
  await subtitlesRetryHandler({ enqueue }).run(structuredClone(enqueue({ type: 'subtitles.retry' })), { signal: new AbortController().signal });
  return Object.values(db.data.jobs).filter((job) => job.type === 'subtitles.search');
}

describe('the retry job', () => {
  it('runs every 6 hours', () => {
    expect(subtitlesRetryHandler({ enqueue }).every).toBe(6 * 60 * 60_000);
  });

  it('adds a search, without priority, for each pending file that is on the disk and has a title', async () => {
    db.data.titles['movie:2'] = movie();
    db.data.files = {
      one: file('one', { subtitlesPending: true }),
      two: file('two', { subtitlesPending: true }),
      done: file('done', { subtitles: [] }),
      old: file('old'),
      gone: file('gone', { subtitlesPending: true, missing: true }),
      orphan: file('orphan', { titleKey: 'movie:9', subtitlesPending: true }),
    };
    const jobs = await retry();
    expect(jobs.map((job) => job.dedupeKey).sort()).toEqual(['subtitles:one', 'subtitles:two']);
    expect(jobs.map((job) => job.payload)).toContainEqual({ fileId: 'one' });
    expect(jobs.every((job) => job.priority === null)).toBe(true);
    // A search that waits is not added again.
    expect(await retry()).toHaveLength(2);
  });
});

describe('the job types', () => {
  it('has the search job and the retry job', () => {
    const handlers = jobHandlers({ events: createEvents(), enqueue, finder: {}, queue: {}, clients: {} } as unknown as IndexDeps);
    expect(Object.keys(handlers)).toEqual(expect.arrayContaining(['subtitles.search', 'subtitles.retry']));
  });
});

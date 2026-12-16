import { afterEach, describe, expect, it } from 'vitest';
import { queueSweepHandler } from '../../src/jobs/queue-sweep.ts';
import { reconcile, pendingFile } from '../../src/library/imports/reconcile.ts';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { importEpisode, importMovie } from '../helpers/test-deleted.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';

let pipe: Awaited<ReturnType<typeof startPipeline>> | undefined;
afterEach(async () => {
  await pipe?.stop();
  pipe = undefined;
});

// The target of an episode that has a library file is asked for again. The jobs of the queue wait, so the sweep is the only work.
async function requested() {
  pipe = await startPipeline();
  const { entry, file, title } = await importEpisode(pipe);
  pipe.db.data.queuePaused = true;
  expect(pipe.queue.request(entry, 'tracker deleted')).toBe(true);
  expect(stageOf(entry)).toBe('queued');
  return { entry, file, title };
}

const sweep = () => queueSweepHandler(pipe!.finder, pipe!.queue).run({} as never, { signal: new AbortController().signal });

describe('the sweep and a target that replaces its file', () => {
  it('closes a queued episode target that has a valid library file, when it has no replaceDestination', async () => {
    const { entry, file } = await requested();
    expect(pendingFile(entry)).toBe(file);

    await sweep();
    expect(stageOf(entry)).toBe('available');
  });

  it('does not close a queued episode target that has replaceDestination', async () => {
    const { entry, file } = await requested();
    entry.replaceDestination = true;
    expect(pendingFile(entry)).toBeUndefined();

    await sweep();
    expect(stageOf(entry)).toBe('queued');
    expect(entry.replaceDestination).toBe(true);
    expect(pipe!.db.data.files[file.id]).toBe(file);
    expect(entry.attempts.at(-1)).toMatchObject({ reason: 'tracker deleted', outcome: 'running' });
  });

  it('does not close it when a scan of the title reconciles the queue', async () => {
    const { entry, title } = await requested();
    entry.replaceDestination = true;

    await reconcile(pipe!.queue, title.key);
    expect(stageOf(entry)).toBe('queued');
  });

  it('does not close it in a sweep when the state of the target is waiting or searching', async () => {
    const { entry } = await requested();
    entry.replaceDestination = true;
    pipe!.queue.enter(entry, 'searching', 'search started');
    expect(pendingFile(entry)).toBeUndefined();

    await sweep();
    expect(stageOf(entry)).toBe('searching');
  });

  it('does not close a movie target that has a library file', async () => {
    pipe = await startPipeline();
    const { entry } = await importMovie(pipe);
    pipe.db.data.queuePaused = true;
    expect(pipe.queue.request(entry, 'tracker deleted')).toBe(true);
    expect(pendingFile(entry)).toBeUndefined();

    await sweep();
    expect(stageOf(entry)).toBe('queued');
  });
});

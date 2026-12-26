import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { open } from '../../src/core/db.ts';
import { createWorker } from '../../src/core/worker.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { updateAutoHandler } from '../../src/jobs/update-auto.ts';
import { UpdateError } from '../../src/system/update.ts';
import { APP_VERSION } from '../../src/system/version.ts';
import type { Db, Handler, Job } from '../../src/types.ts';

// A rejection that nothing handles makes vitest fail the run, so the failure cases need no extra check for it.

const DAY = 24 * 60 * 60_000;
const RELEASE_URL = 'https://api.github.com/repos/blcktwr/ladarr/releases/latest';
const NEWER = 'v999.0.0';
const START = Date.UTC(2026, 0, 1);
const VERSION = { version: '999.0.0' };

const release = (tag: string) => new Response(JSON.stringify({ tag_name: tag, html_url: `https://github.com/blcktwr/ladarr/releases/tag/${tag}` }));
const sleep = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (handler: Handler) => handler.run({} as Job, { signal: new AbortController().signal });

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const fakeDeps = () => ({
  pauseQueue: vi.fn(async () => {}),
  installUpdate: vi.fn(async () => VERSION),
  resumeQueue: vi.fn(() => {}),
  restart: vi.fn(() => {}),
});

function expectNothingCalled(deps: ReturnType<typeof fakeDeps>) {
  for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled();
}

let db: Db;
let github: Mock<(input: unknown) => Promise<Response>>;

beforeEach(async () => {
  db = await open('unused.json');
  db.data.settings.autoUpdate = true;
  github = vi.fn(async (_input: unknown) => release(NEWER));
  vi.stubGlobal('fetch', github);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('automatic update job', () => {
  it('runs every 24 hours', () => {
    expect(updateAutoHandler(fakeDeps()).every).toBe(DAY);
  });

  it('does not ask GitHub while the setting is off', async () => {
    db.data.settings.autoUpdate = false;
    const deps = fakeDeps();

    await run(updateAutoHandler(deps));
    await sleep();

    expect(github).not.toHaveBeenCalled();
    expectNothingCalled(deps);
  });

  it('does not ask GitHub while the queue is paused', async () => {
    db.data.queuePaused = true;
    const deps = fakeDeps();

    await run(updateAutoHandler(deps));
    await sleep();

    expect(github).not.toHaveBeenCalled();
    expectNothingCalled(deps);
  });

  it('ends without a wait for the install, then pauses the queue, installs, and restarts in this order', async () => {
    const deps = fakeDeps();
    const paused = held<void>();
    const installed = held<typeof VERSION>();
    deps.pauseQueue.mockReturnValue(paused.promise);
    deps.installUpdate.mockReturnValue(installed.promise);

    // The pause is not over, and the run must end.
    await run(updateAutoHandler(deps));

    await vi.waitFor(() => expect(deps.pauseQueue).toHaveBeenCalledTimes(1));
    expect(String(github.mock.calls[0]![0])).toBe(RELEASE_URL);
    await sleep();
    expect(deps.installUpdate).not.toHaveBeenCalled();

    paused.resolve();
    await vi.waitFor(() => expect(deps.installUpdate).toHaveBeenCalledTimes(1));
    await sleep();
    expect(deps.restart).not.toHaveBeenCalled();

    installed.resolve(VERSION);
    await vi.waitFor(() => expect(deps.restart).toHaveBeenCalledTimes(1));
    expect(deps.resumeQueue).not.toHaveBeenCalled();
  });

  it.each([`v${APP_VERSION}`, 'v0.0.1'])('does nothing when the latest release is %s', async (tag) => {
    github.mockImplementation(async () => release(tag));
    const deps = fakeDeps();

    await run(updateAutoHandler(deps));
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
    await sleep();

    expectNothingCalled(deps);
  });

  it.each([
    ['the request fails', async () => Promise.reject(new Error('offline'))],
    ['GitHub answers with an error', async () => new Response('bad gateway', { status: 502 })],
  ])('does nothing and does not fail when %s', async (_name, respond) => {
    github.mockImplementation(respond);
    const deps = fakeDeps();

    await expect(run(updateAutoHandler(deps))).resolves.toBeUndefined();
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
    await sleep();

    expectNothingCalled(deps);
  });

  it('resumes the queue and does not install or restart when the queue does not pause', async () => {
    const deps = fakeDeps();
    deps.pauseQueue.mockRejectedValue(new UpdateError('busy', 'The queue is still busy.'));

    await run(updateAutoHandler(deps));

    await vi.waitFor(() => expect(deps.resumeQueue).toHaveBeenCalledTimes(1));
    await sleep();
    expect(deps.installUpdate).not.toHaveBeenCalled();
    expect(deps.restart).not.toHaveBeenCalled();
  });

  it.each([new Error('disk full'), new UpdateError('checksum_mismatch')])('resumes the queue and does not restart when the install fails with $message', async (error) => {
    const deps = fakeDeps();
    deps.installUpdate.mockRejectedValue(error);

    await run(updateAutoHandler(deps));

    await vi.waitFor(() => expect(deps.resumeQueue).toHaveBeenCalledTimes(1));
    await sleep();
    expect(deps.restart).not.toHaveBeenCalled();
  });

  // The other install needs the queue to stay paused.
  it('does not resume the queue when another install runs', async () => {
    const deps = fakeDeps();
    deps.installUpdate.mockRejectedValue(new UpdateError('in_progress'));

    await run(updateAutoHandler(deps));

    await vi.waitFor(() => expect(deps.installUpdate).toHaveBeenCalledTimes(1));
    await sleep();
    expect(deps.resumeQueue).not.toHaveBeenCalled();
    expect(deps.restart).not.toHaveBeenCalled();
  });

  // Only Date is fake, so the timers of the test and of the promises still run.
  it.each([
    ['finds a newer release', async () => release(NEWER)],
    ['finds no newer release', async () => release('v0.0.1')],
    ['cannot check', async () => Promise.reject(new Error('offline'))],
  ])('makes no request for 24 hours after a try that %s, then tries again', async (_name, respond) => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    github.mockImplementation(respond);
    const handler = updateAutoHandler(fakeDeps());

    await run(handler);
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
    await sleep();

    vi.setSystemTime(START + DAY - 1);
    await run(handler);
    await sleep();
    expect(github).toHaveBeenCalledTimes(1);

    // The run above made no request, so it does not move the next try.
    vi.setSystemTime(START + DAY);
    await run(handler);
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['the setting is off', (skip: boolean) => void (db.data.settings.autoUpdate = !skip)],
    ['the queue is paused', (skip: boolean) => void (db.data.queuePaused = skip)],
  ])('does not count a run as a try while %s', async (_name, setSkip) => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    const handler = updateAutoHandler(fakeDeps());

    setSkip(true);
    await run(handler);
    setSkip(false);
    await run(handler);
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
    await sleep();

    // A skipped run after a try does not move the next try.
    vi.setSystemTime(START + DAY / 2);
    setSkip(true);
    await run(handler);
    setSkip(false);
    vi.setSystemTime(START + DAY);
    await run(handler);
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(2));
  });

  it('does not try again when the resume after a failed install runs the job at once', async () => {
    const deps = fakeDeps();
    deps.pauseQueue.mockImplementation(async () => {
      if (!(await worker.pause())) throw new UpdateError('busy', 'The queue is still busy.');
    });
    deps.installUpdate.mockRejectedValue(new Error('disk full'));
    deps.resumeQueue.mockImplementation(() => worker.resume());
    const worker = createWorker(async () => {}, { 'update.auto': updateAutoHandler(deps) }, { tickMs: 10, graceMs: 500 });
    worker.start();

    try {
      await vi.waitFor(() => expect(deps.resumeQueue).toHaveBeenCalled(), { timeout: 3_000 });
      // The resume moves the next run of the job to now. That run, and any that follows it, has time to happen.
      await sleep(200);
      expect(github).toHaveBeenCalledTimes(1);
      expect(deps.installUpdate).toHaveBeenCalledTimes(1);
      expect(deps.resumeQueue).toHaveBeenCalledTimes(1);
    } finally {
      await worker.stop();
    }
  });

  it('does not block the pause of the worker that runs it', async () => {
    const deps = fakeDeps();
    deps.pauseQueue.mockImplementation(async () => {
      if (!(await worker.pause())) throw new UpdateError('busy', 'The queue is still busy.');
    });
    const worker = createWorker(async () => {}, { 'update.auto': updateAutoHandler(deps) }, { tickMs: 10, graceMs: 500 });
    worker.start();

    try {
      await vi.waitFor(() => expect(deps.restart).toHaveBeenCalledTimes(1), { timeout: 3_000 });
      expect(deps.installUpdate).toHaveBeenCalledTimes(1);
      expect(deps.resumeQueue).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
  });
});

describe('automatic update job in the job list', () => {
  it('is not there without the updater', () => {
    expect(Object.keys(jobHandlers({ finder: {} } as never))).not.toContain('update.auto');
  });

  it('is there with the updater, and uses it', async () => {
    const deps = fakeDeps();
    const handler = jobHandlers({ finder: {}, updates: deps } as never)['update.auto']!;
    expect(handler).toMatchObject({ every: DAY });

    await run(handler);
    await vi.waitFor(() => expect(deps.restart).toHaveBeenCalledTimes(1));
  });
});

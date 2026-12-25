import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeLog } from '../../src/core/log.ts';
import { reset } from '../../src/system/reset.ts';
import { movie } from '../helpers/test-fixtures.ts';
import { noLink, sleep, startImportTest } from '../helpers/test-import.ts';
import { until } from '../helpers/test-pipeline.ts';
import { tree } from '../helpers/test-subtitles.ts';

const SEASON = 'Show Name (2020)/Season 01';
const ONE = `${SEASON}/Show Name - S01E01 - Episode 1`;
const TWO = `${SEASON}/Show Name - S01E02 - Episode 2`;
const PILOT = `${SEASON}/Show Name - S01E01 - Pilot`;

let t: Awaited<ReturnType<typeof startImportTest>> | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const start = async (options: Parameters<typeof startImportTest>[0] = {}) => (t = await startImportTest(options));
const onDisk = () => tree(t!.pipe.folders.tv);
const read = (path: string) => readFileSync(join(t!.pipe.folders.tv, path), 'utf8');
const entries = () => Object.values(t!.pipe.db.data.files).flatMap((file) => file.subtitles ?? []);
// The files that the user made next to a video. ladarr never touches them.
const users = (base: string) => [`${base}.en.srt`, `${base}.fr.srt`];

// A library video with three subtitle files: "es" is from ladarr, "en" is a file that the search saw, and "fr" is new.
function seed(base = ONE, number = 1) {
  const id = t!.addFile(`${base}.mkv`, 'old video', [{ season: 1, number }]);
  t!.write(t!.pipe.folders.tv, { [`${base}.es.srt`]: 'from ladarr', [`${base}.en.srt`]: 'from the user', [`${base}.fr.srt`]: 'also from the user' });
  t!.pipe.db.data.files[id]!.subtitles = [
    { language: 'es', source: 'subdl', path: `${base}.es.srt`, sync: 'synced' },
    { language: 'en', source: 'file', path: `${base}.en.srt` },
  ];
  return id;
}

async function replace() {
  t!.write(t!.inbox, { 'Show.Name.S01E01.mkv': 'new video' });
  return t!.api.post('/import/folder', { titleKey: 'tv:1', path: t!.inbox, replace: true });
}

async function plan(body: Record<string, unknown>) {
  const preview = await t!.api.post('/library/plans', body);
  return (await t!.api.post(`/library/plans/${preview.body.planId}/apply`)).body;
}

// Stops the work one time after a step.
function stopAfter(step: string) {
  const stop = { armed: true, hook: (state: string) => {
    if (stop.armed && state === step) {
      stop.armed = false;
      throw new Error('stop');
    }
  } };
  return stop;
}

async function resume(id: string, stop: { armed: boolean }) {
  await until(() => !stop.armed);
  await sleep(50);
  const { hash } = t!.pipe.db.data.imports[id]!;
  t!.pipe.worker.enqueue({ type: 'import.run', payload: { hash }, dedupeKey: `import:${hash}` });
  await t!.finished(id);
}

describe('an upgrade', () => {
  const expectUpgraded = (base: string) => {
    expect(onDisk()).toEqual([...users(base), `${ONE}.mkv`].sort());
    expect(read(`${ONE}.mkv`)).toBe('new video');
    expect(read(`${base}.en.srt`)).toBe('from the user');
    expect(read(`${base}.fr.srt`)).toBe('also from the user');
    expect(entries()).not.toContainEqual(expect.objectContaining({ source: 'subdl' }));
  };

  it.each([
    ['the same name', ONE],
    ['another name', `${SEASON}/old name`],
  ])('deletes only the subtitle of ladarr when the new video has %s', async (_name, base) => {
    await start();
    seed(base);
    const started = await replace();
    await t!.finished(started.body.id);
    expectUpgraded(base);
  });

  it.each([
    ['published', ONE],
    ['published', `${SEASON}/old name`],
    ['committed', ONE],
    ['committed', `${SEASON}/old name`],
  ])('also does it when the import stops after "%s", for %s', async (step, base) => {
    const stop = stopAfter(step);
    await start({ afterStep: stop.hook });
    seed(base);
    const started = await replace();
    await resume(started.body.id, stop);
    expectUpgraded(base);
  }, 20_000);
});

describe('a rename', () => {
  const after = [`${PILOT}.es.srt`, `${PILOT}.mkv`, ...users(ONE)].sort();
  const apply = () => t!.api.post('/rename/apply', { titleKey: 'tv:1' });

  async function renamed(options: Parameters<typeof startImportTest>[0] = {}) {
    await start(options);
    const id = seed();
    t!.show.episodes[0]!.name = 'Pilot';
    return id;
  }

  const expectRenamed = (id: string) => {
    expect(onDisk()).toEqual(after);
    expect(read(`${PILOT}.es.srt`)).toBe('from ladarr');
    expect(t!.pipe.db.data.files[id]!.subtitles).toContainEqual({ language: 'es', source: 'subdl', path: `${PILOT}.es.srt`, sync: 'synced' });
  };

  it('moves the subtitle of ladarr with the video, and leaves the files of the user', async () => {
    const id = await renamed();
    const started = await apply();
    await t!.finished(started.body.id);
    expectRenamed(id);
  });

  it.each(['staged', 'published', 'committed', 'retired'])('also does it when the rename stops after "%s"', async (step) => {
    const stop = stopAfter(step);
    const id = await renamed({ afterStep: stop.hook });
    const started = await apply();
    await resume(started.body.id, stop);
    expectRenamed(id);
  }, 20_000);

  it('does not replace a file of the user that has the new name', async () => {
    await renamed();
    t!.write(t!.pipe.folders.tv, { [`${PILOT}.es.srt`]: 'of the user' });
    const started = await apply();
    await t!.finished(started.body.id);
    expect(read(`${PILOT}.es.srt`)).toBe('of the user');
    expect(read(`${PILOT}.mkv`)).toBe('old video');
  });

  it('leaves the subtitle where it is when the video keeps its name', async () => {
    const id = await renamed({ fs: { link: noLink('EXDEV') } });
    const started = await apply();
    await t!.finished(started.body.id);
    expect(onDisk()).toEqual([`${ONE}.es.srt`, `${ONE}.mkv`, ...users(ONE)].sort());
    expect(t!.pipe.db.data.files[id]!.subtitles).toContainEqual(expect.objectContaining({ path: `${ONE}.es.srt` }));
  });

  it('lets a later removal delete the moved subtitle', async () => {
    await renamed();
    const started = await apply();
    await t!.finished(started.body.id);
    expect((await plan({ action: 'delete_files', keys: ['tv:1'] })).failed).toEqual([]);
    expect(onDisk()).toEqual(users(ONE).sort());
  });
});

describe('a removal of files', () => {
  it('deletes the subtitle of ladarr with its video, and leaves the files of the user', async () => {
    await start();
    seed();
    expect((await plan({ action: 'delete_files', keys: ['tv:1'] })).failed).toEqual([]);
    expect(onDisk()).toEqual(users(ONE).sort());
  });

  it('touches the subtitle of the selected files only', async () => {
    await start();
    const id = seed();
    seed(TWO, 2);
    expect((await plan({ action: 'delete_files', keys: ['tv:1'], fileIds: [id] })).failed).toEqual([]);
    expect(onDisk()).toEqual([...users(ONE), `${TWO}.es.srt`, `${TWO}.mkv`, ...users(TWO)].sort());
  });

  it('does not fail when the subtitle of ladarr is gone already', async () => {
    await start();
    seed();
    rmSync(join(t!.pipe.folders.tv, `${ONE}.es.srt`));
    expect((await plan({ action: 'delete_files', keys: ['tv:1'] })).failed).toEqual([]);
    expect(onDisk()).toEqual(users(ONE).sort());
  });

  async function addMovie() {
    await start();
    const { db, folders } = t!.pipe;
    const base = 'Movie Name (2019)/Movie Name (2019)';
    db.data.titles['movie:2'] = movie({ rootId: 'movie', folder: 'Movie Name (2019)', fileId: 'film' });
    t!.write(folders.movies, { [`${base}.mkv`]: 'film', [`${base}.es.srt`]: 'from ladarr' });
    db.data.files.film = { id: 'film', titleKey: 'movie:2', path: `${base}.mkv`, sizeBytes: 4, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, subtitles: [{ language: 'es', source: 'subdl', path: `${base}.es.srt`, sync: 'match' }] };
  }

  it('removes the folder of a removed movie, because the subtitle goes too', async () => {
    await addMovie();
    expect((await plan({ action: 'remove', keys: ['movie:2'], deleteFiles: true })).failed).toEqual([]);
    expect(existsSync(join(t!.pipe.folders.movies, 'Movie Name (2019)'))).toBe(false);
  });

  it('keeps the subtitle when the files stay', async () => {
    await addMovie();
    await plan({ action: 'remove', keys: ['movie:2'] });
    expect(tree(t!.pipe.folders.movies)).toEqual(['Movie Name (2019)/Movie Name (2019).es.srt', 'Movie Name (2019)/Movie Name (2019).mkv']);
  });
});

describe('a reset', () => {
  async function run() {
    const { dir } = t!.pipe;
    const configDir = join(dir, 'config');
    mkdirSync(configDir, { recursive: true });
    await reset({ configDir, backupDir: join(dir, 'backups'), cacheDir: join(dir, 'cache'), logFile: join(dir, 'logs', 'ladarr.log') }, async () => {});
    // A reset opens a new log file.
    await closeLog();
  }

  it('deletes the subtitle of ladarr with the library, and leaves the files of the user', async () => {
    await start();
    seed();
    await run();
    expect(onDisk()).toEqual(users(ONE).sort());
  });

  it('does not fail when the subtitle of ladarr is gone already', async () => {
    await start();
    seed();
    rmSync(join(t!.pipe.folders.tv, `${ONE}.es.srt`));
    await run();
    expect(onDisk()).toEqual(users(ONE).sort());
  });
});

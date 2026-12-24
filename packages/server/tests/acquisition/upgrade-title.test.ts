import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { librarySearchHandler } from '../../src/jobs/library-search.ts';
import { BULK_SEARCH_JOB } from '../../src/library/calendar/calendar-search.ts';
import { until } from '../helpers/test-pipeline.ts';
import { addMovie, addSeries, fetched, jobsIdle, offer, startLibrary, type AutoUpgrade, type Library } from '../helpers/test-upgrade.ts';

let library: Library | undefined;
let api: Awaited<ReturnType<Library['pipe']['api']>> | undefined;
afterEach(async () => {
  api?.close();
  await library?.pipe.stop();
  api = library = undefined;
});

async function start(settings: Partial<AutoUpgrade> = {}) {
  library = await startLibrary(settings, { handlers: ({ finder, enqueue }) => ({ [BULK_SEARCH_JOB]: librarySearchHandler({ finder, enqueue }) }) });
  api = await library.pipe.api();
  return library;
}

const preview = (keys?: string[]) => api!.post('/library/search/preview', { kind: 'upgrades', keys });
const signal = () => AbortSignal.timeout(5_000);

// The "Upgrade" item of a title page: a plan of the title, and then its job.
async function upgrade(lib: Library, key: string) {
  const plan = (await preview([key])).body;
  expect(plan).toMatchObject({ planId: expect.any(String) });
  expect((await api!.post('/library/search', { planId: plan.planId })).status).toBe(202);
  await until(() => !Object.values(lib.pipe.db.data.jobs).some((job) => job.type === BULK_SEARCH_JOB && (job.state === 'waiting' || job.state === 'running')));
  await jobsIdle(lib);
}

const WEB = 'Movie.Name.2019.1080p.WEB-DL.x264-NEW';
const OTHER = 'Movie.Name.2019.1080p.WEB-DL.x264-TWO';
const BLURAY = 'Movie.Name.2019.1080p.BluRay.x264-NEW';
const DUB = { audio: ['en', 'ja'] as ('en' | 'ja')[] };
const episodeName = (number: number) => `Show.Name.S01E0${number}.1080p.WEB-DL-NEW`;
const PACK = 'Show.Name.S01.1080p.WEB-DL-NEW';

describe('the plan of an upgrade of one title', () => {
  it('answers 409 while every upgrade setting is off', async () => {
    const lib = await start();
    const { title } = addMovie(lib);

    expect(await preview([title.key])).toMatchObject({ status: 409, body: { error: 'upgrades_not_set_up' } });

    lib.autoUpgrade.audio = true;
    expect((await preview([title.key])).body).toMatchObject({ planId: expect.any(String), titles: 1, targets: 1 });
  });

  it('needs the keys of the titles', async () => {
    const lib = await start({ audio: true });
    addMovie(lib);

    expect(await preview()).toMatchObject({ status: 400, body: { error: 'invalid_selection' } });
  });

  it('counts the files of the title, and has no plan with no usable indexer', async () => {
    const lib = await start({ audio: true });
    const movie = addMovie(lib).title;
    const series = addSeries(lib, [{}, {}, {}]).title;
    series.episodes[2]!.override = 'unmonitored';

    expect((await preview([movie.key, series.key])).body).toMatchObject({ planId: expect.any(String), titles: 2, targets: 3 });

    lib.pipe.db.data.indexers = {};
    expect((await preview([movie.key, series.key])).body).toEqual({ planId: null, titles: 0, targets: 0, sample: [] });
    expect(lib.pipe.finder.upgradeCount(movie)).toBe(0);
  });

  type Blocker = [string, (lib: Library) => void];
  it.each([
    ['the title is paused', (lib) => void (lib.pipe.db.data.titles['movie:2']!.paused = true)],
    ['the original language is banned', (lib) => void (lib.pipe.db.data.settings.bannedLanguages = ['en'])],
    ['the title has no file', (lib) => void (lib.pipe.db.data.titles['movie:2']!.fileId = null)],
    ['the file is missing', (lib) => void (lib.pipe.db.data.files['f-movie']!.missing = true)],
    ['the source of the file is unknown', (lib) => void (lib.pipe.db.data.files['f-movie']!.source = 'unknown')],
    ['the resolution of the file is unknown', (lib) => void delete lib.pipe.db.data.files['f-movie']!.resolution],
    ['the movie is in the journey', (lib) => void lib.pipe.queue.request(lib.pipe.queue.ensure('movie:2', null, null), 'test')],
  ] as Blocker[])('has no target while %s', async (_name, block) => {
    const lib = await start({ audio: true });
    const { title } = addMovie(lib);
    expect(lib.pipe.finder.upgradeCount(title)).toBe(1);

    block(lib);
    expect(lib.pipe.finder.upgradeCount(title)).toBe(0);
  });

  it('reads the quality from the file name when the file has no source', async () => {
    const lib = await start({ audio: true });
    const { title, file } = addMovie(lib, { path: 'Movie Name (2019)/Movie Name (2019) 720p BluRay.mkv' });
    delete file.source;
    delete file.resolution;

    expect(lib.pipe.finder.upgradeCount(title)).toBe(1);
  });

  it('does not count a file that holds two episodes', async () => {
    const lib = await start({ audio: true });
    const { title, files } = addSeries(lib, [{}, {}]);
    files[0]!.file.episodes = [{ season: 1, number: 1 }, { season: 1, number: 2 }];
    title.episodes[1]!.fileId = files[0]!.file.id;

    expect(lib.pipe.finder.upgradeCount(title)).toBe(0);
  });
});

describe('the job of an upgrade of one title', () => {
  it('takes the release of the movie that the automatic upgrade takes', async () => {
    const lib = await start({ audio: true });
    const { title } = addMovie(lib);
    // HDR is a gain whose setting is off, and the BluRay is another source while `quality` is off.
    lib.pipe.tracker.state.items = [offer(OTHER, { hdr: true }, { seeders: 100 }), offer(BLURAY, DUB, { seeders: 100 }), offer(WEB, DUB)];

    await upgrade(lib, title.key);

    expect(fetched(lib)).toEqual([WEB]);
    expect(lib.pipe.qbit.torrents.size).toBe(1);
    // The import of this download replaces the file of the library.
    expect(lib.pipe.queue.get(title.key)!.replaceDestination).toBe(true);
  });

  it('takes the release of the episode that gains something, and gives the number of the targets', async () => {
    const lib = await start({ audio: true });
    const { title } = addSeries(lib, [{}, {}, {}]);
    const both = 'Show.Name.S01E01E02.1080p.WEB-DL-NEW';
    lib.pipe.tracker.state.items = [offer(episodeName(1)), offer(both, DUB, { size: 2 * 60 * 45 * 1024 * 1024 }), offer(episodeName(2), DUB)];

    expect(await lib.pipe.finder.upgradeTitle(title.key, signal())).toBe(3);
    await jobsIdle(lib);

    expect(fetched(lib)).toEqual([episodeName(2)]);
  });

  it('searches for a season pack with pack on', async () => {
    const lib = await start({ pack: true });
    const { title } = addSeries(lib, [{}, {}, {}]);
    // Only the search of a season gives the pack.
    lib.pipe.tracker.state.answer = (url) => (url.searchParams.has('season') && !url.searchParams.has('ep') ? [offer(PACK)] : []);

    await upgrade(lib, title.key);

    expect(fetched(lib)).toEqual([PACK]);
  });

  it('leaves the file, and takes no other release, when the release cannot be downloaded', async () => {
    let now = Date.now();
    using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lib = await start({ audio: true });
    const { title, file, absolute } = addMovie(lib);
    lib.pipe.tracker.state.items = [offer(WEB, DUB, { bad: true, seeders: 100 }), offer(OTHER, DUB)];

    await upgrade(lib, title.key);
    expect(fetched(lib)).toEqual([WEB]);

    now += 24 * 60 * 60_000;
    lib.pipe.finder.sweep();
    await jobsIdle(lib);

    expect(fetched(lib)).toEqual([WEB]);
    expect(lib.pipe.qbit.torrents.size).toBe(0);
    expect(lib.pipe.db.data.files[file.id]).toBe(file);
    expect(readFileSync(absolute, 'utf8')).toBe(`old-${file.id}`);
  });
});

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { movie } from '../helpers/test-fixtures.ts';
import { importEpisode, importMovie } from '../helpers/test-deleted.ts';
import {
  addMovie, addSeries, ALL_OFF, ALL_ON, fetched, jobsIdle, offer, PACK_NAME, probeData, refuses, startLibrary, sync, takes,
  type AutoUpgrade, type FileSpec, type Info, type Library,
} from '../helpers/test-upgrade.ts';

let library: Library | undefined;
afterEach(async () => {
  await library?.pipe.stop();
  library = undefined;
});

const start = async (...args: Parameters<typeof startLibrary>) => (library = await startLibrary(...args));

// Releases of the movie. The group makes each name different from the release of the library file.
const WEB = 'Movie.Name.2019.1080p.WEB-DL.x264-NEW';
const OTHER = 'Movie.Name.2019.1080p.WEB-DL.x264-TWO';
const UHD = 'Movie.Name.2019.2160p.WEB-DL.x265-NEW';
const BLURAY = 'Movie.Name.2019.1080p.BluRay.x264-NEW';
const UHD_BLURAY = 'Movie.Name.2019.2160p.BluRay.x265-NEW';
const REPACK = 'Movie.Name.2019.1080p.REPACK.WEB-DL.x264-NEW';
const PROPER = 'Movie.Name.2019.1080p.PROPER.WEB-DL.x264-NEW';
const EPISODE = 'Show.Name.S01E01.1080p.WEB-DL-NEW';
const PACK = 'Show.Name.S01.1080p.WEB-DL-NEW';

const DUB: Info = { audio: ['en', 'ja'] };

describe('the RSS sync with every upgrade setting off', () => {
  it('downloads nothing for a file that the library has, and reads no file', async () => {
    const lib = await start();
    addMovie(lib);
    const better = offer(UHD, { audio: ['en', 'ja'], channels: 8, hdr: true });

    await sync(lib, better, offer(REPACK, DUB));
    expect(fetched(lib)).toEqual([]);
    expect(lib.probed).toEqual([]);

    lib.autoUpgrade.quality = true;
    await takes(lib, better);
  });

  it('downloads no season pack for single episodes', async () => {
    const lib = await start();
    addSeries(lib, [{}, {}, {}]);
    const pack = offer(PACK, DUB);

    await sync(lib, pack);
    expect(fetched(lib)).toEqual([]);

    lib.autoUpgrade.pack = true;
    await takes(lib, pack);
  });
});

describe('each upgrade setting', () => {
  it.each([
    ['quality', 'a higher resolution', {}, offer(UHD)],
    ['quality', 'a better source in the order of the profiles', { source: 'bluray' }, offer(WEB)],
    ['audio', 'a new audio language', {}, offer(WEB, DUB)],
    ['audio', 'a new region of Spanish', { media: { audio: ['en', 'es-419'] } }, offer(WEB, { audio: ['en', 'es-419', 'es-es'] })],
    ['repack', 'a REPACK', {}, offer(REPACK)],
    ['repack', 'a PROPER', {}, offer(PROPER)],
    ['hdr', 'HDR', {}, offer(WEB, { hdr: true })],
    ['channels', 'more audio channels', {}, offer(WEB, { channels: 8 })],
  ] as [keyof AutoUpgrade, string, FileSpec, ReturnType<typeof offer>][])('%s: takes a release that gains %s only when this setting is on', async (key, _gain, file, release) => {
    const lib = await start({ ...ALL_ON, [key]: false });
    addMovie(lib, file);

    await sync(lib, release);
    expect(fetched(lib)).toEqual([]);

    Object.assign(lib.autoUpgrade, ALL_OFF, { [key]: true });
    await takes(lib, release);
  });

  it.each([
    ['the file is the REPACK already', { release: 'Movie.Name.2019.1080p.REPACK.WEB-DL.x264-OLD' }],
    ['the file is the PROPER already', { release: 'Movie.Name.2019.1080p.PROPER.WEB-DL.x264-OLD' }],
    ['the path of a file with no download record says REPACK', { release: null, path: 'Movie Name (2019)/Movie Name (2019) REPACK 1080p WEB-DL.mkv' }],
  ] as [string, FileSpec][])('repack: takes no REPACK when %s', async (_name, file) => {
    const lib = await start(ALL_ON);
    addMovie(lib, file);

    await refuses(lib, offer(REPACK), offer(WEB, DUB));
  });

  it.each([
    ['es', 'es-419'],
    ['es-419', 'es'],
  ] as const)('audio: a file with %s audio has no new language in a release with %s audio', async (have, give) => {
    const lib = await start(ALL_ON);
    addMovie(lib, { media: { audio: ['en', have] } });

    await refuses(lib, offer(WEB, { audio: ['en', give] }), offer(OTHER, { audio: ['en', have, 'ja'] }));
  });
});

describe('a release that loses something', () => {
  it.each([
    ['resolution', { resolution: 2160 }, offer(WEB, DUB), offer(UHD, DUB)],
    ['source', {}, offer(BLURAY, DUB), offer(WEB, DUB)],
    ['an audio language', { media: { audio: ['en', 'fr'] } }, offer(WEB, DUB), offer(OTHER, { audio: ['en', 'fr', 'ja'] })],
    ['an audio language with a better resolution', { media: { audio: ['en', 'fr'] } }, offer(UHD, DUB), offer(OTHER, { audio: ['en', 'fr', 'ja'] })],
    ['a region of Spanish', { media: { audio: ['en', 'es-419'] } }, offer(WEB, { audio: ['en', 'es-es', 'ja'] }), offer(OTHER, { audio: ['en', 'es-419', 'ja'] })],
    ['HDR', { media: { hdr: true } }, offer(WEB, DUB), offer(OTHER, { ...DUB, hdr: true })],
    ['audio channels', { media: { channels: 8 } }, offer(WEB, DUB), offer(OTHER, { ...DUB, channels: 8 })],
  ] as [string, FileSpec, ReturnType<typeof offer>, ReturnType<typeof offer>][])('is not an upgrade: it loses %s', async (_loss, file, loser, control) => {
    const lib = await start(ALL_ON);
    addMovie(lib, file);

    await refuses(lib, loser, control);
  });

  it.each([
    ['resolution', {}, offer(UHD, DUB), offer(WEB, DUB)],
    ['source', { source: 'bluray' }, offer(WEB, DUB), offer(BLURAY, DUB)],
  ] as [string, FileSpec, ReturnType<typeof offer>, ReturnType<typeof offer>][])('with quality off, a release of another %s is not an upgrade', async (_name, file, loser, control) => {
    const lib = await start({ ...ALL_ON, quality: false });
    addMovie(lib, file);

    await refuses(lib, loser, control);
  });
});

describe('the rules of an upgrade of a movie or an episode', () => {
  it('reads the absolute path of the library file, and only for a title with a release in the feed', async () => {
    const lib = await start(ALL_ON);
    const first = addMovie(lib);
    addMovie(lib, {}, { key: 'movie:5', tmdbId: 5, fileId: 'f-other', meta: { ...movie().meta, tmdbId: 5, title: 'Other Film', originalTitle: 'Other Film', year: 2021 } });

    await takes(lib, offer(WEB, DUB), offer('Unknown.Film.2019.1080p.WEB-DL-GRP', DUB));

    expect([...new Set(lib.probed)]).toEqual([first.absolute]);
  });

  it('takes a release of the episode of the file, and leaves the other episodes', async () => {
    const lib = await start(ALL_ON);
    addSeries(lib, [{}, {}, {}]);

    await takes(lib, offer('Show.Name.S01E02.1080p.WEB-DL-NEW', DUB));
  });

  it('takes no release of another episode', async () => {
    const lib = await start(ALL_ON);
    addSeries(lib);

    await refuses(lib, offer('Show.Name.S01E02.1080p.WEB-DL-NEW', DUB), offer(EPISODE, DUB));
  });

  it('takes no season pack with pack off, also one with a gain', async () => {
    const lib = await start({ ...ALL_ON, pack: false });
    addSeries(lib);

    await refuses(lib, offer(PACK, DUB, { files: ['Show.Name.S01E01.mkv'], size: 60 * 45 * 1024 * 1024 }), offer(EPISODE, DUB));
  });

  it('takes no release that the quality profiles do not accept', async () => {
    const lib = await start(ALL_ON);
    addMovie(lib);
    delete lib.pipe.db.data.profiles.p2160;
    lib.pipe.db.data.profileOrder = ['p1080'];

    await refuses(lib, offer(UHD, DUB), offer(WEB, DUB));
  });

  it('takes no release that a rule of the indexer rejects', async () => {
    const lib = await start(ALL_ON, { indexer: { rejectZeroSeeders: true } });
    addMovie(lib);

    await refuses(lib, offer(WEB, DUB, { seeders: 0 }), offer(OTHER, DUB));
  });

  it('takes no release that the size limits reject', async () => {
    const lib = await start(ALL_ON);
    addMovie(lib);
    lib.pipe.db.data.qualitySizes.movie['webdl-1080'] = { min: null, preferred: null, max: 150 };

    await refuses(lib, offer(WEB, DUB, { size: 100 * 200 * 1024 * 1024 }), offer(OTHER, DUB));
  });

  type Blocker = [string, (lib: Library) => () => void];
  it.each([
    ['the title is paused', (lib) => {
      const item = lib.pipe.db.data.titles['tv:1']!;
      item.paused = true;
      return () => void (item.paused = false);
    }],
    ['the original language is banned', (lib) => {
      lib.pipe.db.data.settings.bannedLanguages = ['en'];
      return () => void (lib.pipe.db.data.settings.bannedLanguages = []);
    }],
    ['the episode is not monitored', (lib) => {
      const one = lib.pipe.db.data.titles['tv:1']!.episodes[0]!;
      one.override = 'unmonitored';
      return () => void (one.override = null);
    }],
    ['the file holds two episodes', (lib) => {
      const [one, two] = lib.pipe.db.data.titles['tv:1']!.episodes;
      const file = lib.pipe.db.data.files['f-e1']!;
      file.episodes = [{ season: 1, number: 1 }, { season: 1, number: 2 }];
      two!.fileId = file.id;
      return () => {
        file.episodes = [{ season: 1, number: 1 }];
        two!.fileId = 'f-e2';
      };
    }],
  ] as Blocker[])('takes nothing while %s', async (_name, block) => {
    const lib = await start({ ...ALL_ON, pack: false });
    addSeries(lib, [{}, {}]);
    const unblock = block(lib);

    await sync(lib, offer(EPISODE, DUB));
    expect(fetched(lib)).toEqual([]);

    unblock();
    await takes(lib, offer(EPISODE, DUB));
  });

  it.each([
    ['no description', undefined],
    ['the genres only', 'Action, Drama'],
    ['a description with no audio section', 'Action, Drama\nGeneral\nFormat : Matroska\n\nVideo\nFormat : AVC\n'],
  ])('takes no release with %s', async (_name, text) => {
    const lib = await start(ALL_ON);
    addMovie(lib);

    await refuses(lib, offer(REPACK, DUB, { description: text }), offer(WEB, DUB));
  });

  it.each(['unreadable', 'skipped'] as const)('takes nothing for a file when ffprobe answers %s', async (error) => {
    const lib = await start(ALL_ON);
    const { absolute } = addMovie(lib);
    lib.probes.set(absolute, error);

    await sync(lib, offer(WEB, DUB));
    expect(fetched(lib)).toEqual([]);

    lib.probes.set(absolute, probeData());
    await takes(lib, offer(WEB, DUB));
  });

  it('takes no release with the name of the release of the file', async () => {
    const lib = await start(ALL_ON);
    addMovie(lib, { release: WEB });

    await refuses(lib, offer(WEB, DUB), offer(OTHER, DUB));
  });

  it('takes no release that the queue entry of the movie tried before', async () => {
    const lib = await start({ audio: true });
    const { file, hash } = await importMovie(lib.pipe);
    // Only the attempts name the old release now.
    file.download!.name = 'Movie.Name.2019.1080p.BluRay.x264-RENAMED';
    lib.probes.set(`${lib.pipe.folders.movies}/${file.path}`, probeData());
    const before = fetched(lib).length;

    await sync(lib, offer('Movie.Name.2019.1080p.BluRay.x264-GRP', DUB));
    expect(fetched(lib).slice(before)).toEqual([]);

    await sync(lib, offer(BLURAY, DUB));
    expect(fetched(lib).slice(before)).toEqual([BLURAY]);
    expect(lib.pipe.qbit.torrents.has(hash)).toBe(true);
  });
});

describe('the order of the upgrades', () => {
  // The loser has more seeders, so the usual order takes it. It is first in the feed too.
  it.each([
    ['a higher resolution before new audio', {}, offer(UHD), offer(WEB, DUB, { seeders: 100 })],
    ['the resolution before the source', { source: 'bluray' }, offer(UHD_BLURAY), offer(WEB, {}, { seeders: 100 })],
    ['new audio before a REPACK', {}, offer(WEB, DUB), offer(REPACK, {}, { seeders: 100 })],
    ['a REPACK before HDR', {}, offer(REPACK), offer(WEB, { hdr: true }, { seeders: 100 })],
    ['HDR before more channels', {}, offer(WEB, { hdr: true }), offer(OTHER, { channels: 8 }, { seeders: 100 })],
    ['more channels before the usual order', {}, offer(WEB, { ...DUB, channels: 8 }), offer(OTHER, DUB, { seeders: 100 })],
    ['the usual order for equal gains', {}, offer(WEB, DUB, { seeders: 100 }), offer(OTHER, DUB, { seeders: 5 })],
  ] as [string, FileSpec, ReturnType<typeof offer>, ReturnType<typeof offer>][])('takes %s', async (_name, file, winner, loser) => {
    const lib = await start(ALL_ON);
    addMovie(lib, file);

    await takes(lib, winner, loser);
  });

  it('does not count a gain whose setting is off', async () => {
    const lib = await start({ audio: true, channels: true });
    addMovie(lib);

    // With HDR in the order, the second release would win.
    await takes(lib, offer(WEB, { ...DUB, channels: 8 }), offer(OTHER, { ...DUB, hdr: true }, { seeders: 100 }));
  });
});

describe('a release that the sync cannot download', () => {
  it.each(['movie', 'episode'] as const)('leaves the %s file, and takes no other release for the upgrade', async (kind) => {
    let now = Date.now();
    using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lib = await start(ALL_ON);
    const added = kind === 'movie' ? addMovie(lib) : addSeries(lib).files[0]!;
    const [best, next] = kind === 'movie' ? [WEB, OTHER] : [EPISODE, 'Show.Name.S01E01.1080p.WEB-DL-TWO'];

    await sync(lib, offer(best, DUB, { bad: true, seeders: 100 }), offer(next, DUB));
    expect(fetched(lib)).toEqual([best]);

    // The later searches of the queue take nothing else.
    now += 24 * 60 * 60_000;
    lib.pipe.finder.sweep();
    await jobsIdle(lib);
    expect(fetched(lib)).toEqual([best]);
    expect(lib.pipe.qbit.torrents.size).toBe(0);
    expect(lib.pipe.db.data.files[added.file.id]).toBe(added.file);
    expect(readFileSync(added.absolute, 'utf8')).toBe(`old-${added.file.id}`);
  });
});

describe('the season pack upgrade', () => {
  it('takes a pack of the same resolution and source that replaces single episodes, with no gain', async () => {
    const lib = await start({ pack: true });
    addSeries(lib, [{}, {}, {}]);

    await takes(lib, offer(PACK));
  });

  it('takes the pack when one episode is single', async () => {
    const lib = await start({ pack: true });
    addSeries(lib, [{}, { from: 'pack' }, { from: 'manual' }]);

    await takes(lib, offer(PACK));
  });

  it('takes no pack when no episode is single', async () => {
    const lib = await start({ pack: true });
    addSeries(lib, [{ from: 'pack' }, { from: 'pack' }, { from: 'manual' }]);

    await sync(lib, offer(PACK));
    expect(fetched(lib)).toEqual([]);

    lib.pipe.db.data.files['f-e3']!.download = { clientId: 'client-1', hash: '3'.repeat(40), name: 'Show.Name.S01E03.1080p.WEB-DL-OLD', external: false };
    await takes(lib, offer(PACK));
  });

  it.each([
    ['resolution', offer('Show.Name.S01.2160p.WEB-DL-NEW', {}, { size: 3 * 60 * 45 * 2 * 1024 * 1024 })],
    ['source', offer('Show.Name.S01.1080p.BluRay-NEW')],
  ])('takes no pack of another %s', async (_name, other) => {
    const lib = await start(ALL_ON);
    addSeries(lib, [{}, {}, {}]);

    await refuses(lib, other, offer(PACK));
  });

  it.each([
    ['an audio language of the second episode', [{}, { media: DUB }, {}], offer(PACK), DUB],
    ['HDR of the third episode', [{}, {}, { media: { hdr: true } }], offer(PACK), { hdr: true }],
    ['channels of the first episode', [{ media: { channels: 8 } }, {}, {}], offer(PACK), { channels: 8 }],
  ] as [string, FileSpec[], ReturnType<typeof offer>, Info][])('takes no pack that loses %s', async (_loss, files, loser, enough) => {
    const lib = await start({ pack: true });
    addSeries(lib, files);

    await refuses(lib, loser, offer('Show.Name.S01.1080p.WEB-DL-TWO', enough));
  });

  it('takes no pack without media information', async () => {
    const lib = await start({ pack: true });
    addSeries(lib, [{}, {}, {}]);

    await refuses(lib, offer(PACK, {}, { description: 'Action, Drama' }), offer('Show.Name.S01.1080p.WEB-DL-TWO'));
  });

  it('takes no pack when ffprobe cannot read a single episode that it replaces', async () => {
    const lib = await start({ pack: true });
    const { files } = addSeries(lib, [{}, {}, {}]);
    lib.probes.set(files[1]!.absolute, 'unreadable');

    await sync(lib, offer(PACK));
    expect(fetched(lib)).toEqual([]);

    lib.probes.set(files[1]!.absolute, probeData());
    await takes(lib, offer(PACK));
  });

  it('takes no pack with the name of a release that the episode took before', async () => {
    const lib = await start({ pack: true });
    const { entry, file } = await importEpisode(lib.pipe);
    entry.attempts.at(-1)!.release = PACK_NAME;
    lib.probes.set(`${lib.pipe.folders.tv}/${file.path}`, probeData());
    const before = fetched(lib).length;
    const one = { files: ['Show.Name.S01E01.mkv'], size: 60 * 45 * 1024 * 1024 };

    await sync(lib, offer(PACK_NAME, {}, one));
    expect(fetched(lib).slice(before)).toEqual([]);

    await sync(lib, offer(PACK, {}, one));
    expect(fetched(lib).slice(before)).toEqual([PACK]);
  });
});

describe('the missing targets with the upgrades', () => {
  it('uses one feed for a missing movie and an upgrade, and takes a missing release with no media information', async () => {
    const lib = await start(ALL_ON);
    addMovie(lib);
    const missing = movie({ key: 'movie:5', tmdbId: 5, rootId: 'movie', manualRelease: true, meta: { ...movie().meta, tmdbId: 5, title: 'Other Film', originalTitle: 'Other Film', year: 2021 } });
    lib.pipe.db.data.titles[missing.key] = missing;
    const other = 'Other.Film.2021.1080p.WEB-DL-GRP';
    lib.pipe.tracker.state.items = [offer(other, {}, { description: undefined }), offer(WEB, DUB)];

    await lib.pipe.finder.rss(AbortSignal.timeout(5_000));
    // One request for each app of the indexer, as with no upgrade.
    expect(lib.pipe.tracker.state.searches.filter((url) => url.searchParams.get('t') === 'search')).toHaveLength(2);
    await jobsIdle(lib);

    expect([...fetched(lib)].sort()).toEqual([WEB, other].sort());
  });
});

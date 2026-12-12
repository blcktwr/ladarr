import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION } from '../../src/helpers/indexers-adapter.ts';
import { rootNumber } from '../../src/proxy/common.ts';
import type { MediaFile } from '../../src/types.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';

// Bazarr uses ladarr as its Sonarr and Radarr. It calls /api/system/status without v3, and it joins /episode with /episodeFile.

let rig: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => {
  rig?.app.close();
  await rig?.pipe.stop();
  rig = undefined;
});

async function start() {
  const pipe = await startPipeline();
  const app = await pipe.api();
  const root = app.base.replace(/\/api$/, '');
  const key = pipe.db.data.apiKey!;
  async function get(path: string, auth: string | null = key) {
    const res = await fetch(`${root}${path}${auth ? `${path.includes('?') ? '&' : '?'}apikey=${auth}` : ''}`);
    return { status: res.status, body: await res.json().catch(() => undefined) };
  }
  return { pipe, app, get };
}

const file = (id: string, titleKey: string, path: string, extra: Partial<MediaFile> = {}): MediaFile => ({ id, titleKey, path, sizeBytes: 1000, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, ...extra });

// Movie 2 has a 1080p file, movie 3 has a file with no resolution, and movie 4 has no file.
function addMovies({ pipe }: NonNullable<typeof rig>) {
  const { data } = pipe.db;
  const put = (tmdbId: number, name: string, fileId: string | null) =>
    (data.titles[`movie:${tmdbId}`] = movie({ key: `movie:${tmdbId}`, tmdbId, rootId: 'movie', fileId, meta: { ...movie().meta, tmdbId, title: name, originalTitle: name } }));
  put(2, 'Movie Name', 'm2');
  put(3, 'Other Film', 'm3');
  put(4, 'No File Movie', null);
  data.files.m2 = file('m2', 'movie:2', 'Movie Name (2019)/Movie Name (2019).mkv', { resolution: 1080 });
  data.files.m3 = file('m3', 'movie:3', 'Other Film (2019)/Other Film (2019).mkv', { resolution: null });
}

// Series 1 has episodes 1 and 2 in one file with 1080p, episode 3 in a file with no resolution, episode 4 with no file, and episode 5 with a missing file.
// Series 2 has no file.
function addSeries({ pipe }: NonNullable<typeof rig>) {
  const { data } = pipe.db;
  const both = [{ season: 1, number: 1 }, { season: 1, number: 2 }];
  data.titles['tv:1'] = title({
    rootId: 'tv',
    episodes: [episode(1, 1, '2020-01-01', { fileId: 'f1' }), episode(1, 2, '2020-01-08', { fileId: 'f1' }), episode(1, 3, '2020-01-15', { fileId: 'f2' }), episode(1, 4), episode(1, 5, '2020-01-29', { fileId: 'f3' })],
  });
  data.titles['tv:2'] = title({ key: 'tv:2', tmdbId: 2, rootId: 'tv', meta: { ...title().meta, tmdbId: 2, tvdbId: 56, title: 'Empty Show', originalTitle: 'Empty Show' }, episodes: [episode(1, 1)] });
  data.files.f1 = file('f1', 'tv:1', 'Show Name (2020)/Season 01/Show Name S01E01E02.mkv', { sizeBytes: 3000, episodes: both, resolution: 1080 });
  data.files.f2 = file('f2', 'tv:1', 'Show Name (2020)/Season 01/Show Name S01E03.mkv', { sizeBytes: 2000, episodes: [{ season: 1, number: 3 }], resolution: null });
  data.files.f3 = file('f3', 'tv:1', 'Show Name (2020)/Season 01/Show Name S01E05.mkv', { episodes: [{ season: 1, number: 5 }], missing: true });
}

describe('version call without v3', () => {
  it('answers the version of each app', async () => {
    rig = await start();
    for (const app of ['radarr', 'sonarr'] as const) {
      expect(await rig.get(`/${app}/api/system/status`), app).toMatchObject({ status: 200, body: { version: VERSION[app] } });
    }
  });

  it('answers 401 without a valid key', async () => {
    rig = await start();
    for (const app of ['radarr', 'sonarr']) {
      expect((await rig.get(`/${app}/api/system/status`, null)).status, app).toBe(401);
      expect((await rig.get(`/${app}/api/system/status`, 'wrong')).status, app).toBe(401);
    }
  });

  it('keeps the JSON 404 for any other path', async () => {
    rig = await start();
    expect(await rig.get('/radarr/api/other')).toMatchObject({ status: 404, body: { message: 'NotFound', detail: expect.stringContaining('/radarr/api/v3') } });
    expect(await rig.get('/sonarr/api/system/other')).toMatchObject({ status: 404, body: { message: 'NotFound', detail: expect.stringContaining('/sonarr/api/v3') } });
  });
});

describe('Radarr movie', () => {
  it('has a sort title in lowercase', async () => {
    rig = await start();
    addMovies(rig);
    const list = (await rig.get('/radarr/api/v3/movie')).body;
    expect(list.map((m: any) => [m.id, m.sortTitle]).sort()).toEqual([[2, 'movie name'], [3, 'other film'], [4, 'no file movie']]);
    expect((await rig.get('/radarr/api/v3/movie/2')).body.sortTitle).toBe('movie name');
  });

  it('gives the movie file a stable integer ID', async () => {
    rig = await start();
    addMovies(rig);
    const fromList = (await rig.get('/radarr/api/v3/movie')).body.find((m: any) => m.id === 2).movieFile.id;
    const fromId = (await rig.get('/radarr/api/v3/movie/2')).body.movieFile.id;
    expect(fromList).toBe(rootNumber('m2'));
    expect(fromId).toBe(fromList);
    expect(Number.isInteger(fromId) && fromId > 0).toBe(true);
  });

  it('names the quality of the movie file', async () => {
    rig = await start();
    addMovies(rig);
    expect((await rig.get('/radarr/api/v3/movie/2')).body.movieFile.quality).toEqual({ quality: { name: '1080p', resolution: 1080 } });
    const unknown = (await rig.get('/radarr/api/v3/movie/3')).body.movieFile.quality;
    expect(unknown.quality.name).toBe('Unknown');
    expect(unknown.quality).not.toHaveProperty('resolution');
  });

  it('puts the label of the source in the name of the quality', async () => {
    rig = await start();
    addMovies(rig);
    const { pipe } = rig;
    const cases: [source: MediaFile['source'], resolution: number | null, quality: object][] = [
      ['webdl', 1080, { name: 'WEBDL-1080p', resolution: 1080 }],
      ['webrip', 1080, { name: 'WEBRip-1080p', resolution: 1080 }],
      ['bluray', 1080, { name: 'Bluray-1080p', resolution: 1080 }],
      ['remux', 1080, { name: 'Remux-1080p', resolution: 1080 }],
      ['rawhd', 1080, { name: 'RawHD-1080p', resolution: 1080 }],
      ['hdtv', 1080, { name: 'HDTV-1080p', resolution: 1080 }],
      ['sdtv', 1080, { name: 'SDTV-1080p', resolution: 1080 }],
      ['dvd', 1080, { name: 'DVD-1080p', resolution: 1080 }],
      ['cam', 1080, { name: 'CAM-1080p', resolution: 1080 }],
      ['telesync', 1080, { name: 'TELESYNC-1080p', resolution: 1080 }],
      ['unknown', 1080, { name: '1080p', resolution: 1080 }],
      ['dvd', null, { name: 'DVD' }],
    ];
    for (const [source, resolution, quality] of cases) {
      Object.assign(pipe.db.data.files.m2!, { source, resolution });
      expect((await rig.get('/radarr/api/v3/movie/2')).body.movieFile.quality, `${source} ${resolution}`).toEqual({ quality });
    }
  });

  it('has no movie file when the movie has no file', async () => {
    rig = await start();
    addMovies(rig);
    const { body } = await rig.get('/radarr/api/v3/movie/4');
    expect(body).not.toHaveProperty('movieFile');
    expect(body.sortTitle).toBe('no file movie');
  });
});

describe('Sonarr series', () => {
  it('has a sort title in lowercase, no images and no alternate titles', async () => {
    rig = await start();
    addSeries(rig);
    const { body } = await rig.get('/sonarr/api/v3/series');
    expect(body.map((s: any) => [s.id, s.sortTitle]).sort()).toEqual([[1, 'show name'], [2, 'empty show']]);
    for (const series of body) expect(series).toMatchObject({ images: [], alternateTitles: [] });
  });
});

describe('Sonarr episodes and files', () => {
  it('gives each episode the ID of its file, or 0', async () => {
    rig = await start();
    addSeries(rig);
    const { body } = await rig.get('/sonarr/api/v3/episode?seriesId=1&includeEpisodeFile=true');
    // Two episodes share one file. A missing file counts as no file.
    expect(body.map((e: any) => [e.episodeNumber, e.hasFile, e.episodeFileId])).toEqual([
      [1, true, rootNumber('f1')],
      [2, true, rootNumber('f1')],
      [3, true, rootNumber('f2')],
      [4, false, 0],
      [5, false, 0],
    ]);
  });

  it('lists each present file once, with the fields that Bazarr reads', async () => {
    rig = await start();
    addSeries(rig);
    const { pipe } = rig;
    const files = (await rig.get('/sonarr/api/v3/episodeFile?seriesId=1')).body;
    expect(files).toHaveLength(2);
    expect(files.find((f: any) => f.id === rootNumber('f1'))).toMatchObject({
      seriesId: 1,
      seasonNumber: 1,
      path: join(pipe.folders.tv, pipe.db.data.files.f1!.path),
      size: 3000,
      quality: { quality: { name: '1080p' } },
    });
    expect(files.find((f: any) => f.id === rootNumber('f2'))).toMatchObject({
      seriesId: 1,
      seasonNumber: 1,
      path: join(pipe.folders.tv, pipe.db.data.files.f2!.path),
      size: 2000,
      quality: { quality: { name: 'Unknown' } },
    });

    pipe.db.data.files.f1!.source = 'bluray';
    const withSource = (await rig.get('/sonarr/api/v3/episodeFile?seriesId=1')).body;
    expect(withSource.find((f: any) => f.id === rootNumber('f1'))).toMatchObject({ quality: { quality: { name: 'Bluray-1080p' } } });

    // The join of Bazarr: the file with the ID of the episodeFileId of each episode that has a file.
    const episodes = (await rig.get('/sonarr/api/v3/episode?seriesId=1&includeEpisodeFile=true')).body;
    for (const item of episodes.filter((e: any) => e.hasFile)) expect(files.find((f: any) => f.id === item.episodeFileId)).toBeDefined();
  });

  it('answers 404 for a series that does not exist, and an empty list for a series with no files', async () => {
    rig = await start();
    addSeries(rig);
    expect(await rig.get('/sonarr/api/v3/episodeFile?seriesId=999')).toMatchObject({ status: 404, body: { message: 'NotFound' } });
    expect(await rig.get('/sonarr/api/v3/episodeFile?seriesId=2')).toMatchObject({ status: 200, body: [] });
  });

  it('needs the key', async () => {
    rig = await start();
    addSeries(rig);
    expect((await rig.get('/sonarr/api/v3/episodeFile?seriesId=1', null)).status).toBe(401);
    expect((await rig.get('/sonarr/api/v3/episodeFile?seriesId=1')).status).toBe(200);
    expect((await rig.get('/sonarr/api/v3/episode?seriesId=1', null)).status).toBe(401);
    expect((await rig.get('/sonarr/api/v3/episode?seriesId=1')).status).toBe(200);
  });
});

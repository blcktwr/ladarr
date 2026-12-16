import { expect } from 'vitest';
import { stageOf } from '../../src/library/downloads/queue.ts';
import { episode, movie, title } from './test-fixtures.ts';
import { hashOf, MIB, startPipeline, until } from './test-pipeline.ts';
import type { FakeTracker } from './test-qbit.ts';

export type Pipe = Awaited<ReturnType<typeof startPipeline>>;

// The text that the tracker gives for a deleted torrent.
export const DELETED = 'Torrent has been deleted.';
export const CLIENT = 'client-1';

// The rows that the client lists for a torrent. The status 5 is a failure of the announce.
export const row = (msg: string, status = 5): FakeTracker => ({ url: 'https://tracker.example/announce', status, tier: 0, num_peers: 0, num_seeds: 0, num_leeches: 0, num_downloaded: 0, msg });
export const dead = () => [row(DELETED)];

// The release of the first download, and the release that replaces it. They have another hash and another quality, and the profile takes both.
export const OLD = 'Movie.Name.2019.1080p.BluRay.x264-GRP';
export const NEW = 'Movie.Name.2019.1080p.WEB-DL.x264-GRP';
export const NEW_HASH = hashOf(NEW);

// A movie that came out already, so a search is possible.
export const film = () => movie({ rootId: 'movie', meta: { ...movie().meta, date: '2019-06-01', releaseDates: [{ region: 'US', kind: 'digital', date: '2019-06-01' }] } });

// The movie is in the library from the release `name`. The fake indexer has no release when this ends.
export async function importMovie(pipe: Pipe, name = OLD, content = 'old-data') {
  const item = film();
  pipe.db.data.titles[item.key] = item;
  const files = { [`${name}.mkv`]: content };
  const hash = hashOf(name, Object.keys(files));
  pipe.tracker.state.items = [{ title: name, size: 100 * 120 * MIB, files: Object.keys(files) }];
  const [entry] = pipe.finder.requestSearch(item.key);
  await until(() => stageOf(entry!) === 'downloading');
  pipe.complete(name, files, hash);
  await until(() => stageOf(entry!) === 'available');
  pipe.tracker.state.items = [];
  const file = pipe.db.data.files[item.fileId!]!;
  expect(file.download).toMatchObject({ clientId: CLIENT, hash, external: false });
  return { title: item, entry: entry!, hash, name, file };
}

const episodeRelease = 'Show.Name.S01E01.1080p.WEB-DL-GRP';

// Episode 1 of a series is in the library from a release of one episode.
export async function importEpisode(pipe: Pipe) {
  const series = title({ rootId: 'tv', episodes: [episode(1, 1, '2020-01-01')] });
  pipe.db.data.titles[series.key] = series;
  pipe.tracker.state.items = [{ title: episodeRelease, size: 60 * 45 * MIB }];
  const [entry] = pipe.finder.requestSearch(series.key);
  await until(() => stageOf(entry!) === 'downloading');
  pipe.complete(episodeRelease, { [`${episodeRelease}.mkv`]: 'one' }, hashOf(episodeRelease));
  await until(() => stageOf(entry!) === 'available');
  pipe.tracker.state.items = [];
  const file = pipe.db.data.files[series.episodes[0]!.fileId!]!;
  return { title: series, entry: entry!, hash: hashOf(episodeRelease), file };
}

// The three episodes of a series are in the library from one season pack.
export async function importPack(pipe: Pipe) {
  const series = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number, `2020-01-0${number}`)) });
  pipe.db.data.titles[series.key] = series;
  const pack = 'Show.Name.S01.1080p.WEB-DL.DDP5.1-GRP';
  const files = { 'Show.Name.S01E01.mkv': 'one', 'Show.Name.S01E02.mkv': 'two', 'Show.Name.S01E03.mkv': 'three' };
  const hash = hashOf(pack, Object.keys(files));
  pipe.tracker.state.items = [{ title: pack, size: 3 * 60 * 45 * MIB, files: Object.keys(files) }];
  const entries = pipe.finder.requestSearch(series.key);
  await until(() => entries.every((entry) => stageOf(entry) === 'downloading'));
  pipe.complete(pack, files, hash);
  await until(() => entries.every((entry) => stageOf(entry) === 'available'));
  pipe.tracker.state.items = [];
  return { title: series, entries, hash };
}

// What the tests read about the work of the watch.
export const requests = (entry: { attempts: { reason: string }[] }) => entry.attempts.filter((attempt) => attempt.reason === 'tracker deleted').length;
export const searchJobs = (pipe: Pipe) => Object.values(pipe.db.data.jobs).filter((job) => job.type === 'queue.search');
export const trackerReads = (pipe: Pipe) => pipe.qbit.calls.filter(({ path }) => path === 'torrents/trackers').length;
export const removals = (pipe: Pipe) => pipe.qbit.calls.filter(({ path }) => path === 'torrents/delete').map(({ body }) => JSON.parse(body!) as { hashes: string; deleteFiles: string });

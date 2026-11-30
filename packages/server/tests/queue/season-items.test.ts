import { afterEach, describe, expect, it } from 'vitest';
import { withDefaults } from '../../src/core/db.ts';
import { newTurn, stageOf } from '../../src/library/downloads/queue.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { entryOf, requestOtherSeasons } from '../helpers/test-queue.ts';
import { hashOf, MIB, startPipeline, until, type FakeItem } from '../helpers/test-pipeline.ts';

type Pipeline = Awaited<ReturnType<typeof startPipeline>>;
let pipe: Pipeline;
let api: Awaited<ReturnType<Pipeline['api']>> | undefined;
afterEach(async () => {
  api?.close();
  api = undefined;
  await pipe?.stop();
});

const id = (number: number) => `tv:1:1x${number}`;
const ids = (...numbers: number[]) => numbers.map(id);
const file = (number: number) => `Show.Name.S01E0${number}.mkv`;
const pack = (name: string, numbers: number[]) => ({ title: name, size: numbers.length * 60 * 45 * MIB, files: numbers.map(file) });
// The file of the pack that each episode takes.
const matches = (release: FakeItem, ...numbers: number[]) => Object.fromEntries(numbers.map((n) => [id(n), `${release.title}/${file(n)}`]));
// The queue item of a season of the series, as the app numbers it.
const item = (season: number) => pipe.db.data.queueItems[`tv:1:${season}`]!;
// The episodes of each queue item of the series.
const members = () => Object.fromEntries(Object.values(pipe.db.data.queueItems)
  .filter(({ titleKey }) => titleKey === 'tv:1').map(({ id, entryIds }) => [id, entryIds.toSorted()]));
const group = async (season: number, query = '') => (await api!.get(`/queue/groups/tv:1?season=${season}${query}`)).body;

async function setup(numbers: number[]) {
  pipe = await startPipeline();
  const series = title({ rootId: 'tv', episodes: numbers.map((n) => episode(1, n)) });
  pipe.db.data.titles[series.key] = series;
  api = await pipe.api({ indexers: pipe.indexers });
  return series;
}

// The user saves a release season for episodes of TMDB season 1, and asks for no search.
async function save(seasons: Record<number, number>) {
  const revision = pipe.db.data.titles['tv:1']!.numbering?.revision ?? 0;
  const edits = Object.entries(seasons).map(([number, releaseSeason]) => ({ season: 1, number: Number(number), releaseSeason, search: false }));
  const result = await api!.patch('/library/tv:1', { episodeSeasons: { revision, edits } });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
}

// One pack of season 1 that holds every episode, in the download client.
async function downloading(numbers: number[]) {
  await setup(numbers);
  const release = pack('Show.Name.S01.1080p.WEB-DL-GRP', numbers);
  pipe.tracker.state.items = [release];
  pipe.finder.requestSearch('tv:1');
  await until(() => numbers.every((n) => pipe.queue.get(id(n))?.state.kind === 'downloading') && item(1).state.kind === 'downloading');
  return { release, hash: hashOf(release.title, release.files) };
}

describe('queue items of release seasons', () => {
  it('moves the episodes of a new season to an item of their own, with their torrent', async () => {
    const { release, hash } = await downloading([1, 2, 3, 4]);
    const film = movie({ rootId: 'movie', manualRelease: true });
    pipe.db.data.titles[film.key] = film;
    pipe.finder.requestSearch(film.key);

    await save({ 3: 2, 4: 2 });

    expect(members()).toEqual({ 'tv:1:1': ids(1, 2), 'tv:1:2': ids(3, 4) });
    for (const [season, numbers] of [[1, [1, 2]], [2, [3, 4]]] as const) {
      expect(item(season)).toMatchObject({ season, titleKey: 'tv:1', state: { kind: 'downloading' } });
      expect(item(season).selected[hash]).toMatchObject({ status: 'accepted', clientId: 'client-1' });
      expect(item(season).selected[hash]!.matches).toEqual(matches(release, ...numbers));
    }
    // The ID and the numbers of TMDB stay.
    expect(pipe.queue.get(id(3))).toMatchObject({ id: id(3), season: 1, number: 3, transferHash: hash });

    const rows = (await api!.get('/queue?type=tv')).body.items;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'tv:1:1', season: 1, total: 2, numberingRevision: 1 }),
      expect.objectContaining({ key: 'tv:1:2', season: 2, total: 2, numberingRevision: 1 }),
    ]));
    const second = await group(2, '&mapping=true');
    expect(second.items).toMatchObject([
      { id: id(3), season: 1, number: 3, queueSeason: 2, label: 'Show Name S02E01' },
      { id: id(4), season: 1, number: 4, queueSeason: 2, label: 'Show Name S02E02' },
    ]);
    expect(second.group).toMatchObject({ total: 2, torrents: [{ hash }] });
    expect(second.mapping).toMatchObject([{ id: id(3), releaseSeason: 2 }, { id: id(4), releaseSeason: 2 }]);
    const first = await group(1, '&mapping=true');
    expect(first.items).toMatchObject([{ id: id(1), queueSeason: 1 }, { id: id(2), queueSeason: 1 }]);
    expect(first.mapping).toMatchObject([{ id: id(1) }, { id: id(2) }]);
    expect((await api!.get(`/queue/entries/${id(3)}`)).body.entry).toMatchObject({ season: 1, queueSeason: 2 });
    expect((await api!.get(`/queue/entries/${film.key}`)).body.entry).toMatchObject({ season: null, queueSeason: null });

    // The two items share one torrent, and each one imports its files.
    pipe.complete(release.title, Object.fromEntries(release.files.map((name) => [name, `data-of-${name}`])), hash);
    await until(() => [1, 2, 3, 4].every((n) => stageOf(pipe.queue.get(id(n))!) === 'available'), 20_000);
    expect(pipe.acquisition.filter(({ type }) => type === 'add')).toEqual([{ type: 'add', hash }]);
  }, 30_000);

  it('removes an item with no episodes, and returns an episode to the item of its TMDB season', async () => {
    const { release, hash } = await downloading([1, 2]);

    await save({ 1: 2, 2: 2 });
    expect(members()).toEqual({ 'tv:1:2': ids(1, 2) });
    expect(item(2).selected[hash]!.matches).toEqual(matches(release, 1, 2));

    await save({ 2: 1 });
    expect(members()).toEqual({ 'tv:1:1': ids(2), 'tv:1:2': ids(1) });
    expect(item(1).selected[hash]!.matches).toEqual(matches(release, 2));
    expect(item(2).selected[hash]!.matches).toEqual(matches(release, 1));

    await save({ 1: 1 });
    expect(members()).toEqual({ 'tv:1:1': ids(1, 2) });
    expect(item(1).state).toEqual({ kind: 'downloading' });
    expect(item(1).selected[hash]!.matches).toEqual(matches(release, 1, 2));
  });

  it('keeps a stuck season stuck in the new item, and takes the actions and the mapping of each item on its own', async () => {
    await setup([1, 2, 3, 4]);
    const early = pack('Show.Name.S01.1080p.WEB-DL-EARLY', [1, 2]);
    const late = pack('Show.Name.S01.1080p.WEB-DL-LATE', [3, 4]);
    pipe.tracker.state.answer = (url) => (url.searchParams.has('ep') ? [] : [early, late]);
    requestOtherSeasons(pipe, 'tv:1');
    await until(() => item(1)?.state.kind === 'blocked' && !Object.values(pipe.db.data.jobs).some((job) => job.type === 'queue.search'));
    const stuck = structuredClone(item(1).state);
    type Rejected = { release: { title: string; indexerId: number; guid: string } }[];
    const rejected = async (season: number): Promise<Rejected> => (await group(season)).group.rejected;
    const titles = async (season: number) => (await rejected(season)).map(({ release }) => release.title).sort();
    expect(await titles(1)).toEqual([early.title, late.title]);

    await save({ 3: 2, 4: 2 });

    expect(members()).toEqual({ 'tv:1:1': ids(1, 2), 'tv:1:2': ids(3, 4) });
    for (const season of [1, 2]) {
      expect(item(season).state).toEqual(stuck);
      expect((await group(season)).group).toMatchObject({ status: 'stuck', total: 2, problem: { code: 'pack_partial' } });
      expect(await titles(season)).toEqual([early.title, late.title]);
    }
    const affected = async (season: number) => {
      const preview = await api!.post('/queue/actions', { action: 'retry', group: { titleKey: 'tv:1', season }, preview: true });
      return (preview.body.affected as { id: string }[] | undefined)?.map(({ id }) => id).sort();
    };
    expect(await affected(1)).toEqual(ids(1, 2));
    expect(await affected(2)).toEqual(ids(3, 4));

    // Maps the files of a rejected release, in order, to these episodes. The anchor names the item.
    const map = async (season: number, anchor: number, release: typeof early, numbers: number[]) => {
      const { indexerId, guid } = (await rejected(season)).find(({ release: found }) => found.title === release.title)!.release;
      const files = numbers.map((n, index) => ({ file: `${release.title}/${release.files[index]}`, ids: [id(n)] }));
      return api!.post(`/queue/entries/${id(anchor)}/releases/map`, { torrents: [{ indexerId, guid, files }] });
    };
    const conflict = { status: 409, body: { error: 'mapping_conflict' } };
    expect(await map(1, 1, early, [1, 3])).toMatchObject(conflict);
    expect(await map(2, 3, early, [3, 1])).toMatchObject(conflict);

    expect(await map(2, 3, late, [3, 4])).toMatchObject({ status: 202 });
    await until(() => [3, 4].every((n) => pipe.queue.get(id(n))!.state.kind === 'downloading'));
    expect(item(2).selected[hashOf(late.title, late.files)]!.matches).toEqual(matches(late, 3, 4));
    expect(item(1).state).toEqual(stuck);
    expect(item(1).selected).toEqual({});

    expect(await map(1, 1, early, [1, 2])).toMatchObject({ status: 202 });
    await until(() => [1, 2].every((n) => pipe.queue.get(id(n))!.state.kind === 'downloading'));
    expect(item(1).selected[hashOf(early.title, early.files)]!.matches).toEqual(matches(early, 1, 2));
  });

  it('keeps saved data in the item of its TMDB season until a save changes the release season of the episode', async () => {
    const series = await setup([1, 2, 3]);
    await pipe.worker.pause();
    // The data of a version before this change: the map differs already, and one item holds the whole TMDB season.
    series.numbering = { revision: 1, ranges: [{ season: 1, from: 3, to: 3, releaseSeason: 2, releaseFrom: 1 }] };
    const problem = { code: 'all_rejected' };
    for (const n of [1, 2, 3]) pipe.db.data.queue[id(n)] = entryOf({ id: id(n), titleKey: series.key, season: 1, number: n, stage: 'searching', reason: problem });
    pipe.db.data.queueItems['tv:1:1'] = { ...newTurn(series.key, 1, 0, 0), entryIds: ids(1, 2, 3), state: { kind: 'blocked', at: 'searching', problem } };
    Object.assign(pipe.db.data, withDefaults(pipe.db.data));

    const expectMerged = async () => {
      expect(members()).toEqual({ 'tv:1:1': ids(1, 2, 3) });
      const rows = (await api!.get('/queue')).body.items;
      expect(rows).toMatchObject([{ key: 'tv:1:1', season: 1, total: 3 }]);
      // The row holds an episode that shows as another season, so a removal can not name it by the map.
      expect(rows[0]).not.toHaveProperty('numberingRevision');
      expect((await group(1)).items).toMatchObject(ids(1, 2, 3).map((id) => ({ id, queueSeason: 1 })));
    };
    await expectMerged();
    // A new try of the season moves no episode.
    expect((await api!.post('/queue/actions', { action: 'retry', group: { titleKey: series.key, season: 1 } })).status).toBe(200);
    await expectMerged();

    // E01 changes its release season. The save names E03 too, with the release season that it has.
    await save({ 1: 3, 3: 2 });
    expect(members()).toEqual({ 'tv:1:1': ids(2, 3), 'tv:1:3': ids(1) });
    await save({ 3: 4 });
    expect(members()).toEqual({ 'tv:1:1': ids(2), 'tv:1:3': ids(1), 'tv:1:4': ids(3) });
  });
});

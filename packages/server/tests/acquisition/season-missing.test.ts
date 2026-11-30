import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withDefaults } from '../../src/core/db.ts';
import { infoHashOf } from '../../src/library/grab/torrent.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';
import { hashOf, makeTorrent, MIB, startPipeline, until, type FakeItem } from '../helpers/test-pipeline.ts';
import { requestOtherSeasons } from '../helpers/test-queue.ts';
import type { Data, ProbeResult, SearchQuery, Title } from '../../src/types.ts';

type Pipeline = Awaited<ReturnType<typeof startPipeline>>;

const KEY = 'tv:1';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const EPISODE_SIZE = 60 * 45 * MIB;
const QUALITY = 'The quality of the release is not in the allowed qualities.';
const PARTIAL = 'The torrent does not contain all the requested episodes.';
const VIDEO: ProbeResult = { ok: true, durationSeconds: 2700, container: 'matroska', videoCodec: 'h264', audioLanguages: ['eng'] };

// The clock runs, and a test moves it forward to the time of the next search. The finder keeps the function that it
// finds at its start, so the clock is in place before the pipeline.
const realNow = Date.now.bind(Date);
let skew = 0;
const advanceTo = (at: number) => { skew += at - Date.now(); };

let pipe: Pipeline;
let api: Awaited<ReturnType<Pipeline['api']>> | undefined;
// The releases of each query: `1` is the query of season 1, and `1x3` the query of its third episode.
let offers: Record<string, FakeItem[]>;
// The releases of every query that names no season: the feed of the indexer, and the search of a movie.
let feed: FakeItem[];
// What a test holds back. It goes free before the pipeline stops, because the stop waits for the jobs.
const holds: (() => void)[] = [];

beforeEach(() => {
  skew = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
});
afterEach(async () => {
  for (const release of holds.splice(0)) release();
  api?.close();
  api = undefined;
  await pipe?.stop();
  vi.restoreAllMocks();
});

const pad = (number: number) => String(number).padStart(2, '0');
const file = (number: number) => `Show.Name.S01E${pad(number)}.mkv`;
const release = (name: string, files: string[]): FakeItem => ({ title: name, size: files.length * EPISODE_SIZE, files });
const single = (number: number) => release(`Show.Name.S01E${pad(number)}.1080p.WEB-DL-GRP`, [file(number)]);
const low = (number: number) => release(`Show.Name.S01E${pad(number)}.480p.WEB-DL-LOW`, [file(number)]);
const hash = (item: FakeItem) => (item.torrent ? infoHashOf(item.torrent) : hashOf(item.title, item.files));
const hashes = (...items: FakeItem[]) => items.map(hash).sort();
// The answers of an indexer that has one release for each of these episodes.
const found = (...numbers: number[]) => Object.fromEntries(numbers.map((n) => [`1x${n}`, [single(n)]]));
const id = (number: number) => `${KEY}:1x${number}`;

async function setup(numbers: number[], options?: Parameters<typeof startPipeline>[0]) {
  pipe = await startPipeline(options);
  const series = title({ rootId: 'tv', episodes: numbers.map((n) => episode(1, n)) });
  pipe.db.data.titles[series.key] = series;
  api = await pipe.api({ indexers: pipe.indexers });
  offers = {};
  feed = [];
  pipe.tracker.state.answer = (url) => {
    const season = url.searchParams.get('season');
    if (season === null) return feed;
    const ep = url.searchParams.get('ep');
    return offers[ep === null ? season : `${season}x${ep}`] ?? [];
  };
  return series;
}

// An episode that has no date of air yet, and the day it airs.
const upcoming = (series: Title, number: number) => { series.episodes.find((one) => one.number === number)!.airDate = '2999-01-01'; };
const air = (series: Title, number: number) => { series.episodes.find((one) => one.number === number)!.airDate = '2020-01-05'; };

const view = async () => (await api!.get(`/queue/groups/${KEY}?season=1`)).body;
const group = async () => (await view()).group;
// The row of one episode on the page.
const row = async (number: number) => (await view()).items.find((item: { id: string }) => item.id === id(number));
const status = async () => (await group()).status;
const entry = (number: number) => pipe.queue.get(id(number))!;
const kinds = (...numbers: number[]) => numbers.map((n) => entry(n).state.kind);
const turn = () => pipe.queue.findItem(KEY, 1)!;
const client = () => [...pipe.qbit.torrents.keys()].sort();
const adds = () => pipe.qbit.calls.filter(({ path }) => path === 'torrents/add').length;
// The episode that each search request names, from the request number `from`. A season query names none.
const queries = (from = 0) => pipe.tracker.state.searches.slice(from).map((url) => url.searchParams.get('ep'));
const searching = () => Object.values(pipe.db.data.jobs).some((job) => job.type === 'queue.search' && job.state === 'running');
const sleep = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
// A search round ended: the season waits for its next one.
const waits = () => turn()?.state.kind === 'waiting' && (turn().nextAt ?? 0) > Date.now() && !searching();

// Moves the clock to the next search of the season, and waits for the end of that round. Returns its queries.
async function nextRound() {
  const from = queries().length;
  advanceTo(turn().nextAt!);
  await until(() => queries().length > from && waits());
  return queries(from);
}

// The download of a release of one episode ends.
const complete = (number: number) => pipe.complete(single(number).title, { [file(number)]: `episode-${number}` }, hash(single(number)));

// Work that waits until the test releases it.
function gate() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  holds.push(release);
  return { held, release };
}

// A probe that holds the files whose path has this text.
function heldProbe(text: string) {
  const { held, release } = gate();
  const probe = async (path: string) => {
    if (path.includes(text)) await held;
    return VIDEO;
  };
  return { probe, release };
}

// Holds the search requests that match.
function holdSearch(match: (query: SearchQuery) => boolean) {
  const { held, release } = gate();
  const state = { reached: false, release };
  const search = pipe.indexers.search.bind(pipe.indexers);
  vi.spyOn(pipe.indexers, 'search').mockImplementation(async (...args) => {
    if (match(args[1])) {
      state.reached = true;
      await held;
    }
    return search(...args);
  });
  return state;
}

// Holds the read of the torrent of a release.
function holdRead(item: FakeItem) {
  const { held, release } = gate();
  const state = { reached: false, release };
  const download = pipe.indexers.download.bind(pipe.indexers);
  vi.spyOn(pipe.indexers, 'download').mockImplementation(async (...args) => {
    if (args[1].includes(encodeURIComponent(item.title))) {
      state.reached = true;
      await held;
    }
    return download(...args);
  });
  return state;
}

// The app stops and starts: the data comes back from its saved form. The send jobs are lost, so only the saved data
// can say what waits for the client.
async function restart(data: Data = pipe.db.data) {
  await pipe.worker.drain();
  pipe.db.data = withDefaults(JSON.parse(JSON.stringify(data)));
  for (const job of Object.values(pipe.db.data.jobs)) if (job.type === 'queue.send') delete pipe.db.data.jobs[job.id];
}

// The button of the card: a retry of the season.
async function retrySeason() {
  const action = { action: 'retry', group: { titleKey: KEY, season: 1 } };
  const preview = await api!.post('/queue/actions', { ...action, preview: true });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect((await api!.post('/queue/actions', { ...action, version: preview.body.version })).status).toBe(200);
  return (preview.body.affected as { id: string }[]).map(({ id }) => id);
}

// The user takes a rejected release of the season.
async function grab(number: number, item: FakeItem, extra: Record<string, unknown> = {}) {
  const rejected = (await group()).rejected.find(({ release }: { release: { title: string } }) => release.title === item.title);
  expect(rejected, `${item.title} is not a rejected release of the season`).toBeDefined();
  const { indexerId, guid } = rejected.release;
  return api!.post(`/queue/entries/${id(number)}/releases/grab`, { indexerId, guid, ...extra });
}

describe('a season with a missing release', { timeout: 30_000 }, () => {
  it('sends each found release in the first round, shows Not found, and never stops for the missing episode', async () => {
    await setup([1, 2, 3, 4]);
    offers = found(1, 2, 4);
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => client().length === 3 && waits());
    expect(client()).toEqual(hashes(single(1), single(2), single(4)));
    await expect.poll(() => kinds(1, 2, 3, 4)).toEqual(['downloading', 'downloading', 'waiting', 'downloading']);
    const summary = await group();
    expect(summary).toMatchObject({
      status: 'not_found', tabs: ['queued'], total: 4, reached: { matched: 3 }, counts: { downloading: 3, not_found: 1 },
    });
    expect(summary).not.toHaveProperty('missing');
    expect((await api!.get('/queue?stage=queued')).body.items).toMatchObject([{ key: `${KEY}:1`, status: 'not_found' }]);

    // Each later round asks for the missing episode only.
    for (let round = 2; round <= 6; round++) {
      expect(await nextRound()).toEqual(['3']);
      expect(await status()).toBe('not_found');
    }
    pipe.finder.sweep();
    await sleep();
    expect(await status()).toBe('not_found');
    expect(entry(3).state).toEqual({ kind: 'waiting', outcome: 'no_results' });
    expect((await api!.get('/queue?stage=stuck')).body.total).toBe(0);
    expect(adds()).toBe(3);

    offers['1x3'] = [single(3)];
    advanceTo(turn().nextAt!);
    await until(() => client().length === 4);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(4);
  });

  it.each([
    { what: 'only rejected releases', season: [] as FakeItem[], listed: low(3), reason: QUALITY },
    { what: 'only a partial pack', season: [release('Show.Name.S01.1080p.WEB-DL-PART', [file(1), file(2)])], listed: release('Show.Name.S01.1080p.WEB-DL-PART', [file(1), file(2)]), reason: PARTIAL },
  ])('shows No match with the rejected list for a missing episode with $what, and searches it again', async ({ season, listed, reason }) => {
    await setup([1, 2, 3]);
    offers = { ...found(1, 2), 1: season, '1x3': [listed] };
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => client().length === 2 && waits());
    // A partial pack never goes to the client.
    expect(client()).toEqual(hashes(single(1), single(2)));
    const expectNoMatch = async () => {
      expect(await group()).toMatchObject({
        status: 'no_match', tabs: ['queued'], total: 3, reached: { matched: 2 },
        rejected: [{ release: { title: listed.title, reasons: expect.arrayContaining([reason]), selectable: true } }],
      });
    };
    await expectNoMatch();
    for (let round = 2; round <= 4; round++) {
      expect(await nextRound()).toEqual(['3']);
      await expectNoMatch();
    }

    offers['1x3'] = [single(3)];
    advanceTo(turn().nextAt!);
    await until(() => client().length === 3);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(3);
  });

  it('searches hourly on the release day and slower after it, sends what it finds, and never stops', async () => {
    // Local midnight of 2026-11-26 in a zone west of UTC.
    const midnight = Date.UTC(2026, 10, 26, 3);
    advanceTo(midnight);
    const series = await setup([1, 2, 3]);
    Object.assign(pipe.db.data.settings, { timeZone: 'America/Argentina/Buenos_Aires' });
    series.episodes[2]!.airDate = '2026-11-26';
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => client().length === 2 && waits());
    expect(client()).toEqual(hashes(single(1), single(2)));
    let rounds = 0;
    while (Date.now() < midnight + DAY) {
      expect(turn().nextAt! - Date.now()).toBeLessThanOrEqual(HOUR);
      expect(await status()).toBe('not_found');
      expect(await nextRound()).toEqual(['3']);
      rounds++;
    }
    expect(rounds).toBeGreaterThanOrEqual(23);
    for (let round = 1; round <= 4; round++) {
      expect(turn().nextAt! - Date.now()).toBeGreaterThan(11 * HOUR);
      expect(await status()).toBe('not_found');
      expect(await nextRound()).toEqual(['3']);
    }

    offers['1x3'] = [single(3)];
    advanceTo(turn().nextAt!);
    await until(() => client().length === 3);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(3);
  });

  it('keeps a release that waits for a client slot through a later round, and sends it once', async () => {
    await setup([1, 2, 3]);
    pipe.db.data.downloadClients[0]!.maxDownloads = 1;
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => adds() === 1 && kinds(1, 2).includes('downloading') && waits());
    const [first, second] = client()[0] === hash(single(1)) ? [1, 2] : [2, 1];
    const held = hash(single(second!));
    const expectHeld = () => {
      expect(entry(second!)).toMatchObject({ state: { kind: 'fetching' }, transferHash: held, release: { title: single(second!).title } });
      expect(turn().selected[held]).toMatchObject({ status: 'prepared', send: true });
      expect(pipe.db.data.torrents[held]).toBeDefined();
    };
    expectHeld();
    expect(await group()).toMatchObject({ status: 'not_found', reached: { matched: 2 }, counts: { downloading: 1, fetching: 1, not_found: 1 } });

    for (let round = 2; round <= 3; round++) {
      expect(await nextRound()).toEqual(['3']);
      expectHeld();
      expect(await status()).toBe('not_found');
      expect(adds()).toBe(1);
    }

    complete(first!);
    await until(() => adds() === 2);
    await expect.poll(() => entry(second!).state.kind).toBe('downloading');
    expect(client()).toEqual(hashes(single(1), single(2)));
    expect(pipe.tracker.state.downloads.toSorted()).toEqual([single(1).title, single(2).title]);
  });

  it('searches and sends the missing episode while the others download and import', async () => {
    const held = heldProbe('S01E01');
    await setup([1, 2, 3], { probe: held.probe });
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2 && waits());
    await expect.poll(() => kinds(1, 2)).toEqual(['downloading', 'downloading']);

    complete(1);
    await until(() => entry(1).state.kind === 'importing');
    expect(await status()).toBe('not_found');

    offers['1x3'] = [single(3)];
    advanceTo(turn().nextAt!);
    await until(() => client().length === 3 && entry(3).state.kind === 'downloading');
    expect(kinds(1, 2)).toEqual(['importing', 'downloading']);

    held.release();
    complete(2);
    complete(3);
    await until(() => kinds(1, 2, 3).every((kind) => kind === 'available'), 20_000);
    expect(await status()).toBe('available');
    expect(adds()).toBe(3);
  });

  it('searches a new episode at once while the season waits', async () => {
    const series = await setup([1, 2, 3, 4, 5]);
    upcoming(series, 5);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2 && waits());

    const from = queries().length;
    offers['1x5'] = [single(5)];
    air(series, 5);
    pipe.finder.sweep();

    await until(() => client().includes(hash(single(5))) && waits());
    expect(queries(from)).toContain('5');
    // The season has releases, so no round asks for the season again.
    expect(queries(from)).not.toContain(null);
    expect(await group()).toMatchObject({ status: 'not_found', total: 5, reached: { matched: 3 } });
    expect(adds()).toBe(3);
  });

  it('searches a new episode at once while the season downloads, and shows Not found for it', async () => {
    const series = await setup([1, 2, 3, 4, 5]);
    upcoming(series, 5);
    offers = found(1, 2, 3, 4);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 4);
    await expect.poll(status).toBe('downloading');
    await expect.poll(() => kinds(1, 2, 3, 4)).toEqual(Array(4).fill('downloading'));

    const from = queries().length;
    air(series, 5);
    pipe.finder.sweep();

    await until(() => queries(from).includes('5') && waits());
    expect(await group()).toMatchObject({ status: 'not_found', total: 5, counts: { downloading: 4, not_found: 1 } });

    offers['1x5'] = [single(5)];
    expect(queries(from)).not.toContain(null);
    advanceTo(turn().nextAt!);
    await until(() => client().length === 5);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(5);
  });

  it('searches a new episode of a downloading season again when its search job is lost', async () => {
    const series = await setup([1, 2, 3]);
    upcoming(series, 3);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2);
    await expect.poll(status).toBe('downloading');

    pipe.db.data.queuePaused = true;
    offers['1x3'] = [single(3)];
    air(series, 3);
    pipe.finder.sweep();
    for (const job of Object.values(pipe.db.data.jobs)) if (job.type === 'queue.search') delete pipe.db.data.jobs[job.id];
    pipe.finder.sweep();
    pipe.db.data.queuePaused = false;

    await until(() => client().length === 3);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(3);
  });

  it('searches an episode that airs during a search round as soon as the round ends', async () => {
    const series = await setup([1, 2, 3, 4, 5]);
    upcoming(series, 5);
    offers = found(1, 2, 4);
    const query = holdSearch(({ ep }) => ep === 3);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => query.reached);

    offers['1x5'] = [single(5)];
    air(series, 5);
    pipe.finder.sweep();
    // The releases of a round go to the client when the round ends.
    await sleep();
    expect(adds()).toBe(0);
    query.release();

    // The clock does not move: the new episode does not wait for the next search of the season.
    await until(() => client().length === 4 && waits());
    expect(client()).toEqual(hashes(single(1), single(2), single(4), single(5)));
    expect(queries()).toContain('5');
    expect(await group()).toMatchObject({ status: 'not_found', total: 5, reached: { matched: 4 } });
    expect(adds()).toBe(4);
  });

  it.each([
    { during: 'the search of an episode', third: true, state: 'searching' },
    { during: 'the search of an episode', third: false, state: 'searching' },
    { during: 'the read of a torrent', third: true, state: 'fetching' },
  ])('does not end a round when a release goes to the client during $during (E03 found: $third)', async ({ during, third, state }) => {
    await setup([1, 2, 3, 4]);
    pipe.db.data.downloadClients[0]!.maxDownloads = 1;
    offers = found(1, 2, 4);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => adds() === 1 && waits());
    const first = [1, 2, 4].find((n) => client()[0] === hash(single(n)))!;

    if (third) offers['1x3'] = [single(3)];
    pipe.finder.clearCache();
    const held = during === 'the read of a torrent' ? holdRead(single(3)) : holdSearch(({ ep }) => ep === 3);
    advanceTo(turn().nextAt!);
    await until(() => held.reached);
    // The first download ends, so one of the two releases that wait goes to the client. The other one still waits.
    complete(first);
    await until(() => adds() === 2 && [1, 2, 4].filter((n) => n !== first).some((n) => entry(n).state.kind === 'downloading'));
    await sleep(100);
    // The send does not change what the season does now.
    expect(await status()).toBe(state);

    pipe.db.data.downloadClients[0]!.maxDownloads = 0;
    held.release();
    if (third) {
      await until(() => client().length === 4);
      await expect.poll(status).toBe('downloading');
      expect(adds()).toBe(4);
    } else {
      await until(() => client().length === 3 && waits());
      expect(await status()).toBe('not_found');
      expect(await nextRound()).toEqual(['3']);
      expect(adds()).toBe(3);
    }
  });

  it('takes the missing episode from the feed of the indexer during the downloads', async () => {
    await setup([1, 2, 3]);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2 && waits());
    await expect.poll(() => kinds(1, 2)).toEqual(['downloading', 'downloading']);

    feed = [single(3)];
    await pipe.finder.rss(AbortSignal.timeout(5_000));

    await until(() => client().length === 3);
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(3);
  });

  it.each(['downloading', 'importing'] as const)('takes a new episode from the feed of the indexer while the season is %s', async (state) => {
    const held = heldProbe('S01E0');
    const series = await setup([1, 2, 3], { probe: held.probe });
    upcoming(series, 3);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2);
    await expect.poll(status).toBe('downloading');
    if (state === 'importing') {
      complete(1);
      complete(2);
      await expect.poll(status).toBe('importing');
    }
    await expect.poll(() => kinds(1, 2)).toEqual([state, state]);

    air(series, 3);
    feed = [single(3)];
    await pipe.finder.rss(AbortSignal.timeout(5_000));

    await until(() => client().length === 3 && entry(3)?.state.kind === 'downloading');
    expect(kinds(1, 2)).toEqual([state, state]);
    expect(adds()).toBe(3);
  });

  it('sends a release that waits for a client once, after a restart before the send', async () => {
    await setup([1, 2, 3]);
    const clients = pipe.db.data.downloadClients.splice(0);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(waits);
    for (const n of [1, 2]) expect(turn().selected[hash(single(n))]).toMatchObject({ status: 'prepared', send: true });

    await restart();
    for (const n of [1, 2]) expect(turn().selected[hash(single(n))]).toMatchObject({ status: 'prepared', send: true });
    pipe.db.data.downloadClients = clients;
    pipe.worker.resume();
    pipe.finder.sweep();
    await until(() => client().length === 2);
    await expect.poll(() => kinds(1, 2)).toEqual(['downloading', 'downloading']);

    await restart();
    pipe.worker.resume();
    pipe.finder.sweep();
    await sleep();
    expect(adds()).toBe(2);
    expect(await status()).toBe('not_found');
    expect(pipe.tracker.state.downloads.toSorted()).toEqual([single(1).title, single(2).title]);
  });

  it('adds a torrent once after a restart during an uncertain send', async () => {
    let saved: Data | undefined;
    let stopped: Promise<unknown> | undefined;
    await setup([1, 2], {
      onAcquisition: (event) => {
        if (event.type !== 'add' || saved) return;
        // The data as the app saved it before the add.
        saved = structuredClone(pipe.db.data);
        stopped = pipe.worker.pause();
      },
    });
    pipe.qbit.control.swallowAdds = 1;
    offers = found(1);
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => stopped && client().length === 1);
    await stopped;
    expect(saved!.queueItems[`${KEY}:1`]!.selected[hash(single(1))]).toMatchObject({ status: 'uncertain', send: true });
    pipe.db.data = withDefaults(JSON.parse(JSON.stringify(saved)));
    // The lease of the job that the restart cut has ended.
    advanceTo(Date.now() + 61_000);
    pipe.worker.resume();
    pipe.finder.sweep();

    await until(() => entry(1).state.kind === 'downloading');
    await sleep();
    expect(adds()).toBe(1);
    expect(await status()).toBe('not_found');
  });

  it('searches the missing episode on Try again, and does not send a release twice', async () => {
    await setup([1, 2, 3]);
    pipe.db.data.downloadClients[0]!.maxDownloads = 1;
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => adds() === 1 && kinds(1, 2).includes('downloading') && waits());
    const first = client()[0] === hash(single(1)) ? 1 : 2;
    const kept = () => structuredClone([1, 2].map((n) => {
      const { attempt, release, transferHash, state } = entry(n);
      return { attempt, release, transferHash, state };
    }));
    const before = kept();
    const from = queries().length;

    // A release that waits for the client is not a target of the retry.
    expect(await retrySeason()).toEqual([id(3)]);
    await until(() => queries(from).includes('3') && waits());

    expect(queries(from)).not.toContain('1');
    expect(queries(from)).not.toContain('2');
    expect(kept()).toEqual(before);
    expect(adds()).toBe(1);
    complete(first);
    await until(() => adds() === 2);
    await sleep();
    expect(adds()).toBe(2);
    expect(client()).toEqual(hashes(single(1), single(2)));
    expect(pipe.tracker.state.downloads.toSorted()).toEqual([single(1).title, single(2).title]);
  });

  it('keeps a release that waits for the client when a later round stops the season', async () => {
    await setup([1, 2]);
    const clients = pipe.db.data.downloadClients.splice(0);
    offers = found(1);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(waits);

    // The files of this release name no episode, so the season stops for the user.
    const opaque = release('Show.Name.S01E02.1080p.WEB-DL-OPAQUE', ['video.mkv']);
    offers['1x2'] = [{ ...opaque, torrent: makeTorrent('opaque', opaque.files) }];
    advanceTo(turn().nextAt!);
    await expect.poll(status).toBe('stuck');
    expect((await group()).problem.code).toBe('file_unmapped');
    const held = hash(single(1));
    expect(turn().selected[held]).toMatchObject({ status: 'prepared', send: true });
    expect(entry(1)).toMatchObject({ transferHash: held, release: { title: single(1).title } });

    pipe.db.data.downloadClients = clients;
    pipe.finder.sweep();
    await until(() => client().includes(held));
    await expect.poll(() => entry(1).state.kind).toBe('downloading');
    expect(adds()).toBe(1);
  });

  it('counts the slot of an uncertain send while the season still waits', async () => {
    await setup([1, 2]);
    pipe.db.data.downloadClients[0]!.maxDownloads = 1;
    const film = movie({ rootId: 'movie', manualRelease: true });
    pipe.db.data.titles[film.key] = film;
    const movieRelease = { title: 'Movie.Name.2019.1080p.BluRay-GRP', size: 100 * 120 * MIB, category: 2040 };
    feed = [movieRelease];
    offers = found(1);
    // The client takes the torrent, and lists it a few seconds later.
    pipe.qbit.control.listDelayMs = 3_000;
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => Object.values(pipe.db.data.jobs).some((job) => job.type === 'queue.send' && job.state === 'waiting' && job.attempts > 0));
    expect(turn().selected[hash(single(1))]).toMatchObject({ status: 'uncertain' });
    pipe.qbit.control.listDelayMs = 0;

    pipe.finder.requestSearch(film.key);
    await until(() => pipe.tracker.state.downloads.includes(movieRelease.title));
    await sleep();
    expect(adds()).toBe(1);
    expect(pipe.queue.get(film.key)!.state.kind).toBe('fetching');

    await until(() => entry(1).state.kind === 'downloading', 15_000);
    expect(adds()).toBe(1);
    complete(1);
    await until(() => adds() === 2);
  });

  it('searches the other seasons of the releases at once while the season waits', async () => {
    const series = await setup([1, 2]);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(waits);
    // The download of E01 did not hold it, while E02 still had no release.
    pipe.queue.block(entry(1), { code: 'pack_partial' }, 'the torrent has no file for this episode');
    expect(await status()).toBe('not_found');
    series.numbering = { revision: 1, ranges: [{ season: 1, from: 1, to: 1, releaseSeason: 2, releaseFrom: 1 }] };
    const other = release('Show.Name.S02E01.1080p.WEB-DL-GRP', ['Show.Name.S02E01.mkv']);
    offers = { ...found(2), '2x1': [other] };
    pipe.finder.clearCache();

    const response = await api!.post('/queue/actions', { action: 'search_other_seasons', group: { titleKey: KEY, season: 1 } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    await until(() => client().length === 2);
    expect(client()).toEqual(hashes(other, single(2)));
    await expect.poll(status).toBe('downloading');
  });
});

describe('a new episode inside a running torrent', { timeout: 30_000 }, () => {
  const files = [1, 2, 3].map(file);
  const pack = (name: string): FakeItem => ({ title: name, size: 3 * EPISODE_SIZE, files });
  // The name inside the torrent is not the name of the series, so only a search can tell that it holds the episode.
  const bundle = (): FakeItem => ({ ...pack('Show.Name.S01.1080p.WEB-DL-BUNDLE'), torrent: makeTorrent('bundle', files) });
  const matches = (folder: string) => Object.fromEntries([1, 2, 3].map((n) => [id(n), `${folder}/${file(n)}`]));

  // E01 and E02 download from the pack. E03 has not aired.
  async function running(item: FakeItem) {
    const series = await setup([1, 2, 3]);
    upcoming(series, 3);
    offers = { 1: [item], '1x3': [item] };
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 1);
    await expect.poll(status).toBe('downloading');
    await expect.poll(() => kinds(1, 2)).toEqual(['downloading', 'downloading']);
    return series;
  }

  it('adds the episode to the accepted torrent with no second add', async () => {
    const item = bundle();
    const series = await running(item);

    air(series, 3);
    pipe.finder.sweep();

    await until(() => entry(3)?.state.kind === 'downloading');
    expect(entry(3)).toMatchObject({ transferHash: hash(item), clientId: 'client-1', release: { title: item.title } });
    expect(turn().selected[hash(item)]).toMatchObject({ status: 'accepted', clientId: 'client-1', matches: matches('bundle') });
    await expect.poll(status).toBe('downloading');
    expect(adds()).toBe(1);

    pipe.complete('bundle', { [file(1)]: 'one', [file(2)]: 'two', [file(3)]: 'three' }, hash(item));
    await until(() => kinds(1, 2, 3).every((kind) => kind === 'available'), 20_000);
    expect(adds()).toBe(1);
  });

  it('adds the episode to the torrent whose add has no answer yet', async () => {
    const item = pack('Show.Name.S01.1080p.WEB-DL-PACK');
    const series = await setup([1, 2, 3]);
    upcoming(series, 3);
    offers = { 1: [item], '1x3': [item] };
    // The client takes the torrent, and lists it a few seconds later.
    pipe.qbit.control.listDelayMs = 3_000;
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => Object.values(pipe.db.data.jobs).some((job) => job.type === 'queue.send' && job.state === 'waiting' && job.attempts > 0));

    air(series, 3);
    pipe.finder.sweep();

    await expect.poll(() => turn().selected[hash(item)], { timeout: 2_000 }).toMatchObject({ status: 'uncertain', matches: matches(item.title) });
    await until(() => kinds(1, 2, 3).every((kind) => kind === 'downloading'), 15_000);
    expect(entry(3).transferHash).toBe(hash(item));
    expect(turn().selected[hash(item)]).toMatchObject({ status: 'accepted', matches: matches(item.title) });
    expect(adds()).toBe(1);
  });

  it('does not show No match for a torrent of the season that runs already, when the indexer says its hash', async () => {
    const item = { ...bundle(), infoHash: true };
    const series = await running(item);

    const from = queries().length;
    air(series, 3);
    pipe.finder.sweep();

    await until(() => queries(from).includes('3') && !searching() && ['waiting', 'downloading'].includes(entry(3).state.kind));
    expect(['not_found', 'downloading']).toContain(await status());
    expect((await group()).rejected).toEqual([]);
    expect(kinds(1, 2)).toEqual(['downloading', 'downloading']);
    expect(adds()).toBe(1);
  });
});

describe('the other episodes of a season with a missing release', { timeout: 30_000 }, () => {
  // E01 and E02 download, and E03 has no release.
  async function downloading(options?: Parameters<typeof startPipeline>[0]) {
    const series = await setup([1, 2, 3], options);
    offers = found(1, 2);
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 2 && waits());
    await expect.poll(() => kinds(1, 2)).toEqual(['downloading', 'downloading']);
    return series;
  }
  const fail = (number: number) => pipe.qbit.progress(hash(single(number)), 0.5, 'error');

  it('stops the whole season for a send error, and searches no more', async () => {
    await setup([1, 2]);
    offers = found(1);
    // The user has this torrent in the client under another name, so ladarr cannot add it.
    const taken = hash(single(1));
    pipe.qbit.torrents.set(taken, {
      hash: taken, name: 'user-copy', size: 1_000, progress: 0.5, state: 'downloading', category: '', tags: '',
      save_path: pipe.folders.downloads, content_path: join(pipe.folders.downloads, 'user-copy'),
      dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: 1,
    });
    pipe.finder.requestSearch(KEY, { season: 1 });

    await until(() => entry(1).state.kind === 'blocked');
    expect(await group()).toMatchObject({ status: 'stuck', tabs: ['stuck'], problem: { code: 'torrent_exists' } });
    await until(() => !searching());
    const from = queries().length;
    advanceTo(Date.now() + DAY);
    pipe.finder.sweep();
    await sleep();
    expect(queries(from)).toEqual([]);
    expect(await status()).toBe('stuck');
    expect(adds()).toBe(0);
  });

  it('sends the release again on Retry send, from the saved torrent', async () => {
    await setup([1, 2]);
    offers = found(1);
    pipe.qbit.control.failAdds = true;
    pipe.finder.requestSearch(KEY, { season: 1 });
    // The clock jumps to each new try of the send, until ladarr stops them.
    await until(() => {
      const job = Object.values(pipe.db.data.jobs).find((job) => job.type === 'queue.send' && job.state === 'waiting');
      if (job && job.runAt > Date.now()) advanceTo(job.runAt);
      return entry(1)?.state.kind === 'blocked';
    }, 20_000);
    expect(await group()).toMatchObject({ status: 'stuck', problem: { code: 'client_rejected' } });
    const asked = queries().filter((ep) => ep === '1').length;

    pipe.qbit.control.failAdds = false;
    expect((await api!.post('/queue/actions', { action: 'retry_fetch', ids: [id(1)] })).status).toBe(200);

    await until(() => entry(1).state.kind === 'downloading');
    expect(client()).toEqual(hashes(single(1)));
    expect(pipe.tracker.state.downloads).toEqual([single(1).title]);
    expect(queries().filter((ep) => ep === '1')).toHaveLength(asked);
  });

  it('keeps the card and searches on for a download error, with the fix of the episode', async () => {
    await downloading();
    fail(1);
    await until(() => entry(1).state.kind === 'blocked');

    expect(await group()).toMatchObject({
      status: 'not_found', tabs: ['queued'],
      actions: expect.arrayContaining([expect.objectContaining({ action: 'check_download', ids: [id(1)] })]),
    });
    expect(await row(1)).toMatchObject({ status: 'stuck', reason: { code: 'client_error' } });
    expect(await nextRound()).toEqual(['3']);
    expect(await status()).toBe('not_found');

    offers['1x3'] = [single(3)];
    advanceTo(turn().nextAt!);
    await until(() => client().length === 3);
    await expect.poll(status).toBe('downloading');
    expect(entry(1).state.kind).toBe('blocked');
    expect(adds()).toBe(3);
  });

  it('keeps the card and searches on for an import error, with the fix of the episode', async () => {
    await downloading({ probe: async () => ({ ok: false, reason: 'unreadable' }) });
    complete(1);
    await until(() => entry(1).state.kind === 'blocked');

    expect(await group()).toMatchObject({
      status: 'not_found',
      actions: expect.arrayContaining([expect.objectContaining({ action: 'match', ids: [id(1)] })]),
    });
    expect(await row(1)).toMatchObject({ status: 'stuck', reason: { code: 'file_unreadable' } });
    expect(await nextRound()).toEqual(['3']);
    expect(await status()).toBe('not_found');
  });

  it.each(['downloading', 'importing', 'stuck'] as const)('shows %s when the user discards the missing episode', async (left) => {
    const held = heldProbe('S01E0');
    await downloading({ probe: held.probe });
    if (left === 'importing') {
      complete(1);
      complete(2);
      await until(() => kinds(1, 2).every((kind) => kind === 'importing'));
    }
    if (left === 'stuck') {
      fail(1);
      fail(2);
      await until(() => kinds(1, 2).every((kind) => kind === 'blocked'));
    }
    expect(await status()).toBe('not_found');

    expect((await api!.del(`/library/${KEY}/episodes/1/3`)).status).toBe(200);

    await expect.poll(status).toBe(left);
    const from = queries().length;
    advanceTo(Date.now() + DAY);
    pipe.finder.sweep();
    await sleep();
    expect(queries(from)).toEqual([]);
    expect(await status()).toBe(left);
    expect(adds()).toBe(2);
  });

  it('shows the downloads when the library has the file of the missing episode', async () => {
    const series = await downloading();
    const folder = join(pipe.folders.tv, 'Show Name (2020)', 'Season 01');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'Show Name - S01E03.mkv'), 'episode-three');

    const from = queries().length;
    advanceTo(turn().nextAt!);

    await until(() => entry(3).state.kind === 'available');
    await expect.poll(status).toBe('downloading');
    expect(series.episodes[2]!.fileId).not.toBeNull();
    expect(queries(from)).toEqual([]);
    expect(adds()).toBe(2);
  });
});

describe('a release that the user selects while another episode is missing', { timeout: 30_000 }, () => {
  it.each([true, false])('sends it at once, and searches the missing episode (found: %s)', async (third) => {
    await setup([1, 2, 3]);
    offers = { '1x1': [low(1)], ...found(2) };
    pipe.finder.requestSearch(KEY, { season: 1 });
    await until(() => client().length === 1 && waits());
    expect(await status()).toBe('no_match');

    if (third) offers['1x3'] = [single(3)];
    pipe.finder.clearCache();
    const from = queries().length;
    expect((await grab(1, low(1))).status).toBe(202);

    // The clock does not move: the search of the missing episode does not wait for its schedule.
    if (third) {
      await until(() => client().length === 3);
      expect(client()).toEqual(hashes(low(1), single(2), single(3)));
      await expect.poll(status).toBe('downloading');
    } else {
      await until(() => client().length === 2 && queries(from).includes('3') && waits());
      expect(client()).toEqual(hashes(low(1), single(2)));
      await expect.poll(status).toBe('not_found');
    }
    await expect.poll(() => entry(1).state.kind).toBe('downloading');
    expect(entry(1)).toMatchObject({ state: { kind: 'downloading' }, release: { title: low(1).title, manual: true } });
    expect(adds()).toBe(client().length);
  });

  it('takes a rejected pack of a No match season for every episode', async () => {
    await setup([1, 2, 3]);
    const pack = release('Show.Name.S01.480p.WEB-DL-LOWPACK', [file(1), file(2), file(3)]);
    offers = { 1: [pack] };
    pipe.finder.requestSearch(KEY, { season: 1 });
    await expect.poll(status).toBe('no_match');
    await until(() => !searching());

    const response = await grab(1, pack, { scope: 'season' });

    expect(response, JSON.stringify(response.body)).toMatchObject({ status: 202, body: { started: [id(1), id(2), id(3)] } });
    await until(() => client().length === 1);
    await expect.poll(group).toMatchObject({ status: 'downloading', counts: { downloading: 3 } });
    expect(client()).toEqual(hashes(pack));
    expect(adds()).toBe(1);
  });
});

describe('the cases that still stop', { timeout: 30_000 }, () => {
  // No later search runs, and nothing new goes to the client.
  async function expectStopped() {
    await until(() => !searching());
    const from = queries().length;
    const sent = adds();
    advanceTo(Date.now() + DAY);
    pipe.finder.sweep();
    await sleep();
    expect(queries(from)).toEqual([]);
    expect(adds()).toBe(sent);
  }

  it('stops a movie whose releases are all rejected', async () => {
    await setup([1]);
    const film = movie({ rootId: 'movie', manualRelease: true });
    pipe.db.data.titles = { [film.key]: film };
    feed = [{ title: 'Movie.Name.2019.480p.WEB-DL-LOW', size: 100 * 30 * MIB, category: 2040 }];
    pipe.finder.requestSearch(film.key);

    const detail = async () => (await api!.get(`/queue/entries/${film.key}`)).body.entry;
    await expect.poll(detail).toMatchObject({ status: 'stuck', reason: { code: 'all_rejected' } });
    await expectStopped();
    expect((await detail()).status).toBe('stuck');
  });

  it('stops the season when a release that the user selected does not pass', async () => {
    await setup([1, 2]);
    const chosen = low(1);
    offers = { '1x1': [chosen] };
    pipe.finder.requestSearch(KEY, { season: 1 });
    await expect.poll(async () => (await group()).rejected.length).toBe(1);
    await until(() => !searching());
    // The indexer now answers the download with a page that is not a torrent.
    chosen.bad = true;

    expect((await grab(1, chosen)).status).toBe(202);

    await expect.poll(group).toMatchObject({ status: 'stuck', problem: { code: 'all_rejected' } });
    await expectStopped();
    expect(await status()).toBe('stuck');
  });

  it('stops the season after a search of other seasons, and sends nothing', async () => {
    await setup([1, 2]);
    offers = found(1);
    requestOtherSeasons(pipe, KEY, { season: 1 });

    await expect.poll(group).toMatchObject({ status: 'stuck', problem: { code: 'pack_partial' } });
    await expectStopped();
    expect(await status()).toBe('stuck');
    expect(adds()).toBe(0);
  });

  it('stops a season with no indexer', async () => {
    await setup([1, 2]);
    pipe.db.data.indexers = {};
    pipe.finder.requestSearch(KEY, { season: 1 });

    await expect.poll(group).toMatchObject({ status: 'stuck', problem: { code: 'no_indexers' } });
    await expectStopped();
  });
});

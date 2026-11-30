import { describe, expect, it } from 'vitest';
import { describe as describeState, type QueueState, type WorkPhase } from '@ladarr/shared/queue';
import { emptyData, SCHEMA_VERSION, withDefaults } from '../../src/core/db.ts';
import { newTurn } from '../../src/library/downloads/queue.ts';
import { migrateQueue } from '../../src/library/downloads/queue-migrate.ts';
import type { Data, LegacyEntry, QueueTorrent, RejectedRelease, SearchState } from '../../src/types.ts';
import { episode, title } from '../helpers/test-fixtures.ts';
import { entryOf } from '../helpers/test-queue.ts';

const base = { id: 'movie:1', titleKey: 'movie:1', season: null, number: null, revision: 0, createdAt: 1, completedAt: null, clearedAt: null, priority: null, attempt: 1, attempts: [], history: [], search: null, release: null, transferHash: null, clientId: null, manualMatch: null, importResult: null };

const migrate = (entry: Record<string, unknown>) => {
  const queue = { [entry.id as string]: { ...base, ...entry } } as never;
  migrateQueue(queue);
  return (queue as Record<string, LegacyEntry>)[entry.id as string]!;
};

describe('queue migration', () => {
  it('maps a stage to a state', () => {
    const entry = migrate({ stage: 'downloading', branch: null, reason: null, stageSince: 5 });
    expect(entry.state).toEqual({ kind: 'downloading' });
    expect(entry.stateSince).toBe(5);
    expect(entry.phaseSince).toBe(5);
    expect(entry).not.toHaveProperty('stage');
    expect(entry).not.toHaveProperty('stageSince');
  });

  it('maps a waiting branch to the result of its search', () => {
    expect(describeState(migrate({ stage: 'queued', branch: 'waiting', reason: { code: 'no_results' } }).state!).status).toBe('not_found');
    expect(describeState(migrate({ stage: 'queued', branch: 'waiting', reason: { code: 'all_rejected' } }).state!).status).toBe('no_match');
    expect(describeState(migrate({ stage: 'queued', branch: 'waiting', reason: { code: 'search_deferred' } }).state!).status).toBe('searching');
    expect(describeState(migrate({ stage: 'queued', branch: 'waiting', reason: null }).state!).status).toBe('searching');
  });

  it('maps a problem to a block at its phase', () => {
    const entry = migrate({ stage: 'validating', branch: null, reason: { code: 'file_not_found', detail: 'x' } });
    expect(entry.state).toEqual({ kind: 'blocked', at: 'importing', problem: { code: 'file_not_found', detail: 'x' } });
  });

  it('keeps a pause with its phase and its problem', () => {
    expect(migrate({ stage: 'downloading', branch: 'paused', reason: null }).state).toEqual({ kind: 'paused', resume: 'downloading', problem: null });
    expect(migrate({ stage: 'importing', branch: 'paused', reason: { code: 'disk_full' } }).state).toEqual({
      kind: 'paused',
      resume: 'importing',
      problem: { code: 'disk_full' },
    });
  });

  it('maps a cancel and a completion', () => {
    expect(migrate({ stage: 'searching', branch: 'cancelled', reason: null }).state).toEqual({ kind: 'cancelled', at: 'searching' });
    expect(migrate({ stage: 'available', branch: null, reason: null }).state).toEqual({ kind: 'available' });
  });

  it('maps the removed validation stage to the import, in a state and in its history', () => {
    const entry = migrate({
      state: { kind: 'blocked', at: 'validating', problem: { code: 'file_not_found' } },
      history: [{ at: 2, state: { kind: 'validating' }, stage: 'validating', attempt: 1, cause: 'download complete' }],
    });
    expect(entry.state).toEqual({ kind: 'blocked', at: 'importing', problem: { code: 'file_not_found' } });
    expect(entry.history![0]).toMatchObject({ state: { kind: 'importing' }, stage: 'importing' });
  });

  it('keeps the wait for a slot when it runs again', () => {
    const queue = { 'movie:1': { ...base, state: { kind: 'waiting_slot' }, stateSince: 3, phaseSince: 2 } } as never;
    migrateQueue(queue);
    migrateQueue(queue);
    expect((queue as Record<string, LegacyEntry>)['movie:1']!.state).toEqual({ kind: 'waiting_slot' });
  });

  it('gives a history event its state without inventing a problem', () => {
    const entry = migrate({
      stage: 'queued',
      history: [{ at: 2, stage: 'downloading', branch: null, attempt: 1, cause: 'download complete' }],
    });
    expect(entry.history![0]).toMatchObject({ state: { kind: 'downloading' }, stage: 'downloading', cause: 'download complete' });
    expect(entry.history![0]).not.toHaveProperty('branch');
  });

  it('is idempotent and leaves a current entry alone', () => {
    const queue = { 'movie:1': { ...base, state: { kind: 'blocked', at: 'downloading', problem: { code: 'client_error' } }, stateSince: 3, phaseSince: 2 } } as never;
    migrateQueue(queue);
    migrateQueue(queue);
    expect((queue as Record<string, LegacyEntry>)['movie:1']!.state).toEqual({ kind: 'blocked', at: 'downloading', problem: { code: 'client_error' } });
  });
});

describe('the migration of the seasons that a search stopped', () => {
  const LATER = Date.now() + 60 * 60_000;
  const id = (number: number) => `tv:1:1x${number}`;
  const rejected: RejectedRelease = {
    indexerId: 1, guid: 'pack', title: 'Show.Name.S01.1080p.WEB-DL-GRP', link: null, magnet: null, infoHash: null, sizeBytes: 1,
    seeders: 1, kind: 'pack', resolution: 1080, source: 'webdl', reasons: ['reason'], sizeRejection: null,
  };
  const searchOf = (result: SearchState['result'], rows: RejectedRelease[] = []): SearchState => ({
    at: 1, indexers: [], candidates: rows.length, accepted: 0, result, topRejections: [], nextAt: null, rejected: rows,
  });
  const blocked = (code: string, at: WorkPhase): QueueState => ({ kind: 'blocked', at, problem: { code } });
  const torrent = (hash: string, number: number, status: QueueTorrent['status']): QueueTorrent => ({
    hash, status, source: { torrent: true }, numberingRevision: 0, matches: { [id(number)]: 'file.mkv' }, clientId: null,
    release: { guid: hash, indexerId: 1, indexerName: 'Tracker', title: hash, sizeBytes: 1, infoHash: hash, link: null, magnet: null, kind: 'single', seeders: 1, manual: false },
  });

  // The file of a version with a season of three episodes. Each episode has the state of the season, unless `states`
  // names another one. The season has the counters of the empty searches.
  function saved(state: QueueState, { version = 10, states = {} as Record<number, QueueState>, search = null as SearchState | null, selected = [] as QueueTorrent[] } = {}) {
    const data = emptyData();
    data.schemaVersion = version;
    data.titles['tv:1'] = title({ rootId: 'tv', episodes: [1, 2, 3].map((number) => episode(1, number)) });
    for (const number of [1, 2, 3]) {
      data.queue[id(number)] = {
        ...entryOf({ id: id(number), titleKey: 'tv:1', season: 1, number }), state: structuredClone(states[number] ?? state),
        search: structuredClone(search), numbering: { revision: 0, ranges: [] },
      };
    }
    data.queueItems['tv:1:1'] = {
      ...newTurn('tv:1', 1, 0, 0), entryIds: [1, 2, 3].map(id), state: structuredClone(state), search: structuredClone(search),
      selected: Object.fromEntries(selected.map((source) => [source.hash, source])),
    };
    for (const source of selected) data.torrents[source.hash] = 'dG9ycmVudA==';
    if (version < 11) {
      Object.assign(data.queueItems['tv:1:1']!, { emptySearches: { [id(1)]: 3 }, lastEmptyRound: 'third' });
      Object.assign(data.queue[id(1)]!, { emptyRoundIndexers: [1] });
    }
    return data;
  }
  const load = (data: Data) => withDefaults(JSON.parse(JSON.stringify(data)));
  const states = (data: Data) => [1, 2, 3].map((number) => data.queue[id(number)]!.state);

  it('is version 11, so an older version refuses the file', () => {
    expect(SCHEMA_VERSION).toBe(11);
    expect(load(saved({ kind: 'queued' })).schemaVersion).toBe(11);
  });

  const STOPS = [
    { code: 'no_results', status: 'not_found', rows: [] as RejectedRelease[] },
    { code: 'all_rejected', status: 'no_match', rows: [rejected] },
    { code: 'pack_partial', status: 'no_match', rows: [{ ...rejected, manifestProblem: 'pack_partial' as const }] },
  ];

  it.each(STOPS.flatMap((stop) => (['queued', 'searching', 'fetching'] as const).map((at) => ({ ...stop, at }))))(
    'lets a season that stopped with $code at $at wait for a search that is due now', ({ code, at, status, rows }) => {
      const data = load(saved(blocked(code, at), { search: { ...searchOf('all_rejected', rows), nextAt: LATER } }));

      const item = data.queueItems['tv:1:1']!;
      expect(item.state.kind).toBe('waiting');
      expect(describeState(item.state).status).toBe(status);
      expect(item.nextAt ?? 0).toBeLessThanOrEqual(Date.now());
      for (const state of states(data)) expect(describeState(state)).toMatchObject({ status, problem: null });
      expect(item.search!.rejected).toEqual(rows);
    });

  it('deletes the counters of the empty searches', () => {
    for (const state of [blocked('no_results', 'searching'), { kind: 'waiting', outcome: 'no_results' } as const]) {
      const data = load(saved(state));

      expect(data.queueItems['tv:1:1']).not.toHaveProperty('emptySearches');
      expect(data.queueItems['tv:1:1']).not.toHaveProperty('lastEmptyRound');
      expect(data.queue[id(1)]).not.toHaveProperty('emptyRoundIndexers');
    }
  });

  it.each(['no_results', 'all_rejected', 'pack_partial'])('keeps a season paused that stopped with %s, without the problem', (code) => {
    const state: QueueState = { kind: 'paused', resume: 'searching', problem: { code } };
    const data = load(saved(state));

    expect(data.queueItems['tv:1:1']!.state).toMatchObject({ kind: 'paused', problem: null });
    for (const state of states(data)) expect(state).toMatchObject({ kind: 'paused', problem: null });
  });

  it('leaves the episodes that did not stop with the season', () => {
    const done: QueueState = { kind: 'available' };
    const other = blocked('disk_full', 'importing');
    const data = load(saved(blocked('all_rejected', 'searching'), { states: { 2: done, 3: other } }));

    expect(data.queue[id(1)]!.state.kind).toBe('waiting');
    expect(states(data).slice(1)).toEqual([done, other]);
  });

  // A season that another cause stopped.
  const OTHER_STOPS = [
    blocked('file_unmapped', 'fetching'),
    blocked('numbering_required', 'searching'),
    blocked('no_indexers', 'searching'),
    blocked('torrent_exists', 'fetching'),
    blocked('client_rejected', 'sending'),
    blocked('client_rejected', 'fetching'),
    blocked('pack_partial', 'importing'),
    blocked('disk_full', 'importing'),
  ] as Extract<QueueState, { kind: 'blocked' }>[];

  it.each(OTHER_STOPS)('keeps a season stuck that stopped with $problem.code at $at', (state) => {
    const data = load(saved(state));

    expect(data.queueItems['tv:1:1']!.state).toEqual(state);
    expect(states(data)).toEqual([state, state, state]);
  });

  it('keeps a movie stuck that a search stopped', () => {
    const data = emptyData();
    data.schemaVersion = 10;
    const state = blocked('all_rejected', 'searching');
    data.queue['movie:2'] = { ...entryOf({ id: 'movie:2', titleKey: 'movie:2' }), state };
    data.queueItems['movie:2'] = { ...newTurn('movie:2', null, 0, 0), entryIds: ['movie:2'], state };

    const loaded = load(data);

    expect(loaded.queueItems['movie:2']!.state).toEqual(state);
    expect(loaded.queue['movie:2']!.state).toEqual(state);
  });

  it('says that the releases of a season that wait for the client go to it', () => {
    const data = load(saved({ kind: 'waiting', outcome: 'no_results' }, {
      selected: [torrent('a'.repeat(40), 1, 'prepared'), { ...torrent('b'.repeat(40), 2, 'uncertain'), clientId: 'client-1' }, torrent('c'.repeat(40), 3, 'verify')],
    }));

    const { selected } = data.queueItems['tv:1:1']!;
    expect(selected['a'.repeat(40)]).toMatchObject({ status: 'prepared', send: true });
    expect(selected['b'.repeat(40)]).toMatchObject({ status: 'uncertain', send: true });
    expect(selected['c'.repeat(40)]).not.toHaveProperty('send');
  });

  const prepared = torrent('a'.repeat(40), 1, 'prepared');
  const uncertain: QueueTorrent = { ...torrent('b'.repeat(40), 2, 'uncertain'), clientId: 'client-1' };

  it.each([
    ...OTHER_STOPS.map((state) => ({ name: `stuck with ${state.problem.code} at ${state.at}`, state: state as QueueState })),
    ...OTHER_STOPS.map(({ at, problem }) => ({ name: `paused with ${problem.code} at ${at}`, state: { kind: 'paused', resume: at, problem } as QueueState })),
  ])('does not say it for the releases of a season that stays $name', ({ state }) => {
    const data = load(saved(state, { selected: [prepared, uncertain] }));

    expect(data.queueItems['tv:1:1']!.state).toEqual(state);
    const { selected } = data.queueItems['tv:1:1']!;
    expect(selected[prepared.hash]).toMatchObject({ status: 'prepared' });
    expect(selected[uncertain.hash]).toMatchObject({ status: 'uncertain' });
    expect(selected[prepared.hash]).not.toHaveProperty('send');
    expect(selected[uncertain.hash]).not.toHaveProperty('send');
  });

  it.each(STOPS)('says it for the releases of a season that stopped with $code and now waits', ({ code }) => {
    // The stop keeps the release that the user chose. The other releases of that search are rejected releases.
    const chosen = { ...prepared, release: { ...prepared.release, manual: true } };
    const data = load(saved(blocked(code, 'fetching'), { selected: [chosen, uncertain] }));

    expect(data.queueItems['tv:1:1']!.state.kind).toBe('waiting');
    const { selected } = data.queueItems['tv:1:1']!;
    expect(selected[chosen.hash]).toMatchObject({ status: 'prepared', send: true });
    expect(selected[uncertain.hash]).toMatchObject({ status: 'uncertain', send: true });
  });

  it.each(STOPS)('says it for the releases of a paused season that loses the problem $code', ({ code }) => {
    const data = load(saved({ kind: 'paused', resume: 'fetching', problem: { code } }, { selected: [prepared, uncertain] }));

    expect(data.queueItems['tv:1:1']!.state).toMatchObject({ kind: 'paused', problem: null });
    const { selected } = data.queueItems['tv:1:1']!;
    expect(selected[prepared.hash]).toMatchObject({ status: 'prepared', send: true });
    expect(selected[uncertain.hash]).toMatchObject({ status: 'uncertain', send: true });
  });

  it('does not say it for the release of a movie', () => {
    const data = emptyData();
    data.schemaVersion = 10;
    const hash = 'a'.repeat(40);
    data.queue['movie:2'] = entryOf({ id: 'movie:2', titleKey: 'movie:2', stage: 'fetching' });
    data.queueItems['movie:2'] = {
      ...newTurn('movie:2', null, 0, 0), entryIds: ['movie:2'], state: { kind: 'fetching' },
      selected: { [hash]: { ...torrent(hash, 1, 'prepared'), matches: { 'movie:2': 'file.mkv' }, numberingRevision: null } },
    };
    data.torrents[hash] = 'dG9ycmVudA==';

    expect(load(data).queueItems['movie:2']!.selected[hash]).not.toHaveProperty('send');
  });

  it.each(STOPS)('changes nothing in a file of version 11 with a season that stopped with $code', ({ code }) => {
    const state = blocked(code, 'searching');
    const data = load(saved(state, { version: 11, selected: [torrent('a'.repeat(40), 1, 'verify'), { ...torrent('b'.repeat(40), 2, 'prepared'), release: { ...torrent('b'.repeat(40), 2, 'prepared').release, manual: true } }] }));

    expect(data.queueItems['tv:1:1']!.state).toEqual(state);
    expect(states(data)).toEqual([state, state, state]);
    expect(data.queueItems['tv:1:1']!.selected['b'.repeat(40)]).not.toHaveProperty('send');
  });

  it('runs one time: a season that stops after the migration stays stuck', () => {
    const data = load(saved(blocked('all_rejected', 'searching')));
    expect(data.queueItems['tv:1:1']!.state.kind).toBe('waiting');
    const state = blocked('all_rejected', 'searching');
    data.queueItems['tv:1:1']!.state = state;
    for (const number of [1, 2, 3]) data.queue[id(number)]!.state = structuredClone(state);

    const again = load(data);

    expect(again.queueItems['tv:1:1']!.state).toEqual(state);
    expect(states(again)).toEqual([state, state, state]);
  });
});

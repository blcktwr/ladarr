import { normalizeNumbering, releasePoint } from '@ladarr/shared/numbering';
import { describe, isActiveState, itemId, phaseOf, type Phase, type Problem, type QueueState, type SearchOutcome, type WorkPhase } from '@ladarr/shared/queue';
import { db, rememberTorrent } from '../../core/db.ts';
import { catalog, deleteItemLog, itemFields } from '../../core/log.ts';
import type { Attempt, Data, Events, QueueEntry, QueueTurn, SearchState, StateHook } from '../../types.ts';

export { itemId };

const MAX_HISTORY = 100;
const MAX_ATTEMPTS_KEPT = 20;
const FLUSH_MS = 100;
const pad = (n: number) => String(n).padStart(2, '0');

export const entryId = (titleKey: string, season: number | null, number: number | null) => (season === null || number === null ? titleKey : `${titleKey}:${season}x${number}`);

export function newEntry(titleKey: string, season: number | null, number: number | null, now: number): QueueEntry {
  return {
    id: entryId(titleKey, season, number), titleKey, season, number, state: { kind: 'queued' },
    revision: 0, createdAt: now, stateSince: now, phaseSince: now, completedAt: null, clearedAt: null,
    priority: null, attempt: 0, attempts: [], history: [], search: null, release: null,
    transferHash: null, clientId: null, manualMatch: null, importResult: null,
  };
}

export function newTurn(titleKey: string, season: number | null, position: number, now: number): QueueTurn {
  return {
    id: itemId(titleKey, season), titleKey, season, position, entryIds: [],
    state: { kind: 'queued' }, createdAt: now, stateSince: now, revision: 0, priority: null, nextAt: null,
    clientHold: false, emptySearches: {}, lastEmptyRound: null, candidate: null, selected: {}, search: null,
  };
}

export const getItem = (id: string) => db.data.queueItems[id];
export const findItem = (titleKey: string, season: number | null) => getItem(itemId(titleKey, season));
// The season of the queue item of a target.
export const queueSeason = (entry: Pick<QueueEntry, 'season' | 'queueSeason'>) => entry.queueSeason ?? entry.season;
export const itemFor = (entry: Pick<QueueEntry, 'titleKey' | 'season' | 'queueSeason'>) => findItem(entry.titleKey, queueSeason(entry));

// The season that the app numbers an episode in.
const shownSeason = (data: Data, titleKey: string, season: number, number: number) =>
  releasePoint(normalizeNumbering(data.titles[titleKey]?.numbering), { season, number })?.season ?? season;

// The season that the queue lists an episode in: the one of its target, or the one that the app numbers it in.
export function episodeSeason(titleKey: string, season: number, number: number, data: Data = db.data) {
  const entry = data.queue[entryId(titleKey, season, number)];
  return entry ? queueSeason(entry) : shownSeason(data, titleKey, season, number);
}

// The season of the item that takes a target. A target that no item holds goes to the season that the app numbers it in.
export function turnSeason(titleKey: string, season: number | null, number: number | null) {
  if (season === null || number === null) return season;
  const entry = db.data.queue[entryId(titleKey, season, number)];
  return entry && itemFor(entry)?.entryIds.includes(entry.id) ? queueSeason(entry) : shownSeason(db.data, titleKey, season, number);
}

function setSeason(entry: QueueEntry, season: number | null) {
  if (season === null || season === entry.season) delete entry.queueSeason;
  else entry.queueSeason = season;
}

export function seasonHasCoverage(data: Data, item: QueueTurn) {
  return Object.values(item.selected).some((torrent) => torrent.status !== 'verify' && Object.keys(torrent.matches).length > 0)
    || (data.titles[item.titleKey]?.episodes ?? []).some((episode) =>
      episode.fileId && data.files[episode.fileId]?.missing === false && episodeSeason(item.titleKey, episode.season, episode.number, data) === item.season);
}

// An entry is active until it is available, or cancelled by the user.
export const isActive = (entry: QueueEntry) => isActiveState(entry.state);

// The phase of an entry, for the callers that need the operation only.
export const phaseOfEntry = (entry: QueueEntry) => phaseOf(entry.state);
export const stageOf = phaseOfEntry;

export const ownsUpload = (entry: QueueEntry) =>
  Boolean(entry.release?.uploadPath && entry.transferHash && entry.transferHash === entry.release.infoHash && entry.clientId && entry.release.uploadOwner === entry.clientId);

// A target that the client has does not wait for its torrent any more. The copy of the file goes when no other target
// of the same hash waits for it.
export function forgetSource(entry: QueueEntry) {
  entry.source = null;
  const hash = sourceHash(entry);
  if (hash) forgetUnusedSource(hash);
}

export function forgetUnusedSource(hash: string) {
  for (const entry of Object.values(db.data.queue)) if (entry.source && sourceHash(entry) === hash) return;
  if (Object.values(db.data.queueItems).some((item) => item.selected[hash]?.source && item.selected[hash]?.status !== 'accepted')) return;
  delete db.data.torrents[hash];
}

const sourceHash = (entry: QueueEntry) => entry.transferHash ?? (entry.release?.uploadPath ? entry.release.infoHash : null);

// The problem of a stuck target, or the result of the search that keeps it waiting. A target that moves has none.
const WAITING_REASON = { no_results: 'no_results', all_rejected: 'all_rejected', deferred: 'search_deferred', indexers_failed: 'indexers_failed' } as const;
export const reasonOfEntry = (entry: QueueEntry) =>
  entry.state.kind === 'blocked' ? entry.state.problem : entry.state.kind === 'waiting' && entry.state.outcome !== 'unspecified' ? { code: WAITING_REASON[entry.state.outcome] } : null;

// A torrent belongs to ladarr when ladarr sent it to the client. The record of the sent torrents keeps it after a new
// search clears the hash of a target, and after the target that sent it is gone. A file from before the record keeps
// the step in the history of the target. A torrent that the user attached is the user's, and a target that still looks
// for a release has not sent a torrent yet.
const EARLY: readonly Phase[] = ['queued', 'searching', 'fetching'];
const sentThisRelease = (entry: QueueEntry) =>
  entry.release !== null && entry.history.some((event) => event.stage === 'sending' && event.detail === entry.release?.title);

export function matchesSentTorrent(hash: string, addedAt: number) {
  const sentAt = db.data.sentTorrents[hash];
  return sentAt !== undefined && addedAt > 0 && addedAt === Math.floor(sentAt / 1_000) * 1_000
    && db.data.downloadClients.filter(({ enabled }) => enabled).length === 1;
}

function rememberSent(entry: QueueEntry) {
  const { release, transferHash: hash, clientId } = entry;
  if (!hash || !clientId || !release || release.external || release.uploadPath || db.data.sentTorrents[hash] !== undefined) return;
  const selected = itemFor(entry)?.selected[hash];
  const accepted = selected?.status === 'accepted' && selected.clientId === clientId && !selected.release.external;
  if (!accepted && !sentThisRelease(entry)) return;
  const transfer = entry.history.find(({ stage, attempt }) => attempt === entry.attempt && (stage === 'downloading' || stage === 'importing'));
  if (transfer) db.data.sentTorrents[hash] = transfer.at;
}

export function addedByApp(hash: string) {
  if (db.data.sentTorrents[hash]) return true;
  if (Object.values(db.data.queueItems).some((item) => item.selected[hash]?.status === 'accepted' && !item.selected[hash]?.release.external)) return true;
  const entries = Object.values(db.data.queue).filter((entry) => {
    const selected = itemFor(entry)?.selected[hash];
    return entry.transferHash === hash && !entry.release?.uploadPath && (!selected || selected.status === 'accepted');
  });
  if (entries.some((entry) => entry.release?.external)) return false;
  return entries.some((entry) => !EARLY.includes(phaseOf(entry.state)) || sentThisRelease(entry));
}

const clone = (state: QueueState): QueueState => (state.kind === 'blocked' ? { ...state, problem: { ...state.problem } } : state.kind === 'paused' ? { ...state, problem: state.problem ? { ...state.problem } : null } : { ...state });

const sameState = (a: QueueState, b: QueueState) => JSON.stringify(a) === JSON.stringify(b);

function canEnter(entry: QueueEntry, from: QueueState, to: QueueState) {
  if (from.kind === 'available' || from.kind === 'cancelled') return to.kind === 'queued' || to.kind === from.kind;
  if (to.kind === 'downloading' && phaseOf(from) !== 'downloading') return Boolean(entry.transferHash && entry.clientId);
  return true;
}

function canEnterItem(item: QueueTurn, to: QueueState, accepted = false) {
  const from = item.state;
  if (from.kind === to.kind) return true;
  if (from.kind === 'available' || from.kind === 'cancelled') return to.kind === 'queued';
  if (to.kind === 'paused' || to.kind === 'cancelled' || to.kind === 'blocked') return true;
  if (from.kind === 'paused') return from.resume === phaseOf(to);
  if (to.kind === 'downloading') return (accepted || Object.values(item.selected).some((torrent) => torrent.status === 'accepted')) &&
    (from.kind === 'fetching' || from.kind === 'importing' || (from.kind === 'blocked' && from.at === 'downloading') || accepted);
  if (to.kind === 'importing') return from.kind === 'downloading' || (from.kind === 'blocked' && from.at === 'importing') || accepted;
  if (to.kind === 'available') return item.entryIds.some((id) => db.data.queue[id]?.state.kind === 'available') &&
    item.entryIds.every((id) => !db.data.queue[id] || !isActive(db.data.queue[id]!));
  if (from.kind === 'blocked') return to.kind === 'fetching' || to.kind === 'queued';
  if (from.kind === 'importing' || from.kind === 'downloading') return to.kind === 'queued' || to.kind === 'fetching';
  if (to.kind === 'queued') return true;
  if (to.kind === 'searching') return from.kind === 'queued' || from.kind === 'waiting' || from.kind === 'fetching';
  if (to.kind === 'fetching') return from.kind === 'searching';
  return to.kind === 'waiting' && (from.kind === 'searching' || from.kind === 'fetching');
}

type ItemPatch = Partial<Pick<QueueTurn, 'candidate' | 'selected' | 'search' | 'nextAt' | 'clientHold' | 'emptySearches'>>;

const statusText = (state: QueueState) => describe(state).status;

export function createQueue(events: Events, persist: () => void, onState?: StateHook) {
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  // Sends the changed IDs together, so a burst of changes is one message.
  function flush() {
    timer = undefined;
    const ids = [...changed];
    changed.clear();
    if (ids.length) events.publish('queue.changed', { cursor: db.data.queueRev, ids: ids.slice(0, 500), overflow: ids.length > 500 });
  }

  function publish(ids: string[]) {
    for (const id of ids) changed.add(id);
    timer ??= setTimeout(flush, FLUSH_MS);
    persist();
  }

  function touch(entry: QueueEntry) {
    entry.revision = ++db.data.queueRev;
    publish([entry.id]);
  }

  function touchItem(item: QueueTurn) {
    item.revision = ++db.data.queueRev;
    publish(item.entryIds);
  }

  function ensureItem(entry: QueueEntry) {
    setSeason(entry, turnSeason(entry.titleKey, entry.season, entry.number));
    const season = queueSeason(entry);
    const id = itemId(entry.titleKey, season);
    const item = db.data.queueItems[id] ??= newTurn(entry.titleKey, season, db.data.queueItemSeq++, entry.createdAt);
    if (!item.entryIds.includes(entry.id)) item.entryIds.push(entry.id);
    return item;
  }

  // The state of an item after targets left it or joined it. A new item that takes a transfer shows it.
  function settle(item: QueueTurn, made: boolean) {
    const states = item.entryIds.flatMap((id) => db.data.queue[id]?.state ?? []);
    const transfer = states.find(({ kind }) => kind === 'downloading') ?? states.find(({ kind }) => kind === 'importing');
    const { kind } = item.state;
    const stale = kind === 'available' || (kind === 'cancelled' && states.some(isActiveState)) ||
      ((kind === 'downloading' || kind === 'importing') && !states.some((state) => state.kind === kind));
    const next: QueueState | undefined = states.every((state) => state.kind === 'available') ? { kind: 'available' }
      : made && transfer ? transfer
        : stale ? transfer ?? states.find((state) => state.kind === 'blocked') ?? { kind: 'queued' } : undefined;
    if (next && !sameState(item.state, next)) Object.assign(item, { state: clone(next), stateSince: Date.now(), nextAt: null });
    const priorities = item.entryIds.flatMap((id) => db.data.queue[id]?.priority ?? []);
    item.priority = priorities.length ? Math.min(...priorities) : null;
    if (item.state.kind === 'blocked') item.candidate = Object.values(item.selected).find(({ status }) => status === 'verify')?.release ?? null;
  }

  // A change of the season map gives targets another season. Each target that an item holds goes to the item of its new
  // season, with its part of the torrents. A new item starts with the state and the releases of the item that the target
  // leaves. Returns the targets that moved.
  function move(seasons: ReadonlyMap<QueueEntry, number>) {
    const moved = new Set<string>();
    const changed = new Set<QueueTurn>();
    const made = new Set<QueueTurn>();
    for (const [entry, season] of seasons) {
      const from = itemFor(entry);
      if (!from?.entryIds.includes(entry.id) || from.season === season) continue;
      const id = itemId(entry.titleKey, season);
      let to = db.data.queueItems[id];
      if (!to) {
        to = db.data.queueItems[id] = {
          ...newTurn(entry.titleKey, season, db.data.queueItemSeq++, from.createdAt),
          state: clone(from.state), stateSince: from.stateSince, nextAt: from.nextAt, search: structuredClone(from.search),
        };
        made.add(to);
      } else if (from.search) {
        // The user can map a rejected release of the old season to a target that moved.
        const search = to.search ?? structuredClone(from.search);
        const rejected = new Map([...search.rejected, ...from.search.rejected].map((release) => [`${release.indexerId}:${release.guid}`, release]));
        to.search = { ...search, rejected: [...rejected.values()] };
      }
      setSeason(entry, season);
      from.entryIds = from.entryIds.filter((other) => other !== entry.id);
      to.entryIds.push(entry.id);
      for (const source of Object.values(from.selected)) {
        if (!Object.hasOwn(source.matches, entry.id)) continue;
        const { [entry.id]: file, ...rest } = source.matches;
        const held = to.selected[source.hash];
        const base = held && source.status !== 'accepted' ? held : structuredClone(source);
        to.selected[source.hash] = { ...base, matches: { ...held?.matches, [entry.id]: file! } };
        if (Object.keys(rest).length) from.selected[source.hash] = { ...source, matches: rest };
        else delete from.selected[source.hash];
      }
      const empty = from.emptySearches[entry.id];
      if (empty !== undefined) {
        to.emptySearches[entry.id] = empty;
        delete from.emptySearches[entry.id];
      }
      moved.add(entry.id);
      changed.add(from).add(to);
      touch(entry);
    }
    for (const item of changed) {
      if (!item.entryIds.length) delete db.data.queueItems[item.id];
      else {
        settle(item, made.has(item));
        touchItem(item);
      }
    }
    return moved;
  }

  function changeItem(item: QueueTurn, state: QueueState, accepted = false) {
    if (getItem(item.id) !== item || sameState(item.state, state) || !canEnterItem(item, state, accepted)) return false;
    item.state = state;
    item.stateSince = Date.now();
    if (state.kind !== 'waiting' && state.kind !== 'paused') item.nextAt = null;
    if (state.kind === 'cancelled' || state.kind === 'available' || state.kind === 'blocked') item.clientHold = false;
    return true;
  }

  function transitionItem(item: QueueTurn, state: QueueState) {
    if (!changeItem(item, state)) return false;
    touchItem(item);
    return true;
  }

  function updateItem(item: QueueTurn, patch: ItemPatch) {
    if (getItem(item.id) !== item) return false;
    Object.assign(item, patch);
    touchItem(item);
    return true;
  }

  function holdClient(item: QueueTurn, held: boolean) {
    if (held && !['searching', 'fetching', 'downloading', 'importing'].includes(item.state.kind)) return false;
    return held !== item.clientHold && updateItem(item, { clientHold: held });
  }

  function requeueItem(item: QueueTurn, outcome: SearchOutcome, nextAt: number | null, search?: SearchState) {
    const state = { kind: 'waiting', outcome } as const;
    if (getItem(item.id) !== item || !canEnterItem(item, state)) return false;
    changeItem(item, state);
    if (search) item.search = search;
    item.position = db.data.queueItemSeq++;
    item.nextAt = nextAt;
    item.clientHold = false;
    touchItem(item);
    return true;
  }

  function emptySearch(item: QueueTurn, roundId: string, entryIds: readonly string[], nextAt: number | null, search?: SearchState) {
    if (getItem(item.id) !== item || item.lastEmptyRound === roundId || item.state.kind !== 'searching') return false;
    item.lastEmptyRound = roundId;
    if (search) item.search = search;
    let stopped: QueueEntry | undefined;
    for (const id of new Set(entryIds)) {
      const entry = db.data.queue[id];
      if (!entry || entry.season === null || itemFor(entry) !== item || !isActive(entry)) continue;
      const count = item.emptySearches[id] = (item.emptySearches[id] ?? 0) + 1;
      if (count >= 3) stopped ??= entry;
    }
    if (stopped) return transitionItem(item, { kind: 'blocked', at: 'searching', problem: { code: 'no_results', detail: stopped.id } });
    return requeueItem(item, 'no_results', nextAt);
  }

  function ensure(titleKey: string, season: number | null, number: number | null): QueueEntry {
    const id = entryId(titleKey, season, number);
    const found = db.data.queue[id];
    if (found) return found;
    const entry = (db.data.queue[id] = newEntry(titleKey, season, number, Date.now()));
    catalog.info('queued', 'Added to the queue', itemFields(entry), { season, number, status: 'queued' });
    return entry;
  }

  function transferProgress(entry: QueueEntry, before: QueueState, next: QueueState) {
    if (!['available', 'cancelled', 'paused', 'downloading', 'importing', 'blocked'].includes(next.kind) && before.kind !== 'paused') return;
    let item = itemFor(entry);
    const wasAdmitted = item?.entryIds.includes(entry.id);
    if (!item || !wasAdmitted) {
      if (next.kind !== 'downloading' && next.kind !== 'importing') return;
      item = ensureItem(entry);
    }
    const others = item.entryIds.flatMap((id) => {
      const other = db.data.queue[id];
      return other && other !== entry && isActive(other) ? [other] : [];
    });
    if (next.kind === 'available' && !others.length) {
      transitionItem(item, next);
    } else if (next.kind === 'cancelled' && !others.length) {
      transitionItem(item, { kind: 'cancelled', at: phaseOf(item.state) });
    } else if (next.kind === 'paused' && others.every((other) => other.state.kind === 'paused')) {
      transitionItem(item, { kind: 'paused', resume: phaseOf(item.state), problem: item.state.kind === 'blocked' ? item.state.problem : null });
    } else if (item.state.kind === 'paused' && before.kind === 'paused' && next.kind !== 'paused' && next.kind !== 'cancelled') {
      const { resume, problem } = item.state;
      if (resume === 'queued' && item.nextAt !== null) {
        transitionItem(item, { kind: 'waiting', outcome: item.search?.result === 'no_results' ? 'no_results' : 'unspecified' });
      } else {
        if (problem && resume !== 'available') transitionItem(item, { kind: 'blocked', at: resume, problem });
        else if (resume === 'available') transitionItem(item, { kind: 'available' });
        else transitionItem(item, { kind: resume });
      }
    } else if ((next.kind === 'downloading' || next.kind === 'importing') && item.state.kind !== 'paused' && item.state.kind !== 'blocked' && item.state.kind !== 'cancelled') {
      const torrent = entry.transferHash && item.selected[entry.transferHash];
      const accepted = Boolean(entry.transferHash && entry.clientId);
      if (torrent && accepted && torrent.status !== 'accepted') {
        torrent.status = 'accepted';
        torrent.clientId = entry.clientId;
        torrent.source = null;
        touchItem(item);
      }
      const stillDownloading = Object.values(item.selected).some((source) => source.status === 'prepared' || source.status === 'uncertain') ||
        others.some((other) => other.state.kind === 'downloading');
      if (next.kind === 'importing' && stillDownloading) return;
      const acquiring = ['queued', 'waiting', 'searching', 'fetching'].includes(item.state.kind);
      const otherAcquisition = others.some((other) => ['queued', 'waiting', 'searching', 'fetching'].includes(other.state.kind));
      if (wasAdmitted && acquiring && otherAcquisition && !torrent) return;
      if ((accepted || next.kind === 'importing') && changeItem(item, next, true)) touchItem(item);
    } else if (item.state.kind === 'downloading' || item.state.kind === 'importing') {
      const active = isActive(entry) ? [entry, ...others] : others;
      if (active.some(({ state }) => state.kind !== 'blocked' && state.kind !== 'paused')) return;
      const blocker = active.find(({ state }) => state.kind === 'blocked');
      if (blocker?.state.kind === 'blocked') transitionItem(item, blocker.state);
    }
  }

  // The only place that writes the state. Every operation below goes through it.
  function change(entry: QueueEntry, next: QueueState, cause: string, detail?: string, invalidation = false) {
    // Before the checks, because a new torrent can arrive with no change of the state.
    rememberTorrent(db.data, entry, next);
    const before = entry.state;
    if (sameState(before, next)) return;
    if (!invalidation && !canEnter(entry, before, next)) return;
    const now = Date.now();
    const phaseBefore = phaseOf(before);
    const phaseAfter = phaseOf(next);
    entry.state = next;
    transferProgress(entry, before, next);
    if ((next.kind === 'available' || next.kind === 'cancelled') && entry.release?.uploadPath) forgetSource(entry);
    entry.stateSince = now;
    if (phaseAfter !== phaseBefore) entry.phaseSince = now;
    // A repeated completion keeps the first time. The hook does not send a second event.
    if (next.kind === 'available' && entry.completedAt === null) entry.completedAt = now;
    entry.history.push({ at: now, state: clone(next), stage: phaseAfter, attempt: entry.attempt, cause, ...(detail ? { detail } : {}) });
    if (entry.history.length > MAX_HISTORY) entry.history.splice(0, entry.history.length - MAX_HISTORY);
    const fields = { from: statusText(before), to: statusText(next), phase: phaseAfter, problem: next.kind === 'blocked' ? next.problem.code : null, cause, ...(detail ? { detail } : {}) };
    // An item that is available left the queue, so the whole log of the item goes with it.
    if (next.kind === 'available' && before.kind !== 'available') deleteItemLog(entry.id);
    // The line names the change, and the cause stays in the fields. The fields hold the phase before and after.
    const line = cause.charAt(0).toUpperCase() + cause.slice(1);
    catalog.info('moved', line, { ...itemFields(entry), status: statusText(next) }, fields);
    touch(entry);
    onState?.(entry, before);
  }

  function transition(entry: QueueEntry, next: QueueState, cause: string, detail?: string) {
    if (entry.state.kind === 'blocked' && next.kind !== 'blocked' && next.kind !== 'cancelled') return;
    if (entry.state.kind === 'paused' && entry.state.problem && next.kind !== 'blocked' && next.kind !== 'cancelled') return;
    change(entry, next, cause, detail);
  }

  // Only an explicit user action releases this target. Shared downloads give no authorization.
  function resolve(entry: QueueEntry, phase: WorkPhase, cause: string, detail?: string) {
    if (entry.state.kind === 'available' || entry.state.kind === 'cancelled' || entry.state.kind === 'paused') return;
    change(entry, { kind: phase }, cause, detail);
    const item = itemFor(entry);
    if (item?.state.kind === 'blocked' && entry.state.kind === phase && (phase === 'importing' || phase === 'downloading')) {
      if (changeItem(item, { kind: phase }, Boolean(entry.transferHash && entry.clientId))) touchItem(item);
    }
  }

  // A removed association is not a request for another download.
  function invalidate(entry: QueueEntry, cause: string, detail?: string) {
    if (entry.state.kind === 'cancelled' || entry.state.kind === 'blocked') return;
    entry.completedAt = null;
    change(entry, { kind: 'blocked', at: 'importing', problem: { code: 'file_unmapped', ...(detail ? { detail } : {}) } }, cause, detail, true);
  }

  // A fact that does not change the state, such as the client that accepted a torrent after the user cancelled it.
  function observe(entry: QueueEntry, cause: string, detail?: string) {
    const now = Date.now();
    entry.history.push({ at: now, state: clone(entry.state), stage: phaseOf(entry.state), attempt: entry.attempt, cause, ...(detail ? { detail } : {}) });
    if (entry.history.length > MAX_HISTORY) entry.history.splice(0, entry.history.length - MAX_HISTORY);
    catalog.info('observed', cause, { ...itemFields(entry), status: statusText(entry.state) }, detail ? { detail } : {});
    touch(entry);
  }

  function enter(entry: QueueEntry, phase: WorkPhase, cause: string, detail?: string) {
    transition(entry, { kind: phase }, cause, detail);
  }

  function wait(entry: QueueEntry, outcome: SearchOutcome, cause: string, detail?: string) {
    transition(entry, { kind: 'waiting', outcome }, cause, detail);
  }

  // A problem stops the target at the phase where it was found.
  function block(entry: QueueEntry, problem: Problem, cause: string, detail?: string) {
    const at = phaseOf(entry.state);
    if (at === 'available') return;
    transition(entry, { kind: 'blocked', at, problem }, cause, detail);
  }

  // Observations alone cannot release a target. User actions use resolve().
  function unblock(entry: QueueEntry, cause: string) {
    if (entry.state.kind !== 'blocked') return;
    transition(entry, { kind: entry.state.at }, cause);
  }

  // The pause keeps the phase and the problem, so a resume restores them without a guess.
  function pause(entry: QueueEntry, cause: string) {
    if (entry.state.kind === 'paused' || entry.state.kind === 'available') return;
    const resume = phaseOf(entry.state);
    const problem = entry.state.kind === 'blocked' ? entry.state.problem : null;
    change(entry, { kind: 'paused', resume, problem }, cause);
  }

  function resume(entry: QueueEntry, cause: string) {
    if (entry.state.kind !== 'paused') return;
    const { resume: phase, problem } = entry.state;
    transition(entry, phase === 'available' ? { kind: 'available' } : problem ? { kind: 'blocked', at: phase, problem } : { kind: phase }, cause);
  }

  function complete(entry: QueueEntry, cause: string, detail?: string) {
    transition(entry, { kind: 'available' }, cause, detail);
  }

  function cancel(entry: QueueEntry, cause: string) {
    if (entry.state.kind === 'available') return;
    transition(entry, { kind: 'cancelled', at: phaseOf(entry.state) }, cause);
  }

  function startAttempt(entry: QueueEntry, reason: string) {
    delete entry.retryDownload;
    delete entry.lastIndexerSearch;
    delete entry.emptyRoundIndexers;
    entry.attempt++;
    entry.attempts.push({ n: entry.attempt, startedAt: Date.now(), endedAt: null, reason, release: null, outcome: 'running' });
    if (entry.attempts.length > MAX_ATTEMPTS_KEPT) entry.attempts.shift();
    // The line names the target, so the reason of the try stays in the fields.
    const title = db.data.titles[entry.titleKey];
    const name = !title
      ? entry.titleKey
      : entry.season === null
        ? `${title.meta.title}${title.meta.year ? ` (${title.meta.year})` : ''}`
        : `${title.meta.title} S${pad(entry.season)}E${pad(entry.number!)}`;
    catalog.info('started', `Attempt ${entry.attempt} to find "${name}"`, itemFields(entry), { reason });
  }

  function endAttempt(entry: QueueEntry, outcome: Attempt['outcome'], detail?: string) {
    const attempt = entry.attempts.at(-1);
    if (attempt?.outcome !== 'running') return;
    Object.assign(attempt, { outcome, endedAt: Date.now(), ...(detail ? { detail } : {}) });
    catalog.info('attempt_ended', `Attempt ${entry.attempt} ended: ${outcome}${detail ? ` (${detail})` : ''}`, itemFields(entry), { outcome, ...(detail ? { detail } : {}) });
  }

  // The file that an imported target gave keeps the torrent of its entry, so a removal can delete that torrent later.
  function rememberDownload(entry: QueueEntry) {
    const attempt = entry.attempts.at(-1);
    if (attempt?.outcome !== 'imported' || !entry.importResult?.ok) return;
    if (!entry.clientId || !entry.transferHash) return;
    const title = db.data.titles[entry.titleKey];
    if (!title) return;
    const fileId =
      title.mediaType === 'movie'
        ? title.fileId
        : (title.episodes.find((episode) => episode.season === entry.season && episode.number === entry.number)?.fileId ?? null);
    const file = fileId ? db.data.files[fileId] : undefined;
    if (!file || file.download) return;
    file.download = { clientId: entry.clientId, hash: entry.transferHash, external: entry.release?.uploadPath ? !ownsUpload(entry) : entry.release?.external === true };
  }

  // A request for a target. It returns false when the target is already in the journey, so no second request starts.
  function request(entry: QueueEntry, reason: string) {
    if (entry.state.kind === 'blocked' || (entry.state.kind === 'paused' && entry.state.problem)) return false;
    // An entry that was made but never requested has no attempt yet.
    if (entry.attempt > 0 && isActive(entry)) return false;
    rememberSent(entry);
    rememberDownload(entry);
    if (entry.release?.uploadPath) forgetSource(entry);
    Object.assign(entry, { search: null, release: null, transferHash: null, clientId: null, source: null, importTries: 0, importResult: null, clearedAt: null, completedAt: null, manualMatch: entry.manualMatch });
    let item = ensureItem(entry);
    if (!isActiveState(item.state)) {
      const next = newTurn(item.titleKey, item.season, db.data.queueItemSeq++, Date.now());
      next.entryIds = item.entryIds;
      item = db.data.queueItems[item.id] = next;
    }
    delete item.emptySearches[entry.id];
    touchItem(item);
    startAttempt(entry, reason);
    // A target that is already queued keeps its state. The record says why the attempt started.
    if (entry.state.kind === 'queued') observe(entry, reason);
    else transition(entry, { kind: 'queued' }, reason);
    return true;
  }

  // A confirmed bad download or a target that its pack does not cover starts again from the top of the journey. The
  // caller ends the attempt first. It keeps the new attempt in the history of the target.
  function fallback(entry: QueueEntry, cause: string, detail?: string, attemptReason = `fallback: ${cause}`) {
    if (entry.state.kind === 'blocked' || (entry.state.kind === 'paused' && entry.state.problem)) return;
    Object.assign(entry, { search: null, release: null, transferHash: null, clientId: null, source: null, importTries: 0, importResult: null, replaceDestination: undefined });
    startAttempt(entry, attemptReason);
    transition(entry, { kind: 'queued' }, 'fallback', detail ?? cause);
  }

  // A new try that keeps the state of the target. The worker resolves the target through the phases of its journey.
  function retryAttempt(entry: QueueEntry, reason = 'retry') {
    endAttempt(entry, 'failed', reason);
    startAttempt(entry, reason);
  }

  function restart(entry: QueueEntry) {
    const item = ensureItem(entry);
    const sent = Object.values(item.selected).find((source) =>
      (source.status === 'accepted' || source.status === 'uncertain') && Object.hasOwn(source.matches, entry.id));
    const checkClient = sent || ['sending', 'downloading', 'importing'].includes(phaseOfEntry(entry));
    const hash = checkClient ? entry.transferHash ?? sent?.hash ?? entry.release?.infoHash : null;
    const upload = hash && entry.release?.uploadPath ? entry.release : null;
    const match = entry.manualMatch ?? (upload?.uploadPath ? {
      file: upload.uploadPath, covers: entry.season === null ? [] : [{ season: entry.season, number: entry.number! }],
    } : null);
    const previous = hash ? { hash, clientId: entry.clientId ?? sent?.clientId ?? null, match, ...(upload ? { upload } : {}) } : entry.retryDownload;
    rememberSent(entry);
    retryAttempt(entry);
    entry.retryDownload = previous ?? null;
    for (const source of Object.values(item.selected)) {
      delete source.matches[entry.id];
      if (!Object.keys(source.matches).length) {
        delete item.selected[source.hash];
        forgetUnusedSource(source.hash);
      }
    }
    forgetSource(entry);
    Object.assign(entry, {
      search: null, release: null, transferHash: null, clientId: null, importResult: null, importTries: 0,
      manualMatch: previous || entry.release ? null : entry.manualMatch, replaceDestination: undefined,
      numbering: structuredClone(db.data.titles[entry.titleKey]?.numbering ?? null), partialPack: null, continuation: null,
    });
    delete item.emptySearches[entry.id];
    if (item.state.kind !== 'queued') item.position = db.data.queueItemSeq++;
    updateItem(item, { candidate: null, clientHold: false, search: null, nextAt: null });
    transitionItem(item, { kind: 'queued' });
    resolve(entry, 'queued', 'retry');
    return item;
  }

  // The jobs of the entry go to the priority lane with it. The caller does that, because jobs know the entry only by ID.
  function setPriority(entry: QueueEntry, on: boolean) {
    if (on === (entry.priority !== null)) return;
    entry.priority = on ? db.data.prioritySeq++ : null;
    const item = itemFor(entry);
    if (item) {
      item.priority = on ? Math.min(item.priority ?? Infinity, entry.priority!) : item.entryIds.reduce<number | null>((priority, id) => {
        const other = db.data.queue[id]?.priority;
        return other == null ? priority : Math.min(priority ?? Infinity, other);
      }, null);
      touchItem(item);
    }
    touch(entry);
  }

  // The queue stops its work, and the pages show the new state. The data keeps the state after a restart.
  function setPaused(value: boolean) {
    db.data.queuePaused = value;
    persist();
    events.publish('queue.changed');
  }

  // Tells the pages that the queue changed. A title can leave the queue with no change of an entry, when its
  // first search finds no target.
  function notify() {
    events.publish('queue.changed');
  }

  return {
    ensure,
    transition,
    resolve,
    invalidate,
    enter,
    wait,
    block,
    unblock,
    pause,
    resume,
    complete,
    cancel,
    observe,
    request,
    fallback,
    retryAttempt,
    restart,
    startAttempt,
    endAttempt,
    setPriority,
    setPaused,
    notify,
    touch,
    getItem,
    itemFor,
    findItem,
    transitionItem,
    updateItem,
    holdClient,
    requeueItem,
    emptySearch,
    move,
    get: (id: string) => db.data.queue[id],
  };
}

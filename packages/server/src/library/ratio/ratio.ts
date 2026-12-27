import type { WebhookEventType } from '@ladarr/shared/enums';
import type { RatioView } from '@ladarr/shared/types';
import { db } from '../../core/db.ts';
import { log } from '../../core/log.ts';
import { emit as deliver } from '../../core/webhook.ts';
import { ClientError, clientUrl, domainOf } from '../downloads/qbittorrent.ts';
import { hasFreeSlot, usesSlot } from '../downloads/slots.ts';
import { torrentTrackers } from '../grab/torrent.ts';
import { isDownloading, matches, nextState, ratioOf, totals } from './engine.ts';
import type { ClientHandle, ClientRead, Clients, EnqueueInput, Job, RatioHold, RatioPeriod, RatioTorrent, RatioTotal } from '../../types.ts';

// The tag of a held torrent in the client.
const TAG = 'ladarr-hold';
// 1 KiB/s. A torrent with this limit still announces and uploads what it has.
const THROTTLE = 1024;
const STOPPED = new Set(['stoppedDL', 'pausedDL']);
// The totals that only changed their counters are saved one time in this period.
const SAVE_MS = 60_000;
const PUBLISH_MS = 5_000;
// The event of the end of a freeleech goes out this time before the end.
const WARNING_MS = 3_600_000;
// The longest time that one timer of Node can wait.
const MAX_TIMER_MS = 2_147_483_647;

export type RatioDeps = {
  clients: Clients;
  save: () => Promise<unknown>;
  now?: () => number;
  events?: { publish: (type: string, data?: unknown) => void };
  // Puts the delivery jobs of the events in the queue. Without it, the ratio sends no event.
  enqueue?: (input: EnqueueInput) => Job;
};

// Pause and resume of a torrent when there is no ratio.
export const noRatio = {
  pause: (handle: ClientHandle, hash: string) => handle.api.setPaused(hash, true),
  resume: (handle: ClientHandle, hash: string) => handle.api.setPaused(hash, false),
};

// The domains of a source before the client has it: the magnet link, or the saved torrent.
function sourceDomains(hash: string, magnet?: string | null) {
  try {
    const saved = db.data.torrents[hash];
    const addresses = magnet ? new URL(magnet).searchParams.getAll('tr') : saved ? torrentTrackers(Buffer.from(saved, 'base64')) : [];
    return addresses.map(domainOf).filter(Boolean);
  } catch {
    return [];
  }
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
const tagged = (tags: string) => tags.split(',').some((tag) => tag.trim() === TAG);
const keyOf = (clientId: string, hash: string) => `${clientId}:${hash}`;
const partsOf = (key: string) => key.split(':') as [string, string];
const of = (clientId: string | null, key: string) => !clientId || partsOf(key)[0] === clientId;

function addPeriod(total: RatioTotal, { domains, uploaded, downloaded }: RatioPeriod) {
  const period = total.past.find((item) => sameList(item.domains, domains));
  if (period) {
    period.uploaded += uploaded;
    period.downloaded += downloaded;
  } else if (uploaded || downloaded) total.past.push({ domains, uploaded, downloaded });
}

// Moves the bytes of the current period of a torrent to the past, with the domains that got them.
function close(total: RatioTotal) {
  addPeriod(total, {
    domains: total.domains,
    uploaded: total.uploaded - total.base.uploaded,
    downloaded: total.downloaded - total.base.downloaded - total.free,
  });
  total.base = { uploaded: total.uploaded, downloaded: total.downloaded };
  total.free = 0;
}

// The ratio of each tracker, from the reads of the clients, and the holds that it puts on torrents. It reads
// `db.data.ratio` at each step, because a restore replaces it.
export function createRatio({ clients, save, now = Date.now, events, enqueue }: RatioDeps) {
  // The last read of each client, and its time.
  const reads = new Map<string, ClientRead & { at: number }>();
  // What test mode would hold. Only in memory, because ladarr changes nothing.
  const tested = new Map<string, RatioHold>();
  // The torrents whose change failed. The log says it one time.
  const failing = new Set<string>();
  // The last work on each torrent, so two changes of one torrent do not overlap.
  const locks = new Map<string, Promise<unknown>>();
  let wasTest = false;
  // The torrents that ladarr holds for the first time, with no event yet.
  const fresh = new Set<string>();
  // What the next events tell.
  let news: { type: WebhookEventType; ruleId: string; domains: string[] }[] = [];
  // The clients that stopped to answer.
  const silent = new Set<string>();
  let dirty = false;
  let savedAt = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  let publisher: NodeJS.Timeout | undefined;
  let publishedAt = -Infinity;
  let stopped = false;
  let busy: Promise<unknown> = Promise.resolve();

  // One evaluation at a time.
  function serial<T>(work: () => Promise<T>) {
    const next = busy.then(work);
    busy = next.catch(() => {});
    return next;
  }

  function lock<T>(key: string, work: () => Promise<T>) {
    const next = (locks.get(key) ?? Promise.resolve()).then(work);
    const done: Promise<unknown> = next.catch(() => {}).then(() => void (locks.get(key) === done && locks.delete(key)));
    locks.set(key, done);
    return next;
  }

  // Tells the pages that the data changed, 5 seconds apart at least.
  function publish() {
    if (!events || stopped || publisher) return;
    const send = () => {
      publisher = undefined;
      publishedAt = performance.now();
      events.publish('ratio.changed');
    };
    const wait = publishedAt + PUBLISH_MS - performance.now();
    if (wait <= 0) return send();
    publisher = setTimeout(send, wait);
    publisher.unref();
  }

  // The clients that are on. Two clients with one address are one qBittorrent, so only the first one counts.
  function counted() {
    const byAddress = new Map<string, string>();
    for (const handle of clients.all()) {
      const address = clientUrl(handle.config)!;
      if (!byAddress.has(address)) byAddress.set(address, handle.id);
    }
    return new Map([...byAddress].map(([address, id]) => [id, address]));
  }

  // The trackers that are on a freeleech for the whole time from `since` to now.
  const freeleech = (domains: string[], since: number, at: number) =>
    Object.entries(db.data.ratio.trackers).some(([domain, { freeleech }]) => freeleech && freeleech.from <= since && at <= freeleech.until && matches({ domains: [domain] }, domains));

  // Adds one read of a client to the totals. `left` says that a torrent left the client.
  function count({ clientId, torrents }: ClientRead, since: number | undefined) {
    const data = db.data.ratio;
    const at = now();
    let changed = false;
    let left = false;
    for (const [hash, torrent] of torrents) {
      const key = keyOf(clientId, hash);
      let total = data.totals[key];
      if (!total) {
        total = data.totals[key] = { domains: [], addedOn: torrent.addedOn, removed: false, uploaded: 0, downloaded: 0, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] };
        changed = true;
        // An imported total has no added time. The client gives it at the first read.
      } else if ((total.addedOn && torrent.addedOn !== total.addedOn) || torrent.uploaded < total.uploaded || torrent.downloaded < total.downloaded) {
        // The client has this torrent again, from zero.
        close(total);
        Object.assign(total, { uploaded: 0, downloaded: 0, base: { uploaded: 0, downloaded: 0 } });
        changed = true;
      }
      const domains = [...torrent.domains].sort();
      if (!sameList(total.domains, domains)) {
        if (total.domains.length) close(total);
        total.domains = domains;
        changed = true;
      }
      if (torrent.uploaded !== total.uploaded || torrent.downloaded !== total.downloaded || total.removed) changed = true;
      if (since !== undefined && freeleech(domains, since, at)) total.free += torrent.downloaded - total.downloaded;
      Object.assign(total, { addedOn: torrent.addedOn, uploaded: torrent.uploaded, downloaded: torrent.downloaded, removed: false });
    }
    for (const [key, total] of Object.entries(data.totals)) {
      const [id, hash] = partsOf(key);
      if (total.removed || id !== clientId || torrents.has(hash)) continue;
      close(total);
      total.removed = true;
      left = changed = true;
    }
    if (changed) dirty = true;
    return { changed, left };
  }

  // One event of the ratio. With no rule, the tracker is its first domain. An error here must never stop an action.
  function emit(type: WebhookEventType, ruleId?: string, domains: string[] = []) {
    if (!enqueue) return;
    try {
      const rule = db.data.ratio.rules.find((item) => item.id === ruleId);
      const name = rule?.name ?? domains[0];
      let tracker: { name: string; ratio: number | null } | undefined;
      if (name !== undefined) {
        const { uploaded, downloaded } = totals(rule ?? { domains: [name] }, db.data.ratio);
        const ratio = ratioOf(uploaded, downloaded);
        tracker = { name, ratio: Number.isFinite(ratio) ? ratio : null };
      }
      deliver({ enqueue, now }, type, { tracker });
    } catch (error) {
      log.error('could not make an event of the ratio', { error });
    }
  }

  // Sends the events of the last changes, one for each type and rule.
  function announce() {
    const groups = new Map(news.map((item) => [`${item.type}:${item.ruleId}`, item]));
    news = [];
    for (const { type, ruleId, domains } of groups.values()) emit(type, ruleId, domains);
  }

  // Ends each freeleech whose time is over, tells the ones that end soon, and sets the state of each enabled rule. True when something changed.
  function update() {
    const data = db.data.ratio;
    let changed = false;
    for (const [domain, tracker] of Object.entries(data.trackers)) {
      const { freeleech } = tracker;
      if (!freeleech) continue;
      if (freeleech.until <= now()) {
        tracker.freeleech = null;
        changed = true;
      } else if (!freeleech.warned && freeleech.until - now() <= WARNING_MS) {
        freeleech.warned = true;
        changed = true;
        emit('freeleech_ending', data.rules.find((rule) => matches(rule, [domain]))?.id, [domain]);
      }
    }
    for (const rule of data.rules) {
      // A paused rule keeps its state.
      if (!rule.enabled) continue;
      const { uploaded, downloaded } = totals(rule, data);
      const state = nextState(rule.state, ratioOf(uploaded, downloaded), rule);
      if (state === rule.state) continue;
      rule.state = state;
      changed = true;
    }
    return changed;
  }

  // The rule that holds a torrent of these domains. A freeleech on one of them has priority.
  function heldBy(domains: string[]) {
    const at = now();
    const free = Object.entries(db.data.ratio.trackers).some(([domain, { freeleech }]) => freeleech && freeleech.from <= at && at < freeleech.until && matches({ domains: [domain] }, domains));
    return free ? undefined : db.data.ratio.rules.find((rule) => rule.enabled && rule.state === 'held' && matches(rule, domains));
  }

  // The domains of each release that the queue asked about, so a wait does not decode the torrent at each check.
  const sources = new WeakMap<object, string[]>();

  // The name of the rule that makes the add of a source wait. It works from the saved state, with no read. In test
  // mode, the add only goes to the log.
  function gate(release: object, hash: string, magnet?: string | null) {
    let domains = sources.get(release);
    if (!domains) sources.set(release, (domains = sourceDomains(hash, magnet)));
    const rule = heldBy(domains);
    if (!rule || !db.data.ratio.testMode) return rule?.name;
    log.info('ratio would make a download wait', { hash, rule: rule.name });
  }

  // The hold that starts now on a torrent. A torrent that does not download stays as it is.
  function holdOf(torrent: RatioTorrent): RatioHold | undefined {
    const rule = isDownloading(torrent) ? heldBy(torrent.domains) : undefined;
    return rule && { ruleId: rule.id, name: torrent.name, action: rule.action, dlLimit: torrent.dlLimit, at: now(), userPaused: false, recovered: false };
  }

  // Removes the records of the torrents that left a client that answered.
  function forget() {
    let changed = false;
    for (const key of Object.keys(db.data.ratio.held)) {
      const [clientId, hash] = partsOf(key);
      if (reads.get(clientId)?.torrents.has(hash) !== false) continue;
      delete db.data.ratio.held[key];
      changed = true;
    }
    return changed;
  }

  // Test mode: reports what the rules hold and release, and changes nothing in the client.
  function report(on: Map<string, string>) {
    for (const [key, record] of tested) {
      const [clientId, hash] = partsOf(key);
      const torrent = reads.get(clientId)?.torrents.get(hash);
      // A client that did not answer since its change of address keeps its holds until it does.
      if (!torrent) {
        if (!on.has(clientId) || reads.has(clientId)) tested.delete(key);
      } else if (!heldBy(torrent.domains)) {
        tested.delete(key);
        log.info('ratio would release a torrent', { clientId, hash, name: record.name });
      }
    }
    for (const [clientId, { torrents }] of reads) {
      for (const [hash, torrent] of torrents) {
        const key = keyOf(clientId, hash);
        const hold = tested.has(key) ? undefined : holdOf(torrent);
        if (!hold) continue;
        tested.set(key, hold);
        log.info('ratio would hold a torrent', { clientId, hash, name: hold.name, rule: ruleName(hold.ruleId), action: hold.action });
      }
    }
  }

  const ruleName = (id: string) => db.data.ratio.rules.find((rule) => rule.id === id)?.name;

  // A tagged torrent with no record. It takes the record of a deleted client, which has the old limit. With none, the
  // record is a recovered one. Returns the key when the record is new.
  async function recover(handle: ClientHandle, hash: string, torrent: RatioTorrent) {
    const current = await handle.api.holdState(hash).catch(() => null);
    if (!current || !tagged(current.tags)) return;
    const held = db.data.ratio.held;
    const key = keyOf(handle.id, hash);
    const own = new Set(db.data.downloadClients.map((client) => client.id));
    const old = Object.keys(held).find((other) => partsOf(other)[1] === hash && !own.has(partsOf(other)[0]));
    if (old) {
      held[key] = held[old]!;
      delete held[old];
      return;
    }
    const rule = heldBy(torrent.domains);
    held[key] = { ruleId: rule?.id ?? '', name: torrent.name, action: STOPPED.has(current.state) ? 'stop' : 'throttle', dlLimit: -1, at: now(), userPaused: false, recovered: true };
    log.info('ratio recovered a torrent', { clientId: handle.id, hash, name: torrent.name });
    return key;
  }

  // Makes the records of the new holds. Returns their keys, because a failed save takes them back.
  async function plan() {
    const held = db.data.ratio.held;
    const added: string[] = [];
    for (const [clientId, { torrents }] of reads) {
      const handle = clients.get(clientId);
      if (!handle) continue;
      for (const [hash, torrent] of torrents) {
        const key = keyOf(clientId, hash);
        if (held[key]) continue;
        if (tagged(torrent.tags)) {
          if (await recover(handle, hash, torrent)) added.push(key);
          continue;
        }
        const hold = holdOf(torrent);
        if (!hold) continue;
        held[key] = hold;
        added.push(key);
        fresh.add(key);
      }
    }
    return added;
  }

  // Applies the part of a hold that the client does not have.
  async function apply(handle: ClientHandle, hash: string, record: RatioHold, torrent: RatioTorrent) {
    const missing = (state: { dlLimit: number; state: string }) => (record.action === 'throttle' ? state.dlLimit !== THROTTLE : !STOPPED.has(state.state));
    // The last read shows what is missing. The client is asked again before a change.
    if (torrent.progress >= 1 || (!missing(torrent) && tagged(torrent.tags))) return false;
    const current = await handle.api.holdState(hash);
    // The rules can change while the client answers.
    if (!current || current.progress >= 1 || !heldBy(torrent.domains)) return false;
    let changed = false;
    if (missing(current)) {
      if (record.action === 'throttle') {
        // A limit that the user set during the hold is the one that the release gives back.
        if (current.dlLimit !== record.dlLimit) {
          record.dlLimit = current.dlLimit;
          changed = true;
          await save();
        }
        await handle.api.setDownloadLimit(hash, THROTTLE);
      } else await handle.api.setPaused(hash, true);
      log.info('ratio held a torrent', { clientId: handle.id, hash, name: record.name, rule: ruleName(record.ruleId), action: record.action });
    }
    if (!tagged(current.tags)) await handle.api.addTag(hash, TAG);
    if (fresh.delete(keyOf(handle.id, hash))) news.push({ type: 'ratio_held', ruleId: record.ruleId, domains: torrent.domains });
    return changed;
  }

  const domainsOf = (clientId: string, hash: string) => reads.get(clientId)?.torrents.get(hash)?.domains ?? [];

  // Undoes a hold, and deletes its record when all calls are done.
  async function release(handle: ClientHandle, hash: string, record: RatioHold) {
    const current = await handle.api.holdState(hash);
    if (current) {
      // A limit that the user set during the hold stays.
      if (current.dlLimit === THROTTLE) await handle.api.setDownloadLimit(hash, record.dlLimit);
      if (record.action === 'stop' && !record.userPaused) await handle.api.setPaused(hash, false);
      if (tagged(current.tags)) await handle.api.removeTag(hash, TAG);
    }
    delete db.data.ratio.held[keyOf(handle.id, hash)];
    fresh.delete(keyOf(handle.id, hash));
    log.info('ratio released a torrent', { clientId: handle.id, hash, name: record.name });
    // A record with no hold in the client releases nothing.
    if (current && (tagged(current.tags) || current.dlLimit === THROTTLE)) news.push({ type: 'ratio_released', ruleId: record.ruleId, domains: domainsOf(handle.id, hash) });
  }

  // Runs one change of a torrent. A failed change keeps the record, and a later evaluation tries again. A client that
  // does not answer goes to `down`, so the other torrents do not wait for it.
  async function change(key: string, down: Set<string>, work: (handle: ClientHandle, hash: string, record: RatioHold) => Promise<boolean | void>) {
    const [clientId, hash] = partsOf(key);
    const handle = clients.get(clientId);
    if (!handle || down.has(clientId)) return false;
    return lock(key, async () => {
      const record = db.data.ratio.held[key];
      if (!record) return false;
      try {
        const changed = await work(handle, hash, record);
        failing.delete(key);
        return Boolean(changed);
      } catch (error) {
        if (error instanceof ClientError && error.code === 'unreachable') down.add(clientId);
        if (!failing.has(key)) {
          log.warn('ratio could not change a torrent', { clientId, hash, name: record.name, error: String(error) });
          news.push({ type: 'ratio_error', ruleId: record.ruleId, domains: domainsOf(clientId, hash) });
        }
        failing.add(key);
        return false;
      }
    });
  }

  // Compares each record with the client. True when a record changed.
  async function act() {
    let changed = false;
    // A client that does not answer gets no change.
    const down = new Set(silent);
    for (const key of Object.keys(db.data.ratio.held)) {
      const [clientId, hash] = partsOf(key);
      const torrent = reads.get(clientId)?.torrents.get(hash);
      if (!torrent) continue;
      const done = await change(key, down, async (handle, _hash, record) => {
        // Test mode can start while an action waits.
        if (db.data.ratio.testMode) return false;
        if (heldBy(torrent.domains)) return apply(handle, hash, record, torrent);
        // A stopped download of the queue takes a slot again at its start, so it waits while the client has none free.
        if (record.action === 'stop' && !record.userPaused && usesSlot(clientId, hash) && !hasFreeSlot(clients, clientId, new Set())) return false;
        await release(handle, hash, record);
        return true;
      });
      changed = done || changed;
    }
    announce();
    return changed;
  }

  // The end of a freeleech changes the holds also when no client answers.
  function arm() {
    clearTimeout(timer);
    // A freeleech with no event yet wakes one time before its end.
    const ends = Object.values(db.data.ratio.trackers).flatMap(({ freeleech }) => (freeleech ? [freeleech.warned ? freeleech.until : freeleech.until - WARNING_MS] : []));
    if (stopped || !ends.length) return;
    timer = setTimeout(
      () => void evaluate().catch((error) => log.error('ratio evaluation failed', { error })),
      Math.min(Math.max(Math.min(...ends) - now(), 0), MAX_TIMER_MS),
    );
    timer.unref();
  }

  // `urgent` is a change that is saved at once.
  async function write(urgent: boolean) {
    if (!urgent && (!dirty || now() - savedAt < SAVE_MS)) return;
    dirty = true;
    await save();
    dirty = false;
    savedAt = now();
  }

  async function settle(urgent: boolean) {
    const data = db.data.ratio;
    let changed = update() || urgent;
    const on = counted();
    for (const [id, read] of reads) if (on.get(id) !== read.address) reads.delete(id);
    changed = forget() || changed;
    let added: string[] = [];
    if (data.testMode) {
      // Test mode starts from what is really held, so it does not report it as new.
      if (!wasTest) {
        tested.clear();
        for (const [key, record] of Object.entries(data.held)) tested.set(key, { ...record });
      }
      report(on);
    } else {
      tested.clear();
      added = await plan();
    }
    wasTest = data.testMode;
    arm();
    try {
      // A hold is saved before the client changes.
      await write(changed || added.length > 0);
    } catch (error) {
      for (const key of added) {
        delete data.held[key];
        fresh.delete(key);
      }
      throw error;
    }
    if (!data.testMode && (await act())) {
      changed = true;
      await write(true);
    }
    return changed || added.length > 0;
  }

  // Evaluates from the last reads, after a change of the rules, of the trackers, or of test mode.
  const evaluate = () =>
    serial(async () => {
      await settle(false);
      publish();
    });

  // Releases the torrents of one client, or of all clients, and then makes the change. No evaluation runs in between.
  // A client that does not answer keeps its records.
  const suspend = (clientId: string | null, apply: () => Promise<unknown>) =>
    serial(async () => {
      let released = false;
      const down = new Set<string>();
      for (const key of Object.keys(db.data.ratio.held)) {
        if (!of(clientId, key)) continue;
        const done = await change(key, down, async (handle, hash, record) => {
          await release(handle, hash, record);
          return true;
        });
        released = done || released;
      }
      if (released) await save().catch((error) => log.error('could not save the database', { error }));
      announce();
      for (const id of silent) if (!clientId || id === clientId) silent.delete(id);
      for (const id of reads.keys()) if (!clientId || id === clientId) reads.delete(id);
      for (const key of tested.keys()) if (of(clientId, key)) tested.delete(key);
      await apply();
      publish();
    });

  // A pause or a resume that the user asks for in ladarr. A torrent that the ratio stopped starts at its release.
  function user(handle: ClientHandle, hash: string, paused: boolean) {
    const key = keyOf(handle.id, hash);
    return lock(key, async () => {
      const record = db.data.ratio.held[key];
      if (record) {
        record.userPaused = paused;
        await save().catch((error) => log.error('could not save the database', { error }));
      }
      if (paused || record?.action !== 'stop') await handle.api.setPaused(hash, paused);
    });
  }

  const held = () => (db.data.ratio.testMode ? Object.fromEntries(tested) : db.data.ratio.held);

  // What a list of domains reaches: the torrents that are in the clients now, and the bytes of all torrents.
  function preview(domains: string[]) {
    let count = 0;
    for (const { torrents } of reads.values()) for (const torrent of torrents.values()) if (matches({ domains }, torrent.domains)) count++;
    return { torrents: count, ...totals({ domains }, db.data.ratio) };
  }

  const windowOf = (freeleech: { from: number; until: number } | null | undefined) => (freeleech ? { from: freeleech.from, until: freeleech.until } : null);

  function view(): RatioView {
    const data = db.data.ratio;
    const announced = new Set([...reads.values()].flatMap(({ torrents }) => [...torrents.values()].flatMap((torrent) => torrent.domains)));
    const own = new Set(db.data.downloadClients.map((client) => client.id));
    const gone = new Map<string, number>();
    for (const key of Object.keys(data.totals)) {
      const [clientId] = partsOf(key);
      if (!own.has(clientId)) gone.set(clientId, (gone.get(clientId) ?? 0) + 1);
    }
    return {
      testMode: data.testMode,
      rules: data.rules.map((rule) => ({ ...rule, ...preview(rule.domains) })),
      // A domain with a saved quota has a row too, with no torrents, so its quota does not hide.
      trackers: [...new Set([...announced, ...Object.keys(data.trackers).filter((domain) => data.trackers[domain]!.purchases.length || data.trackers[domain]!.freeleech)])].sort().map((domain) => ({
        domain,
        ruleId: data.rules.find((rule) => matches(rule, [domain]))?.id ?? null,
        ...preview([domain]),
        purchases: data.trackers[domain]?.purchases ?? [],
        freeleech: windowOf(data.trackers[domain]?.freeleech),
      })),
      held: Object.entries(held()).map(([key, { ruleId, name, at, recovered }]) => {
        const [clientId, hash] = partsOf(key);
        return { clientId, hash, ruleId, name, progress: reads.get(clientId)?.torrents.get(hash)?.progress ?? null, at, recovered };
      }),
      clients: db.data.downloadClients.filter((client) => client.enabled).map(({ id }) => ({ id, readAt: reads.get(id)?.at ?? null })),
      history: [...gone].map(([clientId, torrents]) => ({ clientId, torrents })),
    };
  }

  // Moves the totals of a deleted client to the client that has its torrents now. A torrent of both keeps the counters
  // of the new client, and gets the past of the old one.
  function move(from: string, to: string) {
    const data = db.data.ratio;
    for (const [key, old] of Object.entries(data.totals)) {
      const [clientId, hash] = partsOf(key);
      if (clientId !== from) continue;
      const total = data.totals[keyOf(to, hash)];
      delete data.totals[key];
      if (!total) {
        data.totals[keyOf(to, hash)] = old;
        continue;
      }
      if ((total.addedOn && old.addedOn && total.addedOn !== old.addedOn) || total.uploaded < old.uploaded || total.downloaded < old.downloaded) {
        // Two lives of the torrent: all bytes of the old one count.
        close(old);
      } else {
        // One life: the new counters have the bytes of the old ones.
        total.base = { uploaded: Math.max(total.base.uploaded, old.base.uploaded), downloaded: Math.max(total.base.downloaded, old.base.downloaded) };
        total.free = Math.min(total.free + old.free, total.downloaded - total.base.downloaded);
      }
      for (const period of old.past) addPeriod(total, period);
    }
  }

  return {
    evaluate,
    gate,
    heldBy,
    held,
    view,
    preview,
    move,
    suspend,
    pause: (handle: ClientHandle, hash: string) => user(handle, hash, true),
    resume: (handle: ClientHandle, hash: string) => user(handle, hash, false),
    // The reads of one cycle of the watch.
    read: (list: ClientRead[], failed: string[] = []) =>
      serial(async () => {
        const on = counted();
        // A client that stops to answer is an event, and so is its next answer.
        for (const id of failed) {
          if (!on.has(id) || silent.has(id)) continue;
          silent.add(id);
          emit('ratio_error');
        }
        for (const { clientId } of list) if (silent.delete(clientId)) emit('ratio_error');
        let moved = false;
        let left = false;
        for (const read of list) {
          if (on.get(read.clientId) !== read.address) continue;
          const last = reads.get(read.clientId);
          const result = count(read, last?.address === read.address ? last.at : undefined);
          moved ||= result.changed;
          left ||= result.left;
          reads.set(read.clientId, { ...read, at: now() });
        }
        if ((await settle(left)) || moved) publish();
      }),
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(publisher);
    },
    // Forgets the reads, after a reset of the data.
    reset() {
      clearTimeout(timer);
      reads.clear();
      tested.clear();
      failing.clear();
      fresh.clear();
      silent.clear();
      news = [];
      wasTest = false;
      dirty = false;
      savedAt = -Infinity;
    },
  };
}

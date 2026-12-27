import { db } from '../../core/db.ts';
import { log } from '../../core/log.ts';
import { clientUrl } from '../downloads/qbittorrent.ts';
import { isDownloading, matches, nextState, ratioOf, totals } from './engine.ts';
import type { ClientRead, Clients, RatioHold, RatioTorrent, RatioTotal } from '../../types.ts';

// The totals that only changed their counters are saved one time in this period.
const SAVE_MS = 60_000;
// The longest time that one timer of Node can wait.
const MAX_TIMER_MS = 2_147_483_647;

export type RatioDeps = { clients: Clients; save: () => Promise<unknown>; now?: () => number };

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, i) => value === b[i]);

// Moves the bytes of the current period of a torrent to the past, with the domains that got them.
function close(total: RatioTotal) {
  const uploaded = total.uploaded - total.base.uploaded;
  const downloaded = total.downloaded - total.base.downloaded - total.free;
  const period = total.past.find((item) => sameList(item.domains, total.domains));
  if (period) {
    period.uploaded += uploaded;
    period.downloaded += downloaded;
  } else if (uploaded || downloaded) total.past.push({ domains: total.domains, uploaded, downloaded });
  total.base = { uploaded: total.uploaded, downloaded: total.downloaded };
  total.free = 0;
}

// The ratio of each tracker, from the reads of the clients. It reads `db.data.ratio` at each step, because a restore
// replaces it.
export function createRatio({ clients, save, now = Date.now }: RatioDeps) {
  // The last read of each client, and its time.
  const reads = new Map<string, ClientRead & { at: number }>();
  // What test mode would hold. Only in memory, because ladarr changes nothing.
  const tested = new Map<string, RatioHold>();
  let dirty = false;
  let savedAt = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let busy: Promise<unknown> = Promise.resolve();

  // One evaluation at a time.
  function serial(work: () => Promise<void>) {
    const next = busy.then(work);
    busy = next.catch(() => {});
    return next;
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

  // Adds one read of a client to the totals. True when a torrent left the client.
  function count({ clientId, torrents }: ClientRead, since: number | undefined) {
    const data = db.data.ratio;
    const at = now();
    for (const [hash, torrent] of torrents) {
      const key = `${clientId}:${hash}`;
      let total = data.totals[key];
      if (!total) {
        total = data.totals[key] = { domains: [], addedOn: torrent.addedOn, removed: false, uploaded: 0, downloaded: 0, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] };
        dirty = true;
      } else if (torrent.addedOn !== total.addedOn || torrent.uploaded < total.uploaded || torrent.downloaded < total.downloaded) {
        // The client has this torrent again, from zero.
        close(total);
        Object.assign(total, { addedOn: torrent.addedOn, uploaded: 0, downloaded: 0, base: { uploaded: 0, downloaded: 0 } });
        dirty = true;
      }
      const domains = [...torrent.domains].sort();
      if (!sameList(total.domains, domains)) {
        if (total.domains.length) close(total);
        total.domains = domains;
        dirty = true;
      }
      if (torrent.uploaded !== total.uploaded || torrent.downloaded !== total.downloaded || total.removed) dirty = true;
      if (since !== undefined && freeleech(domains, since, at)) total.free += torrent.downloaded - total.downloaded;
      Object.assign(total, { uploaded: torrent.uploaded, downloaded: torrent.downloaded, removed: false });
    }
    let left = false;
    for (const [key, total] of Object.entries(data.totals)) {
      if (total.removed || !key.startsWith(`${clientId}:`) || torrents.has(key.slice(clientId.length + 1))) continue;
      close(total);
      total.removed = true;
      left = dirty = true;
    }
    return left;
  }

  // Ends each freeleech whose time is over, and sets the state of each enabled rule. True when something changed.
  function update() {
    const data = db.data.ratio;
    let changed = false;
    for (const tracker of Object.values(data.trackers)) {
      if (!tracker.freeleech || tracker.freeleech.until > now()) continue;
      tracker.freeleech = null;
      changed = true;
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

  // Reports what the rules hold and release, and changes nothing in the client.
  function report(on: Map<string, string>) {
    for (const [key, record] of tested) {
      const [clientId, hash] = key.split(':') as [string, string];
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
      for (const [hash, torrent] of torrents) hold(clientId, hash, torrent);
    }
  }

  function hold(clientId: string, hash: string, torrent: RatioTorrent) {
    const key = `${clientId}:${hash}`;
    const rule = !tested.has(key) && isDownloading(torrent) ? heldBy(torrent.domains) : undefined;
    if (!rule) return;
    tested.set(key, { ruleId: rule.id, name: torrent.name, action: rule.action, dlLimit: torrent.dlLimit, at: now(), userPaused: false, recovered: false });
    log.info('ratio would hold a torrent', { clientId, hash, name: torrent.name, rule: rule.name, action: rule.action });
  }

  // The end of a freeleech changes the holds also when no client answers.
  function arm() {
    clearTimeout(timer);
    const ends = Object.values(db.data.ratio.trackers).flatMap((tracker) => (tracker.freeleech ? [tracker.freeleech.until] : []));
    if (stopped || !ends.length) return;
    timer = setTimeout(
      () => void evaluate().catch((error) => log.error('ratio evaluation failed', { error })),
      Math.min(Math.max(Math.min(...ends) - now(), 0), MAX_TIMER_MS),
    );
    timer.unref();
  }

  // `urgent` is a change that is saved at once.
  async function settle(urgent: boolean) {
    const changed = update() || urgent;
    const on = counted();
    for (const [id, read] of reads) if (on.get(id) !== read.address) reads.delete(id);
    if (db.data.ratio.testMode) report(on);
    arm();
    if (!changed && (!dirty || now() - savedAt < SAVE_MS)) return;
    dirty = true;
    await save();
    dirty = false;
    savedAt = now();
  }

  // Evaluates from the last reads, after a change of the rules, of the trackers, or of test mode.
  const evaluate = () => serial(() => settle(false));

  return {
    evaluate,
    heldBy,
    // The reads of one cycle of the watch.
    read: (list: ClientRead[]) =>
      serial(async () => {
        const on = counted();
        let left = false;
        for (const read of list) {
          if (on.get(read.clientId) !== read.address) continue;
          const last = reads.get(read.clientId);
          left = count(read, last?.address === read.address ? last.at : undefined) || left;
          reads.set(read.clientId, { ...read, at: now() });
        }
        await settle(left);
      }),
    held: () => (db.data.ratio.testMode ? Object.fromEntries(tested) : db.data.ratio.held),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    // Forgets the reads, after a reset of the data.
    reset() {
      clearTimeout(timer);
      reads.clear();
      tested.clear();
      dirty = false;
      savedAt = -Infinity;
    },
  };
}

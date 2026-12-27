import { db } from '../core/db.ts';
import { backoffMs, JobError } from '../core/jobs.ts';
import { withTitleLock } from '../core/title-lock.ts';
import { bannedKey } from '../helpers/banned.ts';
import { getItem, itemFor } from '../library/downloads/queue.ts';
import * as steps from '../library/downloads/steps.ts';
import { canSubmit, createGrabber, reasonOf, sendPhase, sendTargets } from '../library/grab/grab.ts';
import { hasFreeSlot } from '../library/downloads/slots.ts';
import { uploadHash } from '../library/downloads/upload.ts';
import type { GrabberDeps, Handler, Job, QueueEntry } from '../types.ts';

const MAX_ATTEMPTS = 8;

// A send works on the target that waits for a slot, and on the target that a failed try sent already.
const sendable = (entry: QueueEntry) => Boolean(entry.release) && ['waiting_slot', 'sending'].includes(entry.state.kind);

export function queueSendHandler(deps: GrabberDeps): Handler {
  const { queue, clients, ratio } = deps;
  const { sendUpload, submit } = createGrabber(deps);
  const selectedOf = (job: { payload: unknown }) => {
    const { itemId, hash, entryIds = [], uploadHash: upload } = job.payload as { itemId?: string; hash?: string; entryIds?: string[]; uploadHash?: string };
    if (upload) return;
    const leader = entryIds.map((id) => queue.get(id)).find((entry) => entry && sendPhase(entry));
    const item = itemId ? getItem(itemId) : leader && itemFor(leader);
    const key = hash ?? leader?.transferHash;
    const torrent = key && item?.selected[key];
    if (!item || !torrent || !canSubmit(item, torrent)) return;
    const entries = sendTargets(item, torrent);
    if (entries.length) return { item, torrent, entries };
  };
  const entriesOf = (job: { payload: unknown }) => {
    const { uploadHash: hash } = job.payload as { uploadHash?: string };
    return hash ? Object.values(db.data.queue).filter((entry) => uploadHash(entry) === hash && sendable(entry)) : [];
  };

  // A send that fails stops its target after the last try. Before that, the log says when the next try starts.
  const failed = (entry: QueueEntry, job: Job, reason: { code: string }, final: boolean) => {
    if (final) return queue.block(entry, reason, 'send failed');
    queue.observe(entry, 'send will be tried again', reason.code);
    steps.write(entry, steps.retry(`The send did not complete: ${steps.problemOf(reason.code)}.`, 'send', { attempt: job.attempts, maxAttempts: MAX_ATTEMPTS, retryInMs: backoffMs(job.attempts) }));
  };
  // A job that cannot start says what it waits for.
  const ready = (entries: QueueEntry[], client: ReturnType<typeof clients.next>, sending: boolean, own: ReadonlySet<string>) => {
    if (!client) steps.writeAll(entries, steps.wait.noClient());
    else if (!sending && !hasFreeSlot(clients, client.id, own)) steps.writeAll(entries, steps.wait.noSlot(client.config.name));
    else return true;
    return false;
  };
  // A held tracker keeps the job waiting, so the wait uses no attempt.
  const held = (entries: QueueEntry[], release: object, hash: string, magnet?: string | null) => {
    const rule = ratio?.gate(release, hash, magnet);
    if (rule) steps.writeAll(entries, steps.wait.ratio(rule));
    return Boolean(rule);
  };

  return {
    concurrency: 2,
    maxAttempts: MAX_ATTEMPTS,
    canStart: (job) => {
      const selected = selectedOf(job);
      if (selected) {
        const { torrent, entries } = selected;
        const client = torrent.status === 'uncertain' && torrent.clientId ? clients.get(torrent.clientId) : clients.next();
        if (!ready(entries, client, torrent.status === 'uncertain', new Set(entries.map(({ id }) => id)))) return false;
        // An uncertain send runs, because the client can have the torrent already. It asks again before a new add.
        if (torrent.status === 'uncertain') return true;
        return !held(entries, torrent.release, torrent.hash, torrent.source && 'magnet' in torrent.source ? torrent.source.magnet : null);
      }
      const entries = entriesOf(job);
      const own = new Set(entries.map((entry) => entry.id));
      const leader = entries[0];
      if (!leader) return true;
      // An upload of a banned title waits. A send that started runs, because the client can have the torrent.
      if (leader.state.kind === 'waiting_slot' && bannedKey(leader.titleKey)) return false;
      const client = clients.get(leader.clientId) ?? clients.next();
      if (!ready(entries, client, leader.state.kind === 'sending', own)) return false;
      if (leader.state.kind === 'sending') return true;
      const hash = uploadHash(leader)!;
      return !held(entries, leader.release!, hash, db.data.torrents[hash] ? null : leader.release!.magnet);
    },
    run: async (job, { signal }) => {
      const prepared = selectedOf(job);
      if (prepared) {
        await withTitleLock(`send:${prepared.torrent.hash}`, async () => {
          signal.throwIfAborted();
          const selected = selectedOf(job);
          if (!selected || selected.torrent.hash !== prepared.torrent.hash) return;
          const { item, torrent } = selected;
          try {
            await submit(item, torrent, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            if (getItem(item.id) !== item || item.selected[torrent.hash] !== torrent || !canSubmit(item, torrent)) return;
            const entries = sendTargets(item, torrent);
            if (!entries.length) return;
            const reason = reasonOf(error);
            const kind = error instanceof JobError ? error.kind : 'outage';
            const final = kind === 'invalid_input' || job.attempts >= MAX_ATTEMPTS;
            for (const entry of entries) failed(entry, job, reason, final);
            if (final) queue.transitionItem(item, { kind: 'blocked', at: 'fetching', problem: reason });
            throw error;
          }
        });
        return;
      }
      const run = async () => {
        signal.throwIfAborted();
        const entries = entriesOf(job);
        if (!entries.length) return;
        const releases = new Map(entries.map((entry) => [entry, entry.release]));
        try {
          await sendUpload(entries, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          const reason = reasonOf(error);
          const kind = error instanceof JobError ? error.kind : 'outage';
          for (const entry of entries) {
            if (db.data.queue[entry.id] !== entry || releases.get(entry) !== entry.release || !sendable(entry)) continue;
            failed(entry, job, reason, kind === 'invalid_input' || job.attempts >= MAX_ATTEMPTS);
          }
          throw error;
        }
      };
      const leader = entriesOf(job)[0];
      if (!leader) return;
      await withTitleLock(`send:${uploadHash(leader)}`, () => withTitleLock(leader.titleKey, run));
    },
  };
}

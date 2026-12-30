import type { WebhookTestResult } from '@ladarr/shared/types';
import { randomUUID } from 'node:crypto';
import type { MediaType, WebhookEventType } from '@ladarr/shared/enums';
import { db } from './db.ts';
import { endOfDay } from './dates.ts';
import { bannedKey } from '../helpers/banned.ts';
import { outboundFetch } from './http.ts';
import { log } from './log.ts';
import { eventsOf, PUSH } from './push.ts';
import type { QueueState } from '@ladarr/shared/queue';
import { reasonInfo } from './reasons.ts';
import { autoUpgrading, isActive } from '../library/downloads/queue.ts';
import type { DeliveryPayload, EventType, PushPayload, QueueEntry, StateHook, WebhookDeps, WebhookEvent } from '../types.ts';

// Raise this number when a receiver must change to read the body of an event.
export const EVENT_SCHEMA_VERSION = 1;

export const DELIVER = 'webhook.deliver';
const TIMEOUT_MS = 10_000;
// With the backoff of the job engine, ten attempts cover an outage of about 36 minutes.
export const MAX_ATTEMPTS = 10;
// A long outage must not make an unlimited backlog.
const MAX_PENDING = 1_000;

export const newEvent = (type: EventType, now: number, fields: Partial<Pick<WebhookEvent, 'title' | 'episode' | 'reason' | 'problem' | 'tracker'>> = {}): WebhookEvent => ({
  schemaVersion: EVENT_SCHEMA_VERSION,
  id: randomUUID(),
  type,
  timestamp: new Date(now).toISOString(),
  title: null,
  episode: null,
  reason: null,
  problem: null,
  ...fields,
});

// One try. It follows no redirect, so the body goes only to the address that the user saved.
export async function send(url: string, event: WebhookEvent, { signal, timeoutMs = TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WebhookTestResult> {
  try {
    const res = await outboundFetch('Webhook', fetch, { path: '[hidden]', query: false })(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', 'user-agent': 'ladarr', 'x-ladarr-event-id': event.id, 'x-ladarr-event-type': event.type },
      body: JSON.stringify(event),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    await res.body?.cancel();
    return res.ok ? { ok: true } : { ok: false, code: 'rejected', status: res.status };
  } catch {
    // The error can hold the address, so it goes no further.
    return { ok: false, code: 'unreachable', status: null };
  }
}

// Makes one event and puts it in a durable delivery job for each webhook of its type, and for each subscription of Web
// Push that selected the type. Nothing here waits for the network.
// A subscription that selected a type of `unless` gets no push of this type: the other one covers it.
// `push` has the fields of the push. With null, no push goes out.
export function emit({ enqueue, now = Date.now }: WebhookDeps, type: WebhookEventType, fields: Parameters<typeof newEvent>[2], unless: WebhookEventType[] = [], push: typeof fields | null = fields) {
  const targets = db.data.webhooks.filter((webhook) => webhook.type === type);
  const subscriptions = db.data.push.subscriptions.filter((subscription) => {
    const events = eventsOf(subscription);
    return push && events.includes(type) && !unless.some((other) => events.includes(other));
  });
  if (!targets.length && !subscriptions.length) return;
  // shortcut: this counts all jobs for each event. Fine for thousands of jobs, so keep a counter if it is not.
  let pending = Object.values(db.data.jobs).filter((job) => (job.type === DELIVER || job.type === PUSH) && job.state !== 'failed').length;
  const event = newEvent(type, now(), fields);
  const deliveries = [
    ...targets.map((target) => ({ type: DELIVER, payload: { webhookId: target.id, event } satisfies DeliveryPayload })),
    ...subscriptions.map(({ endpoint }) => ({ type: PUSH, payload: { endpoint, event: { ...event, ...push } } satisfies PushPayload })),
  ];
  for (const delivery of deliveries) {
    if (pending >= MAX_PENDING) return void log.warn('webhook backlog is full, so an event is dropped', { eventType: type });
    enqueue(delivery);
    pending++;
  }
}

// The events of the queue and of the watch.
export function createWebhooks(deps: WebhookDeps) {
  // The title and the episode of a target, for an event. Nothing for a banned title.
  function targetOf(entry: QueueEntry) {
    if (bannedKey(entry.titleKey)) return;
    const title = db.data.titles[entry.titleKey];
    const [mediaType, tmdbId] = entry.titleKey.split(':') as [MediaType, string];
    const episode = title?.episodes.find((e) => e.season === entry.season && e.number === entry.number);
    const fields = {
      title: { key: entry.titleKey, mediaType, name: title?.meta.title ?? null, year: title?.meta.year ?? null, ids: { tmdb: Number(tmdbId), tvdb: title?.meta.tvdbId ?? null, imdb: title?.meta.imdbId ?? null } },
      episode: entry.season === null || entry.number === null ? null : { season: entry.season, number: entry.number, name: episode?.name ?? null },
    };
    return { title, episode, fields };
  }

  // The hook of the queue. An error here must never reach the import.
  const onState: StateHook = (entry, before) => {
    try {
      // An upgrade that downloaded nothing keeps `replaceDestination`, and it imported nothing.
      const imported = entry.state.kind === 'available' && before.kind !== 'available' && !entry.replaceDestination;
      // A pause and a resume around the same problem is one blocking episode. A change of the problem text is not a
      // second one either.
      const blocked = entry.state.kind === 'blocked' && before.kind !== 'blocked' && before.kind !== 'paused';
      if (!imported && !blocked) return;
      const target = targetOf(entry);
      if (!target) return;
      const { title, episode, fields } = target;
      if (imported) {
        // One import makes one push: the most specific type that the browser selected.
        const upgraded: WebhookEventType[] = autoUpgrading(entry) ? ['upgraded'] : [];
        if (upgraded.length) emit(deps, 'upgraded', fields);
        // The push is about the complete series, so it waits for the other episodes. An upgrade does not delay a download.
        const pending = Object.values(db.data.queue).some((other) => other.titleKey === entry.titleKey && isActive(other) && (upgraded.length || !autoUpgrading(other)));
        emit(deps, 'available', fields, upgraded, pending ? null : { ...fields, episode: null });
        // An episode with no air date counts as a new one, as in the Future policy.
        const old = title?.notifyFrom !== undefined && episode?.airDate && endOfDay(episode.airDate.slice(0, 10)) < title.notifyFrom;
        if (title?.notify && !old) emit(deps, 'title_downloaded', fields, ['available', ...upgraded]);
      } else {
        const code = (entry.state as Extract<QueueState, { kind: 'blocked' }>).problem.code;
        emit(deps, 'stuck', { ...fields, reason: { code, message: reasonInfo(code, fields.episode ? 'episode' : 'movie').message } });
      }
    } catch (error) {
      log.error('could not make a webhook event', { error });
    }
  };

  // The hook of the watch: the tracker deleted the torrent of this target, and a new search starts. An error here must never stop the watch.
  const onDeleted = (entry: QueueEntry) => {
    try {
      const target = targetOf(entry);
      if (target) emit(deps, 'torrent_deleted', target.fields);
    } catch (error) {
      log.error('could not make a webhook event', { error });
    }
  };

  return { onState, onDeleted };
}

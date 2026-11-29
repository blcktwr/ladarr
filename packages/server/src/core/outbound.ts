import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { OutboundRequest, Work } from '../types.ts';

// The requests of one piece of work: a job, a call of the API, or a poll. The work and its logs share the context.
const storage = new AsyncLocalStorage<Work>();

const newRequestId = () => `req-${randomUUID().replaceAll('-', '').slice(0, 12)}`;

// Runs one piece of work and keeps the requests that it sends, so every line of its log links to them.
export function withOutboundRequests<T>(run: () => T): T {
  return storage.run({ requests: [], ids: new Map(), pending: new Set() }, run);
}

// The requests of the work that runs now. Empty outside a work.
export function outboundRequests(): OutboundRequest[] {
  return storage.getStore()?.requests ?? [];
}

// The requests that the work sent after the previous call. A catalog log links only these.
export function takeOutboundRequests(): OutboundRequest[] {
  const work = storage.getStore();
  if (!work) return [];
  const made = work.requests.filter((item) => work.pending.has(item.requestId));
  work.pending.clear();
  return made;
}

// One id for each system of the work: every request to that system in the work shares it. A reader opens all of them
// from the same line of the log.
export function requestIdFor(system: string): string {
  const work = storage.getStore();
  if (!work) return newRequestId();
  const known = work.ids.get(system);
  const id = known ?? newRequestId();
  work.pending.add(id);
  if (known) return known;
  work.ids.set(system, id);
  work.requests.push({ requestId: id, system });
  return id;
}

// Adds a request that the caller named itself, so the log of the work also links to it.
export function recordOutboundRequest(system: string, requestId: string) {
  const work = storage.getStore();
  if (!work) return;
  work.pending.add(requestId);
  if (!work.requests.some((item) => item.requestId === requestId)) work.requests.push({ requestId, system });
}

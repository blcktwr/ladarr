import type { WebhookTestResult } from '@ladarr/shared/types';
import type { WebhookEventType } from '@ladarr/shared/enums';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { db } from './db.ts';
import { outboundFetch } from './http.ts';
import type { PushSubscriptionState, WebhookEvent } from '../types.ts';

export const PUSH = 'push.deliver';
const TIMEOUT_MS = 10_000;
// A push service needs a way to reach the author of the app. It must not be the address of a person.
const SUBJECT = 'https://github.com/blcktwr/ladarr';

// A subscription with no choice has the titles with the bell only.
export const eventsOf = (subscription?: PushSubscriptionState): WebhookEventType[] => subscription?.events ?? ['title_downloaded'];

// A new pair makes every saved subscription useless, so the data keeps the first one.
export const pushKeys = () => (db.data.push.keys ??= generateVAPIDKeys());

// One try. The body is encrypted for the browser, and it holds the language for the text of the notice.
export async function sendPush(subscription: PushSubscriptionState, event: WebhookEvent, { signal, timeoutMs = TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WebhookTestResult> {
  try {
    const { headers, body } = generateRequestDetails(subscription, JSON.stringify({ ...event, language: db.data.settings.language }), { vapidDetails: { subject: SUBJECT, ...pushKeys() } });
    // fetch sets the length itself.
    delete (headers as Record<string, unknown>)['Content-Length'];
    const res = await outboundFetch('Web Push', fetch, { path: '[hidden]', query: false })(subscription.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])), 'user-agent': 'ladarr' },
      body: new Uint8Array(body!),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    await res.body?.cancel();
    return res.ok ? { ok: true } : { ok: false, code: 'rejected', status: res.status };
  } catch {
    // The error can hold the endpoint, so it goes no further.
    return { ok: false, code: 'unreachable', status: null };
  }
}

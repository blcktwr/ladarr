import { db } from '../core/db.ts';
import { JobError } from '../core/jobs.ts';
import { log } from '../core/log.ts';
import { PUSH, sendPush } from '../core/push.ts';
import { MAX_ATTEMPTS } from '../core/webhook.ts';
import { bannedKey } from '../helpers/banned.ts';
import { retryable } from './webhook-deliver.ts';
import type { Handler, PushPayload } from '../types.ts';

export function pushDeliverHandler({ timeoutMs }: { timeoutMs?: number }): Record<string, Handler> {
  return {
    [PUSH]: {
      concurrency: 2,
      // A push service that is down must not take a slot that an import needs.
      separate: true,
      maxAttempts: MAX_ATTEMPTS,
      async run(job, { signal }) {
        const { endpoint, event } = job.payload as PushPayload;
        const subscription = db.data.push.subscriptions.find((item) => item.endpoint === endpoint);
        // The user turned the notices off, so the event has no receiver. An event of a banned title goes to none.
        if (!subscription || (event.title && bannedKey(event.title.key))) return;
        const result = await sendPush(subscription, event, { signal, timeoutMs });
        if (result.ok) return;
        // The push service forgot the subscription, so it never works again.
        if (result.status === 404 || result.status === 410) {
          db.data.push.subscriptions = db.data.push.subscriptions.filter((item) => item.endpoint !== endpoint);
          return;
        }
        if (signal.aborted) throw new Error('stopped');
        const permanent = result.status !== null && !retryable(result.status);
        const message = result.status === null ? 'The push service did not answer.' : `The push service answered with status ${result.status}.`;
        log.warn('push delivery failed', { eventId: event.id, eventType: event.type, attempt: job.attempts, message, final: permanent || job.attempts >= MAX_ATTEMPTS });
        throw new JobError(permanent ? 'invalid_input' : 'outage', message);
      },
    },
  };
}

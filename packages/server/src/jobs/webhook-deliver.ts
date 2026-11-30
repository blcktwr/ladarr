import { db } from '../core/db.ts';
import { JobError } from '../core/jobs.ts';
import { log } from '../core/log.ts';
import { bannedKey } from '../helpers/banned.ts';
import { DELIVER, MAX_ATTEMPTS, send } from '../core/webhook.ts';
import type { Db, DeliveryPayload, Handler } from '../types.ts';

// A receiver that is busy or down can recover. Another status means that the address or the receiver is wrong.
export const retryable = (status: number) => status >= 500 || status === 408 || status === 425 || status === 429;

export function webhookDeliverHandler({ timeoutMs }: { timeoutMs?: number }): Record<string, Handler> {
  return {
    [DELIVER]: {
      concurrency: 2,
      // A receiver that is down must not take a slot that an import needs.
      separate: true,
      maxAttempts: MAX_ATTEMPTS,
      async run(job, { signal }) {
        const { webhookId, event } = job.payload as DeliveryPayload;
        const webhook = db.data.webhooks.find((item) => item.id === webhookId);
        // The user removed the webhook, so the event has no receiver. An event of a banned title goes to none.
        if (!webhook || (event.title && bannedKey(event.title.key))) return;
        const result = await send(webhook.url, event, { signal, timeoutMs });
        if (result.ok) return;
        if (signal.aborted) throw new Error('stopped');
        const permanent = result.status !== null && !retryable(result.status);
        const message = result.status === null ? 'The receiver did not answer.' : `The receiver answered with status ${result.status}.`;
        log.warn('webhook delivery failed', { eventId: event.id, eventType: event.type, attempt: job.attempts, message, final: permanent || job.attempts >= MAX_ATTEMPTS });
        throw new JobError(permanent ? 'invalid_input' : 'outage', message);
      },
    },
  };
}

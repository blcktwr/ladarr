import type { RequestHandler } from 'express';
import { db } from '../../../core/db.ts';
import { isObject, parseUrl } from '../../../helpers/webhook.ts';

const hasBytes = (value: unknown, length: number): value is string => typeof value === 'string' && /^[\w-]+$/.test(value) && Buffer.from(value, 'base64url').length === length;

// The body is the JSON of a PushSubscription of the browser.
export function pushSubscriptionCreate(): RequestHandler {
  return async (req, res) => {
    const body: unknown = req.body;
    const { endpoint, keys } = isObject(body) ? body : {};
    const { p256dh, auth } = isObject(keys) ? keys : {};
    if (typeof endpoint !== 'string' || !parseUrl(endpoint)?.startsWith('https:') || !hasBytes(p256dh, 65) || !hasBytes(auth, 16)) return void res.status(400).json({ error: 'invalid_subscription' });
    // The endpoint stays as the browser wrote it, because a removal names it in the same way.
    const subscription = { endpoint, keys: { p256dh, auth } };
    const index = db.data.push.subscriptions.findIndex((item) => item.endpoint === endpoint);
    if (index < 0) db.data.push.subscriptions.push(subscription);
    else db.data.push.subscriptions[index] = subscription;
    await db.write();
    res.status(204).end();
  };
}

import type { RequestHandler } from 'express';
import { db } from '../../../core/db.ts';

export function pushSubscriptionDelete(): RequestHandler {
  return async (req, res) => {
    const endpoint: unknown = req.body?.endpoint;
    if (typeof endpoint !== 'string') return void res.status(400).json({ error: 'invalid_subscription' });
    db.data.push.subscriptions = db.data.push.subscriptions.filter((item) => item.endpoint !== endpoint);
    await db.write();
    res.status(204).end();
  };
}

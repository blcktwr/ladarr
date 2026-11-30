import type { RequestHandler } from 'express';
import { db } from '../../core/db.ts';
import { pushKeys } from '../../core/push.ts';

// The key that a browser needs to subscribe. The first request makes the pair, so it saves it.
export function pushGet(): RequestHandler {
  return async (_req, res) => {
    const made = !db.data.push.keys;
    const { publicKey } = pushKeys();
    if (made) await db.write();
    res.json({ publicKey });
  };
}

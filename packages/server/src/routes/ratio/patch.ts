import type { RequestHandler } from 'express';
import { db } from '../../core/db.ts';
import { log } from '../../core/log.ts';
import type { RatioService } from '../../types.ts';

export function ratioPatch(ratio: RatioService): RequestHandler {
  return async (req, res) => {
    const { testMode } = req.body ?? {};
    if (typeof testMode !== 'boolean') return void res.status(400).json({ error: 'invalid_setting', field: 'testMode' });
    db.data.ratio.testMode = testMode;
    await db.write();
    // The answer does not wait for the clients.
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.json({ testMode });
  };
}

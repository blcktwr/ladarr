import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { log } from '../../../../core/log.ts';
import type { RatioService } from '../../../../types.ts';

// Moves the history of a deleted client to a client that has its torrents now.
export function ratioHistoryMove(ratio: RatioService): RequestHandler {
  return async (req, res) => {
    const { from, to } = req.body ?? {};
    const own = new Set(db.data.downloadClients.map((client) => client.id));
    const history = typeof from === 'string' && !own.has(from) && Object.keys(db.data.ratio.totals).some((key) => key.startsWith(`${from}:`));
    if (!history) return void res.status(404).json({ error: 'not_found' });
    if (typeof to !== 'string' || !own.has(to)) return void res.status(400).json({ error: 'invalid_client' });
    ratio.move(from, to);
    await db.write();
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.json({ ok: true });
  };
}

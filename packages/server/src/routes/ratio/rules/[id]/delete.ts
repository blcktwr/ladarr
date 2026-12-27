import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { log } from '../../../../core/log.ts';
import type { RatioService } from '../../../../types.ts';

// The evaluation releases the torrents of the rule.
export function ratioRuleDelete(ratio: RatioService): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const index = db.data.ratio.rules.findIndex((item) => item.id === req.params.id);
    if (index < 0) return void res.status(404).json({ error: 'not_found' });
    db.data.ratio.rules.splice(index, 1);
    await db.write();
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.status(204).end();
  };
}

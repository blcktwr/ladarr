import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';

export function subtitleProviderDelete(): RequestHandler<{ id: string }> {
  return async (req, res) => {
    if (!Object.hasOwn(db.data.subtitleProviders, req.params.id)) return void res.status(404).json({ error: 'not_found' });
    delete db.data.subtitleProviders[req.params.id];
    await db.write();
    res.status(204).end();
  };
}

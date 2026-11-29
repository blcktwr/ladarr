import type { RequestHandler } from 'express';
import type { Tmdb } from '../../../types.ts';

export function cacheDelete(tmdb: Tmdb | undefined): RequestHandler<{ kind: string }> {
  return async (req, res) => {
    if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    const { kind } = req.params;
    if (kind !== 'images' && kind !== 'data') return void res.status(404).json({ error: 'not_found' });
    await tmdb.clear(kind);
    res.json({ ok: true });
  };
}

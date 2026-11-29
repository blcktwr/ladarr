import type { CacheSizes } from '@ladarr/shared/types';
import type { RequestHandler } from 'express';
import type { Tmdb } from '../../types.ts';

export function cacheGet(tmdb: Tmdb | undefined): RequestHandler {
  return async (_req, res) => {
    if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    res.json((await tmdb.sizes()) satisfies CacheSizes);
  };
}

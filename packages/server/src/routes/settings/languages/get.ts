import type { RequestHandler } from 'express';
import type { Tmdb } from '../../../types.ts';

// The languages that a person can ban.
export function settingsLanguagesGet(tmdb: Tmdb | undefined): RequestHandler {
  return async (_req, res) => {
    if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    res.json(await tmdb.languages());
  };
}

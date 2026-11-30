import type { RequestHandler } from 'express';
import type { RottenTomatoes, Tmdb } from '../../../../../types.ts';

// TMDB gives the English title and the year, and Rotten Tomatoes needs both.
export function searchRatings(tmdb: Tmdb | undefined, rottenTomatoes: RottenTomatoes | undefined): RequestHandler {
  return async (_req, res) => {
    const { mediaType, id } = res.locals.target;
    const title = await tmdb!.details(mediaType, id);
    res.json({ ratings: (await rottenTomatoes?.ratings(title)) ?? null });
  };
}

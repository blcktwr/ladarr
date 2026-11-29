import { db } from '../../../../core/db.ts';
import type { TitlePreview } from '@ladarr/shared/types';
import type { RequestHandler } from 'express';
import { isBanned } from '../../../../helpers/banned.ts';
import { inLibrary } from '../../../../helpers/search.ts';
import type { Tmdb } from '../../../../types.ts';

export function searchTitle(tmdb: Tmdb | undefined): RequestHandler {
  return async (_req, res) => {
    const { mediaType, id } = res.locals.target;
    if (mediaType === 'movie' && await isBanned(tmdb!, id)) return void res.status(404).json({ error: 'not_found' });
    const meta = await tmdb!.details(mediaType, id);
    res.json({
      title: {
        ...inLibrary()([meta])[0],
        date: meta.date,
        backdropPath: meta.backdropPath,
        rating: meta.rating,
        runtime: meta.runtime,
        genres: meta.genres ?? [],
        certification: meta.certification ?? null,
        imdbId: meta.imdbId,
        tvdbId: meta.tvdbId,
        providerStatus: meta.status,
      } satisfies TitlePreview,
    });
  };
}

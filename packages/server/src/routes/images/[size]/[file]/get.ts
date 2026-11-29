import type { RequestHandler } from 'express';
import { TmdbError } from '../../../../metadata/tmdb.ts';
import type { Tmdb } from '../../../../types.ts';

const SIZES = ['w92', 'w185', 'w342', 'w1280', 'h632', 'original'];
const FILE = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|svg)$/;

export function imageGet(tmdb: Tmdb | undefined): RequestHandler<{ size: string; file: string }> {
  return async (req, res) => {
    if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    const { size, file } = req.params;
    if (!SIZES.includes(size) || !FILE.test(file)) return void res.status(404).json({ error: 'not_found' });
    let image;
    try {
      image = await tmdb.image(size, file);
    } catch (error) {
      if (!(error instanceof TmdbError)) throw error;
      if (error.code === 'not_found') return void res.status(404).json({ error: 'not_found' });
      return void res.status(502).json({ error: 'metadata_unavailable' });
    }
    // An SVG file must not run scripts.
    res.set({
      'Cache-Control': 'private, max-age=15552000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.type(image.type).send(image.data);
  };
}

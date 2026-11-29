import type { Handler, Tmdb } from '../types.ts';

const SWEEP_EVERY_MS = 24 * 60 * 60_000;

export function cacheSweepHandler(tmdb: Tmdb): Handler {
  return {
    every: SWEEP_EVERY_MS,
    run: () => tmdb.sweep(),
  };
}

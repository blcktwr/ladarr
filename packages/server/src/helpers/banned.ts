import { db } from '../core/db.ts';
import type { MediaType } from '@ladarr/shared/enums';
import type { Tmdb } from '../types.ts';

export const isBannedOrigin = (countries: string[]) => countries.some((code) => db.data.settings.bannedCountries.includes(code));

// A movie is banned when one of its countries of origin is. TMDB gets a request only while a country is banned.
export const isBanned = async (tmdb: Tmdb, id: number) =>
  db.data.settings.bannedCountries.length > 0 && isBannedOrigin(await tmdb.originCountries(id));

export const movieOf = (result: { mediaType: MediaType; tmdbId: number }) => (result.mediaType === 'movie' ? result.tmdbId : undefined);

// Leaves the banned movies out of a list. idOf gives the TMDB ID of a movie, and nothing for another item.
// A failed request fails the list, so a banned movie does not show.
// shortcut: one detail request for each movie, cached for a day. A long list of credits is slow the first time.
export async function withoutBanned<T>(tmdb: Tmdb, items: T[], idOf: (item: T) => number | undefined) {
  const banned = await Promise.all(items.map(async (item) => {
    const id = idOf(item);
    return id !== undefined && (await isBanned(tmdb, id));
  }));
  return items.filter((_, index) => !banned[index]);
}

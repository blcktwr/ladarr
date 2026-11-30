import type { MediaType } from '@ladarr/shared/enums';
import { db } from '../core/db.ts';
import type { Tmdb } from '../types.ts';

// A movie or a series is banned when its original language is. A title with no known language is not.
export const isBanned = (language: unknown) => db.data.settings.bannedLanguages.includes(language as string);

export const withoutBanned = <T extends { originalLanguage: string }>(items: T[]) => items.filter((item) => !isBanned(item.originalLanguage));

// Whether the title of the library with this key is banned. A key with no title is not.
export const bannedKey = (key: string) => isBanned(db.data.titles[key]?.meta.originalLanguage);

// The title of the library that a request can name. For a request, a banned title is a title that ladarr does not have.
export const visibleTitle = (key: string) => (bannedKey(key) ? undefined : db.data.titles[key]);

// Whether a TMDB ID is of a banned title. It asks TMDB only when a language is banned and the library does not know.
export async function bannedId(tmdb: Tmdb, mediaType: MediaType, tmdbId: number) {
  if (!db.data.settings.bannedLanguages.length) return false;
  return isBanned(db.data.titles[`${mediaType}:${tmdbId}`]?.meta.originalLanguage || (await tmdb.details(mediaType, tmdbId)).originalLanguage);
}

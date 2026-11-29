import type { MediaType } from '@ladarr/shared/enums';
import { db } from '../core/db.ts';

// A movie is banned when its original language is. A series and a person are never banned.
export const isBanned = (mediaType: unknown, language: unknown) =>
  mediaType === 'movie' && db.data.settings.bannedLanguages.includes(language as string);

export const withoutBanned = <T extends { mediaType: MediaType; originalLanguage: string }>(items: T[]) =>
  items.filter((item) => !isBanned(item.mediaType, item.originalLanguage));

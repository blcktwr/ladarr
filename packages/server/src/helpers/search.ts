import type { DiscoveryPerson, SearchResult } from '@ladarr/shared/types';
import type { MediaType } from '@ladarr/shared/enums';
import type { RequestHandler } from 'express';
import { db } from '../core/db.ts';
import { normalizeTitle } from '../library/grab/release.ts';
import { availability, seriesCounts, titleKey } from '../library/library.ts';
import { clock } from '../library/tools/api.ts';
import { queueStatusOf } from '../library/tools/queue-status.ts';
import { bannedId } from './banned.ts';
import { TmdbError } from '../metadata/tmdb.ts';
import type { Db, Tmdb } from '../types.ts';

export const MAX_QUERY = 200;

// The newest title comes first. A title with no year is not known to be new, so it goes last.
export const newestFirst = (results: SearchResult[]) =>
  [...results].sort((a, b) => (b.year ?? Number.MIN_SAFE_INTEGER) - (a.year ?? Number.MIN_SAFE_INTEGER));

// Marks the results that are in the library already, with the state that the bookmark of the poster shows.
export function inLibrary() {
  return (results: SearchResult[]): SearchResult[] => {
    const at = clock();
    return results.map(({ mediaType, tmdbId, title, year, overview, posterPath, originalLanguage }) => {
      const library = db.data.titles[titleKey(mediaType, tmdbId)];
      return {
        mediaType,
        tmdbId,
        title,
        year,
        overview,
        posterPath,
        originalLanguage,
        libraryKey: library?.key ?? null,
        seriesType: mediaType === 'tv' ? (library?.seriesType ?? null) : null,
        queueStatus: library ? queueStatusOf(library.key) : null,
        availability: library ? availability(library, at) : null,
        counts: library && mediaType === 'tv' ? seriesCounts(library, at) : null,
      };
    });
  };
}

export function notFoundAsEmpty(err: unknown): undefined {
  if (err instanceof TmdbError && err.code === 'not_found') return undefined;
  throw err;
}

// A bare ID searches movies first. If neither media type has the ID, the caller searches by title.
export async function searchById<T>(query: string, type: MediaType | undefined, source: {
  details: (type: MediaType, id: number) => Promise<T>;
  findSeriesByTvdb: (id: number) => Promise<T[]>;
}): Promise<{ results: T[]; needsMatch?: boolean } | undefined> {
  const match = /^(?:(tmdb|tvdb):)?(\d+)$/i.exec(query);
  if (!match) return;
  const id = Number(match[2]);
  if (match[1]?.toLowerCase() === 'tvdb') {
    const results = await source.findSeriesByTvdb(id).catch((err) => notFoundAsEmpty(err) ?? []);
    return { results, needsMatch: results.length !== 1 };
  }
  for (const mediaType of type ? [type] : (['movie', 'tv'] as const)) {
    const found = await source.details(mediaType, id).catch(notFoundAsEmpty);
    if (found) return { results: [found] };
  }
  if (match[1]) return { results: [] };
}

// A year of 4 digits, with or without brackets. Another number, such as 11 or 3000, is part of the title.
const YEAR = /\(?\b(?:19|20)\d{2}\b\)?/g;

type Page<T> = { results: T[]; people: DiscoveryPerson[]; totalPages: number };
type Source<T> = { page: (query: string, page: number) => Promise<Page<T>>; credits: (id: number) => Promise<T[]> };

// TMDB matches a name or a title, never both. For "brad pitt benjamin" it gives nothing, so the first 2 or 3 words
// are the name of an actor and the other words are part of a title in the credits of that actor.
async function actorTitles<T extends { title: string }>(words: string[], source: Source<T>, keep: (item: T) => boolean) {
  for (const size of [2, 3]) {
    if (size >= words.length) break;
    const [actor] = (await source.page(words.slice(0, size).join(' '), 1)).people;
    if (!actor) continue;
    const rest = words.slice(size);
    const found = (await source.credits(actor.id)).filter((item) => keep(item) && rest.every((word) => normalizeTitle(item.title).includes(word)));
    if (found.length) return found;
  }
  return [];
}

// Searches titles by name. A year in the text, such as "matrix 1999", keeps only the titles of that year.
// A text with an actor and a title, such as "brad pitt benjamin", finds the titles of the actor.
// shortcut: the year filter and the actor search read only the page that TMDB gives, as the other filters do.
export async function searchTitles<T extends { title: string; date: string | null }>(query: string, page: number, source: Source<T>): Promise<Page<T>> {
  const last = [...query.matchAll(YEAR)].at(-1);
  const text = last ? `${query.slice(0, last.index)} ${query.slice(last.index + last[0].length)}`.replace(/\s+/g, ' ').trim() : query;
  // A year alone is a title, such as 1917.
  const year = last && text ? last[0].replace(/\D/g, '') : undefined;
  const found = await source.page(year ? text : query, page);
  const inYear = (item: T) => !year || !!item.date?.startsWith(year);
  const results = found.results.filter(inYear);
  if (results.length) return { ...found, results, people: year ? [] : found.people };

  const words = normalizeTitle(year ? text : query).split(' ');
  const credits = page === 1 && words.length >= 3 ? await actorTitles(words, source, inYear) : [];
  if (credits.length) return { results: credits, people: [], totalPages: 1 };
  // The year can be part of the title, such as 2049.
  return year ? source.page(query, page) : found;
}

export const searchTarget =
  (tmdb: Tmdb | undefined): RequestHandler<{ mediaType: string; tmdbId: string }> =>
  (req, res, next) => {
    const { mediaType, tmdbId } = req.params;
    if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    if ((mediaType !== 'movie' && mediaType !== 'tv') || !/^[1-9]\d*$/.test(tmdbId)) return void res.status(404).json({ error: 'not_found' });
    res.locals.target = { mediaType, id: Number(tmdbId) };
    next();
  };

// A route about one title answers for a banned title as for an ID that TMDB does not have.
export const openTarget =
  (tmdb: Tmdb | undefined): RequestHandler<{ mediaType: string; tmdbId: string }> =>
  async (_req, res, next) => {
    const { mediaType, id } = res.locals.target;
    if (await bannedId(tmdb!, mediaType, id)) throw new TmdbError('not_found', 'The title is banned.');
    next();
  };

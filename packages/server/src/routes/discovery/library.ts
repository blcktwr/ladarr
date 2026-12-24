import type { DiscoveryPage, DiscoverySort } from '@ladarr/shared/types';
import type { RequestHandler } from 'express';
import { db } from '../../core/db.ts';
import { isBanned } from '../../helpers/banned.ts';
import { inLibrary, MAX_QUERY, notFoundAsEmpty } from '../../helpers/search.ts';
import { libraryType, matchesType } from '../../library/tools/filters.ts';
import type { Tmdb, Title } from '../../types.ts';
import { discoveryGenres } from './genres.ts';
import { dateOf, providersOf, ratingOf, regionOf } from './query.ts';

const PAGE_SIZE = 48;

const SORTS: DiscoverySort[] = ['popularity.asc', 'popularity.desc', 'release.asc', 'release.desc', 'rating.asc', 'rating.desc', 'available.asc', 'available.desc'];

// The value that a sort reads from a title. A title with no value goes last.
const valueOf = (title: Title, field: string, downloads: Map<string, number>) =>
  field === 'available' ? downloads.get(title.key) ?? null
    : field === 'popularity' ? title.meta.popularity ?? null
    : field === 'rating' ? title.meta.rating
    : title.meta.date ? Date.parse(title.meta.date) : null;

// The time of the newest download of each title that has a file on the disk.
function downloadTimes() {
  const times = new Map<string, number>();
  for (const file of Object.values(db.data.files)) {
    if (!file.missing) times.set(file.titleKey, Math.max(file.addedAt, times.get(file.titleKey) ?? 0));
  }
  return times;
}

// The titles of the library, with the filters and the sorts of the discovery lists. Only the watch providers need TMDB
// for each title, as the search of TMDB does.
export function discoveryLibrary(tmdb: Tmdb | undefined): RequestHandler {
  const map = inLibrary();
  return async (req, res) => {
    const requested = Number(req.query.page);
    const page = Number.isInteger(requested) && requested > 0 ? requested : 1;
    const order = SORTS.find((sort) => sort === req.query.sort) ?? 'popularity.desc';
    const [field, direction] = order.split('.');
    const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    if (query.length > MAX_QUERY) return void res.status(400).json({ error: 'invalid_query' });
    const from = dateOf(req.query.from);
    const to = dateOf(req.query.to);
    const ratingMin = ratingOf(req.query.ratingMin, 0);
    const ratingMax = ratingOf(req.query.ratingMax, 10);
    const hasRating = ratingMin <= ratingMax && (ratingMin > 0 || ratingMax < 10);
    const type = libraryType(req.query.type);
    const country = regionOf(req.query.country);
    const region = regionOf(req.query.region);
    // A watch provider needs the country of its list.
    const providers = region ? providersOf(req.query.providers) : [];
    if (providers.length && !tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
    // The titles keep the name of their genres, so the filter needs the name of the genre in each media type.
    const genreName = typeof req.query.genre === 'string' ? req.query.genre : '';
    let genres: Record<string, string | undefined> | undefined;
    if (genreName) {
      if (!tmdb) return void res.status(503).json({ error: 'metadata_unavailable' });
      const [movies, series] = await Promise.all([tmdb.genreList('movie'), tmdb.genreList('tv')]);
      const genre = discoveryGenres(movies, series).find((item) => item.name === genreName);
      if (genre) {
        genres = {
          movie: movies.find((item) => item.id === genre.movie)?.name,
          tv: series.find((item) => item.id === genre.tv)?.name,
        };
      }
    }

    const downloads = downloadTimes();
    const sign = direction === 'asc' ? 1 : -1;
    // The reverse keeps the order of the titles that tie: the last one that the library added comes first.
    let matches = Object.values(db.data.titles)
      .reverse()
      .filter((title) => !isBanned(title.meta.originalLanguage) && matchesType(title, type))
      .filter((title) => !query || title.meta.title.toLowerCase().includes(query) || title.meta.aliases.some((alias) => alias.toLowerCase().includes(query)))
      .filter(({ meta }) => (!from || (meta.date && meta.date >= from)) && (!to || (meta.date && meta.date <= to)))
      .filter(({ meta }) => !hasRating || (meta.rating !== null && meta.rating > 0 && meta.rating >= ratingMin && meta.rating <= ratingMax))
      .filter((title) => {
        const name = genres?.[title.mediaType];
        return !genres || (name !== undefined && !!title.meta.genres?.includes(name));
      })
      .filter(({ meta }) => !country || !!meta.countries?.includes(country))
      .sort((a, b) => {
        const [first, second] = [valueOf(a, field!, downloads), valueOf(b, field!, downloads)];
        return first === null || second === null ? Number(first === null) - Number(second === null) : sign * (first - second);
      });
    if (providers.length) {
      const kept = await Promise.all(matches.map(async (title) => {
        const services = await tmdb!.discoverySearch.providers(title.mediaType, title.tmdbId, region!).catch(notFoundAsEmpty);
        return !!services?.some((id) => providers.includes(id));
      }));
      matches = matches.filter((_, index) => kept[index]);
    }

    const body: DiscoveryPage = {
      page,
      totalPages: Math.max(1, Math.ceil(matches.length / PAGE_SIZE)),
      rows: [{ id: 'titles', results: map(matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((title) => title.meta)) }],
    };
    res.json(body);
  };
}

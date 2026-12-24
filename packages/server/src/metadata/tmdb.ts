import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaType } from '@ladarr/shared/enums';
import type { CacheKind, CastMember, Country, DiscoveryPerson, LanguageName, PersonCredits, SearchResult, WatchProvider } from '@ladarr/shared/types';
import cacache from 'cacache';
import { outboundFetch } from '../core/http.ts';
import { JobError } from '../core/jobs.ts';
import { log } from '../core/log.ts';
import { normalizeTitle } from '../library/grab/release.ts';
import type { DiscoverPage, EpisodeMeta, ReleaseKind, TitleMeta, TmdbErrorCode, TmdbOptions, TmdbRaw } from '../types.ts';

// TMDB numbers its release types from 1.
const RELEASE_KINDS: ReleaseKind[] = ['premiere', 'theatrical_limited', 'theatrical', 'digital', 'physical', 'tv'];

// The message never holds the URL, because the URL holds the API key.
export class TmdbError extends JobError {
  code: TmdbErrorCode;
  constructor(code: TmdbErrorCode, message: string) {
    super(code === 'not_found' ? 'invalid_input' : 'outage', message);
    this.code = code;
  }
}

const MAX_CAST = 12;
// The terms of TMDB do not permit a cache of more than 6 months.
const MAX_AGE_MS = 180 * 24 * 60 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown) => text(value) || null;
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const yearOf = (date: string | null) => (date && /^\d{4}-/.test(date) ? Number(date.slice(0, 4)) : null);
const list = (value: unknown): TmdbRaw[] => (Array.isArray(value) ? value : []);

// The codes and the English names of a TMDB list, in alphabetical order.
const namesOf = (value: unknown, codeKey: 'iso_3166_1' | 'iso_639_1') =>
  list(value)
    .flatMap((item) => {
      const code = text(item?.[codeKey]);
      const name = text(item?.english_name);
      return code && name ? [{ code, name }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

function searchResult(raw: TmdbRaw, mediaType: MediaType): SearchResult {
  const id = numberOrNull(raw?.id);
  if (id === null) throw new TmdbError('unavailable', 'TMDB sent an answer without an ID');
  const date = textOrNull(mediaType === 'movie' ? raw.release_date : raw.first_air_date);
  return {
    mediaType,
    tmdbId: id,
    title: text(mediaType === 'movie' ? raw.title : raw.name),
    year: yearOf(date),
    overview: text(raw.overview),
    posterPath: textOrNull(raw.poster_path),
    originalLanguage: text(raw.original_language),
  };
}

function discoveryResult(raw: TmdbRaw, mediaType: MediaType) {
  return {
    ...searchResult(raw, mediaType),
    date: textOrNull(mediaType === 'movie' ? raw.release_date : raw.first_air_date),
    genreIds: list(raw.genre_ids ?? list(raw.genres).map((genre) => genre.id)).filter((id): id is number => typeof id === 'number'),
    // The countries of origin. A movie of a search or of a list comes without them.
    countries: list(raw.origin_country),
    popularity: numberOrNull(raw.popularity),
    rating: numberOrNull(raw.vote_average),
  };
}

// The certification belongs to a country, and TMDB has one for each. The title shows the one of its country of origin.
// A movie keeps it with the release dates of each country, and a series in its content ratings.
function certificationOf(raw: TmdbRaw, mediaType: MediaType): string | null {
  const country = list(raw.origin_country)[0];
  if (typeof country !== 'string') return null;
  const entries =
    mediaType === 'movie'
      ? list(raw.release_dates?.results).filter((region) => region?.iso_3166_1 === country).flatMap((region) => list(region?.release_dates))
      : list(raw.content_ratings?.results).filter((region) => region?.iso_3166_1 === country);
  return entries.map((entry) => text(mediaType === 'movie' ? entry?.certification : entry?.rating)).find((value) => value) ?? null;
}

function titleMeta(raw: TmdbRaw, mediaType: MediaType, spanishNames: Map<number, string | null>): TitleMeta {
  const base = searchResult(raw, mediaType);
  const date = textOrNull(mediaType === 'movie' ? raw.release_date : raw.first_air_date);
  const originalTitle = text(mediaType === 'movie' ? raw.original_title : raw.original_name);
  const names = mediaType === 'movie' ? list(raw.alternative_titles?.titles) : list(raw.alternative_titles?.results);
  const aliases = [...new Set([originalTitle, ...names.map((alias) => text(alias?.title))])].filter((alias) => alias && alias !== base.title);
  const regions = new Map<string, Set<string>>();
  for (const alias of names) {
    const title = text(alias?.title);
    const region = text(alias?.iso_3166_1);
    if (!title || !region) continue;
    const known = regions.get(title) ?? new Set<string>();
    known.add(region);
    regions.set(title, known);
  }
  const aliasRegions = Object.fromEntries([...regions].map(([title, known]) => [title, [...known]]));
  const votes = numberOrNull(raw.vote_count) ?? 0;
  const ids = raw.external_ids ?? {};
  const runtime = mediaType === 'movie' ? raw.runtime : (raw.episode_run_time?.[0] ?? raw.last_episode_to_air?.runtime);

  return {
    ...base,
    originalTitle,
    aliases,
    aliasRegions,
    date,
    status: text(raw.status),
    rating: votes > 0 ? numberOrNull(raw.vote_average) : null,
    votes,
    backdropPath: textOrNull(raw.backdrop_path),
    // TMDB reports 0 for an unknown runtime.
    runtime: numberOrNull(runtime) || null,
    imdbId: textOrNull(ids.imdb_id ?? raw.imdb_id),
    tvdbId: numberOrNull(ids.tvdb_id),
    genres: list(raw.genres).map((genre) => text(genre?.name)).filter(Boolean),
    certification: certificationOf(raw, mediaType),
    popularity: numberOrNull(raw.popularity),
    countries: list(raw.origin_country),
    releaseDates: list(raw.release_dates?.results).flatMap((region) =>
      list(region?.release_dates).flatMap((entry) => {
        const kind = RELEASE_KINDS[Number(entry?.type) - 1];
        const when = textOrNull(entry?.release_date);
        return kind && when ? [{ region: text(region.iso_3166_1), kind, date: when }] : [];
      }),
    ),
    seasons: list(raw.seasons).map((season) => ({
      seasonNumber: numberOrNull(season?.season_number) ?? 0,
      episodeCount: numberOrNull(season?.episode_count) ?? 0,
      airDate: textOrNull(season?.air_date),
      names: { en: textOrNull(season?.name), es: spanishNames.get(season?.season_number) ?? null },
      posterPath: textOrNull(season?.poster_path),
      rating: numberOrNull(season?.vote_average) || null,
    })),
  };
}

// The genre lists, the countries, and the watch providers of a country barely change, so they stay a day.
const LIST_TTL = 24 * 60 * 60_000;

export function createTmdb({
  apiKey,
  fetch: fetchImpl = fetch,
  baseUrl = 'https://api.themoviedb.org/3',
  timeoutMs = 10_000,
  spacingMs = 40,
  ttlMs = 24 * 60 * 60_000,
  cacheDir,
  imageUrl = 'https://image.tmdb.org/t/p',
  enabled = () => true,
}: TmdbOptions) {
  const send = outboundFetch('TMDB', fetchImpl);
  // The discover and trending lists change faster than a title.
  const feedTtl = Math.min(ttlMs, 5 * 60_000);
  const pending = new Map<string, Promise<unknown>>();
  let nextStart = 0;
  // Null until a request ends. The last request decides, so the state follows the provider.
  let health: { error: TmdbError | null } | null = null;

  async function request(path: string, params: Record<string, string>): Promise<unknown> {
    // The slot is taken in one step, so concurrent callers queue in order.
    const wait = Math.max(0, nextStart - Date.now());
    nextStart = Date.now() + wait + spacingMs;
    if (wait > 0) await sleep(wait);

    const url = new URL(baseUrl + path);
    url.search = new URLSearchParams({ ...params, api_key: apiKey }).toString();
    let res: Response;
    try {
      res = await send(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new TmdbError('unavailable', `TMDB did not answer ${path}`);
    }
    if (res.status === 429) {
      nextStart = Date.now() + (Number(res.headers.get('retry-after')) || 2) * 1000;
      throw new TmdbError('rate_limited', 'TMDB limits the requests');
    }
    if (res.status === 404) throw new TmdbError('not_found', `TMDB has no ${path}`);
    if (res.status === 401 || res.status === 403) throw new TmdbError('invalid_key', 'TMDB rejects the API key');
    if (!res.ok) throw new TmdbError('unavailable', `TMDB answered ${res.status} for ${path}`);
    try {
      return await res.json();
    } catch {
      throw new TmdbError('unavailable', `TMDB sent an unreadable answer for ${path}`);
    }
  }

  // A cache that does not operate does not stop a request. A missing entry is not a failure.
  async function load(kind: CacheKind, key: string) {
    if (!enabled(kind)) return;
    try {
      const entry = await cacache.get(join(cacheDir, kind), key);
      return Date.now() - entry.metadata.at < MAX_AGE_MS ? entry : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read the cache', { error });
    }
  }

  async function store(kind: CacheKind, key: string, data: string | Buffer, type?: string) {
    if (!enabled(kind)) return;
    try {
      await cacache.put(join(cacheDir, kind), key, data, { metadata: { at: Date.now(), type } });
    } catch (error) {
      log.warn('could not write the cache', { error });
    }
  }

  // The bytes that the files of a cache take on disk, as du counts them. A folder that does not exist holds nothing.
  async function size(kind: CacheKind) {
    const entries = await readdir(join(cacheDir, kind), { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    // A clear or a sweep can remove a file after the list, so that file holds nothing.
    const files = entries.filter((entry) => entry.isFile()).map((entry) => stat(join(entry.parentPath, entry.name)).then(({ blocks }) => blocks * 512, () => 0));
    return (await Promise.all(files)).reduce((total, bytes) => total + bytes, 0);
  }

  // Equal requests that run at the same time share one call. An old answer stands in while TMDB is down.
  async function get(path: string, params: Record<string, string> = {}, ttl = ttlMs): Promise<unknown> {
    const key = `${path}?${new URLSearchParams(Object.entries(params).sort())}`;
    // A call that asks for fresh data (ttl 0) reads nothing, so it sees a failure, and a refresh never saves old data as new.
    const hit = ttl > 0 ? await load('data', key) : undefined;
    if (hit && Date.now() - hit.metadata.at < ttl) return JSON.parse(hit.data.toString());
    let call = pending.get(key);
    if (!call) {
      call = request(path, params)
        .then(
          async (value) => {
            health = { error: null };
            await store('data', key, JSON.stringify(value));
            return value;
          },
          (error: TmdbError) => {
            // A 404 shows that TMDB answers and accepts the key.
            health = { error: error.code === 'not_found' ? null : error };
            throw error;
          },
        )
        .finally(() => pending.delete(key));
      pending.set(key, call);
    }
    try {
      return await call;
    } catch (error) {
      const { code } = error as TmdbError;
      if (hit && (code === 'unavailable' || code === 'rate_limited')) return JSON.parse(hit.data.toString());
      throw error;
    }
  }

  // An image does not come from the API, so it takes no request slot and does not change the health state.
  async function image(size: string, file: string): Promise<{ type: string; data: Buffer }> {
    const key = `${size}/${file}`;
    const hit = await load('images', key);
    if (hit) return { type: hit.metadata.type, data: hit.data };
    let res: Response;
    let data: Buffer;
    try {
      res = await send(`${imageUrl}/${key}`, { signal: AbortSignal.timeout(timeoutMs) });
      data = Buffer.from(await res.arrayBuffer());
    } catch {
      throw new TmdbError('unavailable', `TMDB did not answer ${key}`);
    }
    if (res.status === 404) throw new TmdbError('not_found', `TMDB has no ${key}`);
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/')) throw new TmdbError('unavailable', `TMDB sent no image for ${key}`);
    await store('images', key, data, type);
    return { type, data };
  }

  // Pass ttl 0 to skip the cache.
  async function details(mediaType: MediaType, id: number, ttl = ttlMs): Promise<TitleMeta> {
    const append = mediaType === 'movie' ? 'release_dates,external_ids,alternative_titles' : 'external_ids,alternative_titles,content_ratings';
    const path = `/${mediaType}/${id}`;
    const raw = await get(path, { append_to_response: append }, ttl) as TmdbRaw;
    const spanishNames = new Map<number, string | null>();
    if (mediaType === 'tv' && list(raw?.seasons).length) {
      const translated = await get(path, { language: 'es' }, ttl) as TmdbRaw;
      for (const season of list(translated?.seasons)) spanishNames.set(season?.season_number, textOrNull(season?.name));
    }
    return titleMeta(raw, mediaType, spanishNames);
  }

  // ok is null before the first request.
  const status = () => ({ ok: health ? health.error === null : null, code: health?.error?.code });

  const searchPage = (query: string, page = 1, language?: string) =>
    get('/search/multi', { query, page: String(page), include_adult: 'false', ...(language ? { language } : {}) }, 10 * 60_000);

  return {
    status,
    image,
    sizes: async () => ({ images: await size('images'), data: await size('data') }),

    // The folder goes as a whole. cacache.rm.all reads the path as a pattern, so it can miss a folder with brackets.
    clear: (kind: CacheKind) => rm(join(cacheDir, kind), { recursive: true, force: true, maxRetries: 3 }),

    // shortcut: verify reads every file, clean the index only if the cache gets large
    async sweep() {
      for (const kind of ['images', 'data'] as const) {
        // @ts-expect-error The types give a text for the filter, but cacache calls it as a function.
        await cacache.verify(join(cacheDir, kind), { filter: (entry: { metadata?: { at: number } }) => Date.now() - (entry.metadata?.at ?? 0) < MAX_AGE_MS });
      }
    },

    // One request that shows whether TMDB answers and accepts the key.
    async check() {
      await get('/configuration', {}, 0).catch(() => {});
      return status();
    },

    // shortcut: only the first page of results, 20 at most. Add paging if people need more.
    async search(query: string): Promise<SearchResult[]> {
      const raw = (await get('/search/multi', { query, include_adult: 'false' }, 10 * 60_000)) as TmdbRaw;
      return list(raw?.results).flatMap((item) =>
        item?.media_type === 'movie' || item?.media_type === 'tv' ? [searchResult(item, item.media_type)] : [],
      );
    },

    // The titles of a discover list, in the order of TMDB.
    async discoverResults(mediaType: MediaType, params: Record<string, string> = {}): Promise<DiscoverPage> {
      const raw = (await get(`/discover/${mediaType}`, params, feedTtl)) as TmdbRaw;
      return { results: list(raw?.results).map((item) => searchResult(item, mediaType)), totalPages: numberOrNull(raw?.total_pages) ?? 1 };
    },

    discoverySearch: {
      async page(query: string, page: number) {
        const raw = await searchPage(query, page) as TmdbRaw;
        const items = list(raw?.results);
        const results = items.flatMap((item) =>
          item?.media_type === 'movie' || item?.media_type === 'tv' ? [discoveryResult(item, item.media_type)] : []);
        const words = normalizeTitle(query).split(' ');
        const people = items.flatMap<DiscoveryPerson>((item) => {
          if (item?.media_type !== 'person') return [];
          const department = text(item.known_for_department).trim();
          if (department && department !== 'Acting') return [];
          const id = numberOrNull(item.id);
          const name = text(item.name);
          // TMDB also matches the aliases of a person and has no option to stop that. Only the names count here.
          // shortcut: letters such as ø and ł do not fold, fold them if people miss these names.
          const named = [name, text(item.original_name)].some((value) => {
            const joined = normalizeTitle(value).replaceAll(' ', '');
            return words.every((word) => joined.includes(word));
          });
          return id === null || !name || !named ? [] : [{ id, name, profilePath: textOrNull(item.profile_path) }];
        });
        return { results, people, totalPages: Math.min(500, numberOrNull(raw?.total_pages) ?? 1) };
      },
      async details(mediaType: MediaType, id: number) {
        return discoveryResult(await get(`/${mediaType}/${id}`), mediaType);
      },
      async findSeriesByTvdb(id: number) {
        const raw = await get(`/find/${id}`, { external_source: 'tvdb_id' }) as TmdbRaw;
        return list(raw?.tv_results).map((item) => discoveryResult(item, 'tv'));
      },
      // The movies and series of an actor. A title with two roles is twice in the cast, so it shows once.
      async credits(id: number) {
        const raw = await get(`/person/${id}/combined_credits`) as TmdbRaw;
        const cast = list(raw?.cast).flatMap((item) =>
          item?.media_type === 'movie' || item?.media_type === 'tv' ? [discoveryResult(item, item.media_type)] : []);
        return [...new Map(cast.map((item) => [`${item.mediaType}:${item.tmdbId}`, item])).values()];
      },
      async providers(mediaType: MediaType, id: number, region: string) {
        const raw = await get(`/${mediaType}/${id}/watch/providers`) as TmdbRaw;
        return Object.values(raw?.results?.[region] ?? {}).flatMap(list).map((provider) => String(provider.provider_id));
      },
    },

    // The genres of a media type, in the order of TMDB.
    async genreList(mediaType: MediaType): Promise<{ id: number; name: string }[]> {
      const raw = (await get(`/genre/${mediaType}/list`, {}, LIST_TTL)) as TmdbRaw;
      return list(raw?.genres).flatMap((genre) => {
        const id = numberOrNull(genre?.id);
        const name = text(genre?.name);
        return id === null || !name ? [] : [{ id, name }];
      });
    },

    // Every country that TMDB knows, in alphabetical order.
    async countries(): Promise<Country[]> {
      return namesOf(await get('/configuration/countries', {}, LIST_TTL), 'iso_3166_1');
    },

    // Every language that TMDB knows, in alphabetical order.
    async languages(): Promise<LanguageName[]> {
      return namesOf(await get('/configuration/languages', {}, LIST_TTL), 'iso_639_1');
    },

    // The watch providers of a country for one media type, in the order of priority of TMDB.
    async watchProviders(mediaType: MediaType, region: string): Promise<(WatchProvider & { priority: number })[]> {
      const raw = (await get(`/watch/providers/${mediaType}`, { watch_region: region }, LIST_TTL)) as TmdbRaw;
      return list(raw?.results)
        .flatMap((provider) => {
          const id = numberOrNull(provider?.provider_id);
          const name = text(provider?.provider_name);
          return id === null || !name ? [] : [{ id, name, logoPath: textOrNull(provider?.logo_path), priority: numberOrNull(provider?.display_priority) ?? 0 }];
        })
        .sort((a, b) => a.priority - b.priority);
    },

    // The raw TMDB methods below serve the Seerr compatibility API. They return the TMDB answer as it is.
    searchPage,

    discover(mediaType: MediaType, params: Record<string, string>): Promise<unknown> {
      return get(`/discover/${mediaType}`, params, feedTtl);
    },

    trending(mediaType: 'all' | MediaType, window: 'day' | 'week', page = 1, language?: string): Promise<unknown> {
      return get(`/trending/${mediaType}/${window}`, { page: String(page), ...(language ? { language } : {}) }, feedTtl);
    },

    detailsRaw(mediaType: MediaType, id: number, language?: string): Promise<unknown> {
      const append = mediaType === 'movie' ? 'credits,external_ids,videos,release_dates,alternative_titles' : 'credits,external_ids,videos,content_ratings,alternative_titles';
      return get(`/${mediaType}/${id}`, { append_to_response: append, ...(language ? { language } : {}) });
    },

    similar(mediaType: MediaType, id: number, page = 1, language?: string): Promise<unknown> {
      return get(`/${mediaType}/${id}/similar`, { page: String(page), ...(language ? { language } : {}) });
    },

    recommendationsPage(mediaType: MediaType, id: number, page = 1, language?: string): Promise<unknown> {
      return get(`/${mediaType}/${id}/recommendations`, { page: String(page), ...(language ? { language } : {}) });
    },

    personCredits(id: number, language?: string): Promise<unknown> {
      return get(`/person/${id}/combined_credits`, language ? { language } : {});
    },

    genres(mediaType: MediaType, language?: string): Promise<unknown> {
      return get(`/genre/${mediaType}/list`, language ? { language } : {});
    },

    // Every series that has this TVDB ID. The caller must ask for a match unless exactly one comes back.
    async findSeriesByTvdb(tvdbId: number): Promise<SearchResult[]> {
      const raw = (await get(`/find/${tvdbId}`, { external_source: 'tvdb_id' })) as TmdbRaw;
      return list(raw?.tv_results).map((item) => searchResult(item, 'tv'));
    },

    details,

    // The first actors of the credits, in the order of TMDB. The caller does not store them.
    async cast(mediaType: MediaType, id: number): Promise<CastMember[]> {
      const raw = (await get(`/${mediaType}/${id}/credits`)) as TmdbRaw;
      return list(raw?.cast)
        .flatMap((person) => {
          const personId = numberOrNull(person?.id);
          return personId === null ? [] : [{ id: personId, name: text(person.name), character: text(person.character), profilePath: textOrNull(person.profile_path) }];
        })
        .slice(0, MAX_CAST);
    },

    // An actor with every movie and series in the credits. A title with more than one credit shows once. The newest title is first, and a title with no date is last.
    async person(id: number): Promise<PersonCredits> {
      const raw = (await get(`/person/${id}`, { append_to_response: 'combined_credits' })) as TmdbRaw;
      const personId = numberOrNull(raw?.id);
      if (personId === null) throw new TmdbError('unavailable', 'TMDB sent an answer without an ID');
      const dated = list(raw.combined_credits?.cast)
        .filter((item) => item?.media_type === 'movie' || item?.media_type === 'tv')
        .map((item) => ({ result: searchResult(item, item.media_type), date: text(item.media_type === 'movie' ? item.release_date : item.first_air_date) }))
        .sort((a, b) => b.date.localeCompare(a.date));
      const credits = new Map(dated.map(({ result }) => [`${result.mediaType}:${result.tmdbId}`, result]));
      return { person: {
          id: personId,
          name: text(raw.name),
          profilePath: textOrNull(raw.profile_path),
          alsoKnownAs: list(raw.also_known_as).map(text).filter(Boolean),
          popularity: numberOrNull(raw.popularity),
        }, credits: [...credits.values()] };
    },

    // shortcut: only the first page of results, 20 at most. Add paging if people need more.
    async recommendations(mediaType: MediaType, id: number): Promise<SearchResult[]> {
      const raw = (await get(`/${mediaType}/${id}/recommendations`)) as TmdbRaw;
      return list(raw?.results).map((item) => searchResult(item, mediaType));
    },

    async season(seriesId: number, seasonNumber: number, ttl = ttlMs): Promise<EpisodeMeta[]> {
      const raw = (await get(`/tv/${seriesId}/season/${seasonNumber}`, {}, ttl)) as TmdbRaw;
      return list(raw?.episodes).flatMap((episode) => {
        const id = numberOrNull(episode?.id);
        const number = numberOrNull(episode?.episode_number);
        if (id === null || number === null) return [];
        return [
          {
            tmdbId: id,
            season: seasonNumber,
            number,
            name: text(episode.name),
            airDate: textOrNull(episode.air_date),
            runtime: numberOrNull(episode.runtime) || null,
          },
        ];
      });
    },
  };
}

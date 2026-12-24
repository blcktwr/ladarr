import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RT_MOVIE, RT_SHOW } from '../packages/server/tests/helpers/test-rotten-tomatoes.ts';

// A small TMDB for tests. It knows one movie and one series, and it speaks the part of API v3 that ladarr uses.
// It also answers the Rotten Tomatoes search.
// The benchmark also asks for movies 900001 to 900026. Each one is a movie with a name from this list.
const MOVIE = { id: 2, title: 'Movie Name', original_title: 'Movie Name', release_date: '2019-06-01', overview: 'A movie for the end-to-end tests.', original_language: 'en', poster_path: '/movie-poster.svg', backdrop_path: '/movie-backdrop.svg', genre_ids: [28] };
const SERIES = { id: 1, name: 'Show Name', original_name: 'Show Name', first_air_date: '2020-01-01', overview: 'A series for the end-to-end tests.', original_language: 'en', poster_path: null, genre_ids: [35] };
const TWO_SEASONS = { id: 3, name: 'Two Seasons', original_name: 'Two Seasons', first_air_date: '2021-01-01', overview: 'A series with two seasons for the end-to-end tests.', original_language: 'en', poster_path: null };
// A series with one season that has a long name and a rating.
const LONG_SEASON = { id: 9, name: 'Long Season', original_name: 'Long Season', first_air_date: '2021-01-01', overview: 'A series with a long season name for the end-to-end tests.', original_language: 'en', poster_path: null };
const RT_TWO_SEASONS = { title: 'Two Seasons', releaseYear: 2021, vanity: 'two_seasons', rottenTomatoes: { criticsScore: 40, audienceScore: 90, certifiedFresh: false } };
// A movie in Japanese, from Spain, with French audio too. No list of the fake has it.
const FOREIGN_MOVIE = { ...MOVIE, id: 6, title: 'Foreign Movie', original_title: 'Foreign Movie', original_language: 'ja', genres: [{ id: 28, name: 'Action' }], origin_country: ['ES'], production_countries: [{ iso_3166_1: 'ES', name: 'Spain' }], spoken_languages: [{ iso_639_1: 'ja', english_name: 'Japanese' }, { iso_639_1: 'fr', english_name: 'French' }], status: 'Released', runtime: 100, release_dates: { results: [{ iso_3166_1: 'ES', release_dates: [{ type: 4, release_date: '2019-06-01T00:00:00.000Z', certification: '16' }] }] } };
// A movie and a series with no original language.
const NO_LANGUAGE_MOVIE = { ...MOVIE, id: 7, title: 'Silent Movie', original_title: 'Silent Movie', original_language: '', status: 'Released' };
const NO_LANGUAGE_SERIES = { ...TWO_SEASONS, id: 7, name: 'Silent Show', original_name: 'Silent Show', original_language: '', status: 'Ended', seasons: [] };
// A movie and a series from Spain. The lists of that country of origin have only these.
const SPANISH_MOVIE = { ...MOVIE, id: 8, title: 'Spanish Movie', original_title: 'Spanish Movie' };
const SPANISH_SERIES = { ...SERIES, id: 8, name: 'Spanish Show', original_name: 'Spanish Show' };
// The picture of every image path, at any size.
const IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"/>';
const ACTOR = { id: 11, media_type: 'person', known_for_department: 'Acting', name: 'Actor One', profile_path: '/actor-one.jpg' };
export const BENCH_MOVIE_ID = 900_000;
export const BENCH_NAMES = 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet Kilo Lima Mike November Oscar Papa Quebec Romeo Sierra Tango Uniform Victor Whiskey Xray Yankee Zulu'.split(' ');
const benchMovie = (id: number) => {
  const name = BENCH_NAMES[id - BENCH_MOVIE_ID - 1];
  return name ? { ...MOVIE, id, title: `Bench Movie ${name}`, original_title: `Bench Movie ${name}` } : undefined;
};
// The popularity, the country of origin, and the watch providers of the titles that the catalog tests add. TMDB gives
// them with the details of a title only here, so the lists stay as they are.
const SHOW_NAME_FACTS = { popularity: 30, origin_country: ['US'] };
const TWO_SEASONS_FACTS = { popularity: 20, origin_country: ['GB'] };
const MOVIE_NAME_FACTS = { popularity: 10, origin_country: ['ES'] };
const netflixIn = (region: string) => ({ results: { [region]: { flatrate: [{ provider_id: 8 }] } } });
const EPISODES = [1, 2, 3].map((number) => ({ id: 100 + number, episode_number: number, name: `Episode ${number}`, air_date: `2020-01-0${number}`, runtime: 45 }));
const TWO_SEASONS_EPISODES = {
  1: [1, 2].map((number) => ({ id: 300 + number, episode_number: number, name: `Season one episode ${number}`, air_date: `2021-01-0${number}`, runtime: 45 })),
  // Season 2 starts at episode 3, so its numbers are not the positions of the episodes in the season.
  2: [3, 4].map((number, index) => ({ id: 401 + index, episode_number: number, name: `Season two episode ${index + 1}`, air_date: `2021-02-0${index + 1}`, runtime: 45 })),
};

export async function startFakeTmdb() {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    requests.push(url.pathname);
    const send = (body: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const path = url.pathname;
    // The image host.
    if (path.startsWith('/t/p/')) return void res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(IMAGE);
    // The same hits for every search. The server selects one.
    if (path === '/rotten-tomatoes') return send({ results: [{ index: 'content_rt', hits: [RT_MOVIE, RT_SHOW, RT_TWO_SEASONS] }] });
    if (path === '/configuration') return send({});
    if (path === '/configuration/languages') return send([{ iso_639_1: 'en', english_name: 'English', name: 'English' }, { iso_639_1: 'es', english_name: 'Spanish', name: 'Español' }, { iso_639_1: 'hi', english_name: 'Hindi', name: 'हिन्दी' }, { iso_639_1: 'ja', english_name: 'Japanese', name: '日本語' }]);
    if (path === '/search/multi') {
      const query = (url.searchParams.get('query') ?? '').toLowerCase();
      return send({
        results: [
          ...(MOVIE.title.toLowerCase().includes(query) ? [{ ...MOVIE, media_type: 'movie', vote_average: 7.5 }] : []),
          ...(SERIES.name.toLowerCase().includes(query) ? [{ ...SERIES, media_type: 'tv', vote_average: 8.1 }] : []),
          ...(TWO_SEASONS.name.toLowerCase().includes(query) ? [{ ...TWO_SEASONS, media_type: 'tv' }] : []),
          ...(ACTOR.name.toLowerCase().includes(query) ? [ACTOR] : []),
        ],
      });
    }
    // The discovery page. The movie list has a second page that repeats a title of the first one, the rating has
    // another movie first, and the genre and the service filters each add a movie. Without them, the lists of Spain as
    // the country of origin have only the Spanish titles.
    if (path === '/discover/movie') {
      const page = url.searchParams.get('page') ?? '1';
      const topRated = url.searchParams.get('sort_by') === 'vote_average.desc';
      const providers = url.searchParams.get('with_watch_providers');
      const genre = url.searchParams.get('with_genres');
      const spanish = url.searchParams.get('with_origin_country') === 'ES';
      const filtered = providers === '8'
        ? { ...MOVIE, id: 4, title: 'Streaming Movie', original_title: 'Streaming Movie', release_date: '2002-01-01' }
        : genre === '28'
          ? { ...MOVIE, id: 5, title: 'Action Movie', original_title: 'Action Movie', release_date: '2001-01-01' }
          : undefined;
      const results = filtered
        ? [MOVIE, filtered]
        : spanish ? [SPANISH_MOVIE]
          : page === '2' ? [MOVIE, benchMovie(BENCH_MOVIE_ID + 1)] : topRated ? [MOVIE, benchMovie(BENCH_MOVIE_ID + 2)] : [MOVIE];
      return send({ page: Number(page), total_pages: filtered || spanish ? 1 : 2, results });
    }
    if (path === '/discover/tv') return send({ page: 1, total_pages: 1, results: [url.searchParams.get('with_origin_country') === 'ES' ? SPANISH_SERIES : SERIES] });
    // The filters of the discovery page.
    if (path === '/genre/movie/list') return send({ genres: [{ id: 28, name: 'Action' }, { id: 35, name: 'Comedy' }] });
    if (path === '/genre/tv/list') return send({ genres: [{ id: 10759, name: 'Action & Adventure' }, { id: 35, name: 'Comedy' }] });
    if (path === '/configuration/countries') return send([{ iso_3166_1: 'US', english_name: 'United States', native_name: 'United States' }, { iso_3166_1: 'ES', english_name: 'Spain', native_name: 'España' }]);
    // Spain has one service more than the other countries.
    if (path === '/watch/providers/movie' || path === '/watch/providers/tv') {
      const spain = url.searchParams.get('watch_region') === 'ES';
      return send({ results: [{ provider_id: 8, provider_name: 'Netflix', logo_path: null, display_priority: 1 }, ...(spain ? [{ provider_id: 9, provider_name: 'Movistar', logo_path: null, display_priority: 2 }] : [])] });
    }
    if (path === '/tv/1/watch/providers') return send(netflixIn('US'));
    if (path === '/movie/2/watch/providers') return send(netflixIn('ES'));
    if (path === '/tv/3/watch/providers') return send({ results: {} });
    if (path === '/movie/2/credits') return send({ cast: [{ id: 11, name: 'Actor One', character: 'Role One', profile_path: null }, { id: 12, name: 'Actor Two', character: 'Role Two', profile_path: null }] });
    // The series has no cast, so its page has no cast section.
    if (path === '/tv/1/credits') return send({ cast: [] });
    if (path === '/tv/3/credits') return send({ cast: [] });
    if (path === '/tv/3/recommendations') return send({ results: [] });
    if (path === '/person/11') return send({ id: 11, name: 'Actor One', also_known_as: ['Actor 1', 'Primer Actor'], popularity: 12.34, combined_credits: { cast: [{ ...MOVIE, media_type: 'movie' }, { ...SERIES, media_type: 'tv' }] } });
    if (path === '/movie/2/recommendations') return send({ results: [{ ...benchMovie(BENCH_MOVIE_ID + 1), media_type: 'movie' }] });
    if (path === '/tv/1/recommendations') return send({ results: [] });
    if (path === '/movie/6') return send(FOREIGN_MOVIE);
    if (path === '/movie/7') return send(NO_LANGUAGE_MOVIE);
    if (path === '/tv/7') return send(NO_LANGUAGE_SERIES);
    const id = Number(/^\/movie\/(\d+)$/.exec(path)?.[1]);
    const movie = id === 2 ? MOVIE : benchMovie(id);
    if (movie) {
      return send({ ...movie, ...(id === 2 ? MOVIE_NAME_FACTS : {}), status: 'Released', runtime: 100, vote_count: id === 2 ? 10 : 0, vote_average: 7.5, external_ids: { imdb_id: 'tt0000002' }, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 4, release_date: '2019-06-01T00:00:00.000Z' }] }] } });
    }
    if (path === '/tv/1') {
      return send({ ...SERIES, ...SHOW_NAME_FACTS, status: 'Returning Series', episode_run_time: [45], vote_count: 10, vote_average: 8.1, external_ids: { tvdb_id: 55, imdb_id: 'tt0000001' }, seasons: [{ season_number: 1, episode_count: EPISODES.length, air_date: '2020-01-01' }] });
    }
    if (path === '/tv/1/season/1') return send({ episodes: EPISODES });
    if (path === '/tv/3') {
      const seasons = [
        { season_number: 1, episode_count: TWO_SEASONS_EPISODES[1].length, air_date: '2021-01-01' },
        { season_number: 2, episode_count: TWO_SEASONS_EPISODES[2].length, air_date: '2021-02-01', name: url.searchParams.get('language') === 'es' ? 'El regreso' : 'The Return', vote_average: 8.4 },
      ];
      return send({ ...TWO_SEASONS, ...TWO_SEASONS_FACTS, status: 'Ended', episode_run_time: [45], vote_count: 0, vote_average: 0, external_ids: {}, seasons });
    }
    if (path === '/tv/3/season/1') return send({ episodes: TWO_SEASONS_EPISODES[1] });
    if (path === '/tv/3/season/2') return send({ episodes: TWO_SEASONS_EPISODES[2] });
    if (path === '/tv/9') {
      return send({ ...LONG_SEASON, status: 'Ended', episode_run_time: [45], vote_count: 0, vote_average: 0, external_ids: {}, seasons: [{ season_number: 1, episode_count: 12, air_date: '2021-01-01', name: 'Awakening & The Daoyuan Class', vote_average: 8 }] });
    }
    if (path === '/tv/9/season/1') return send({ episodes: TWO_SEASONS_EPISODES[1] });
    if (path === '/find/55') return send({ tv_results: [{ ...SERIES }] });
    send({ status_message: 'Not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

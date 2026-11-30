// A fake of the search that gives the Rotten Tomatoes scores. The end-to-end fake uses the same hits.
export const RT_MOVIE = { title: 'Movie Name', releaseYear: 2019, vanity: 'movie_name', rottenTomatoes: { criticsScore: 91, audienceScore: 85, certifiedFresh: true } };
export const RT_SHOW = { title: 'Show Name', releaseYear: 2020, vanity: 'show_name', rottenTomatoes: { criticsScore: 72, audienceScore: 55, certifiedFresh: true } };

// The scores that ladarr gives for those two hits.
export const MOVIE_RATINGS = { title: 'Movie Name', year: 2019, url: 'https://www.rottentomatoes.com/m/movie_name', criticsRating: 'Certified Fresh', criticsScore: 91, audienceRating: 'Upright', audienceScore: 85 };
export const SHOW_RATINGS = { title: 'Show Name', year: 2020, url: 'https://www.rottentomatoes.com/tv/show_name', criticsRating: 'Fresh', criticsScore: 72, audienceRating: 'Spilled', audienceScore: 55 };

// The answer does not depend on the query, so a test checks the query on `calls`.
export function createRtFixture() {
  const calls: { url: string; init: RequestInit }[] = [];
  const state = { outage: false, hits: [RT_MOVIE, RT_SHOW] as unknown[] };
  const send = (async (input: URL | string, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ results: [{ index: 'content_rt', hits: state.hits }] }), { status: state.outage ? 503 : 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: send, calls, state };
}

// A fault in the code under test must not send a request to the real host, so only local requests leave a test.
// The result puts the real fetch back.
export function blockOutside() {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname !== '127.0.0.1') throw new Error(`A test sent a request to ${hostname}.`);
    return real(input, init);
  };
  return () => void (globalThis.fetch = real);
}

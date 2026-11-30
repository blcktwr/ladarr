// The request and the match of the titles come from server/api/rating/rottentomatoes.ts of Seerr.
//
// MIT License
//
// Copyright (c) 2020 sct
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { join } from 'node:path';
import type { RottenTomatoesRatings } from '@ladarr/shared/types';
import cacache from 'cacache';
import { outboundFetch } from '../core/http.ts';
import { log } from '../core/log.ts';
import type { RottenTomatoesOptions, TitleMeta } from '../types.ts';

// The public search key that the pages of Rotten Tomatoes use.
const HEADERS = {
  'content-type': 'application/json',
  'x-algolia-application-id': '79FRDP12PN',
  'x-algolia-api-key': '175588f6e5f8319b27702e4cc4013561',
};
const MIN_SCORE = 0.175;

type Query = Pick<TitleMeta, 'mediaType' | 'title' | 'year'>;
// A hit is outside data. Only these three fields are sure after the check.
type Hit = { title: string; vanity: string; releaseYear: number; aka?: unknown; titles?: unknown; rottenTomatoes?: any };

export function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const taken: boolean[] = [];
  const first: string[] = [];
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - reach); j <= Math.min(b.length - 1, i + reach); j++) {
      if (taken[j] || a[i] !== b[j]) continue;
      taken[j] = true;
      first.push(a[i]!);
      break;
    }
  }
  const matches = first.length;
  if (!matches) return 0;
  const second = b.split('').filter((_, j) => taken[j]);
  const transpositions = first.filter((letter, i) => letter !== second[i]).length / 2;
  return (matches / a.length + matches / b.length + (matches - transpositions) / matches) / 3;
}

const normalize = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '');
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
const isHit = (value: any): value is Hit => typeof value?.title === 'string' && typeof value.vanity === 'string' && typeof value.releaseYear === 'number';

function scoreOf(hit: Hit, { title, year }: Query) {
  const wanted = normalize(title);
  const names = [hit.title, ...texts(hit.aka), ...texts(hit.titles)].map((name, index) => {
    const found = normalize(name);
    // An alias counts less than the primary title.
    return (found === wanted ? 1 : jaro(found, wanted) * 0.25) * (index ? 0.8 : 1);
  });
  const age = year === null ? 1 : Math.max(0, 1 - Math.abs(hit.releaseYear - year) * 0.4);
  return Math.max(...names) * age * (hit.rottenTomatoes ? 1 : 0.5);
}

const isScore = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;

function ratingsOf(hits: unknown[], query: Query): RottenTomatoesRatings | null {
  let best: Hit | undefined;
  let top = MIN_SCORE;
  for (const hit of hits.filter(isHit)) {
    const score = scoreOf(hit, query);
    if (score > top) [best, top] = [hit, score];
  }
  if (!best?.rottenTomatoes) return null;
  const { criticsScore, audienceScore, certifiedFresh } = best.rottenTomatoes;
  const movie = query.mediaType === 'movie';
  return {
    title: best.title,
    year: best.releaseYear,
    url: `https://www.rottentomatoes.com/${movie ? 'm' : 'tv'}/${encodeURIComponent(best.vanity)}`,
    ...(isScore(criticsScore) ? { criticsRating: movie && certifiedFresh ? 'Certified Fresh' : criticsScore >= 60 ? 'Fresh' : 'Rotten', criticsScore } : {}),
    ...(isScore(audienceScore) ? { audienceRating: audienceScore >= 60 ? 'Upright' : 'Spilled', audienceScore } : {}),
  };
}

export function createRottenTomatoes({
  cacheDir,
  fetch: fetchImpl = fetch,
  url = 'https://79frdp12pn-dsn.algolia.net/1/indexes/*/queries',
  timeoutMs = 10_000,
  ttlMs = 12 * 60 * 60_000,
  enabled = () => true,
}: RottenTomatoesOptions) {
  const send = outboundFetch('Rotten Tomatoes', fetchImpl);
  // The entries share the data cache of TMDB, so its size, clear, and sweep include them.
  const folder = join(cacheDir, 'data');

  async function request({ mediaType, title }: Query): Promise<unknown[]> {
    // The search finds a movie better without the word "the".
    const query = mediaType === 'movie' ? title.replace(/\bthe\b ?/gi, '') : title;
    const filters = encodeURIComponent(`isEmsSearchable=1 AND type:"${mediaType}"`);
    const body = JSON.stringify({ requests: [{ indexName: 'content_rt', query, params: `filters=${filters}&hitsPerPage=20` }] });
    const res = await send(url, { method: 'POST', headers: HEADERS, body, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Rotten Tomatoes answered ${res.status}`);
    const answer = (await res.json()) as any;
    const hits = answer?.results?.find((result: any) => result?.index === 'content_rt')?.hits;
    if (!Array.isArray(hits)) throw new Error('Rotten Tomatoes sent an answer without hits');
    return hits;
  }

  // A cache that does not operate does not stop a request. A missing entry is not a failure.
  async function load(key: string) {
    if (!enabled()) return;
    try {
      const entry = await cacache.get(folder, key);
      return Date.now() - entry.metadata.at < ttlMs ? (JSON.parse(entry.data.toString()) as RottenTomatoesRatings | null) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read the cache', { error });
    }
  }

  async function store(key: string, ratings: RottenTomatoesRatings | null) {
    if (!enabled()) return;
    try {
      await cacache.put(folder, key, JSON.stringify(ratings), { metadata: { at: Date.now() } });
    } catch (error) {
      log.warn('could not write the cache', { error });
    }
  }

  return {
    // The scores of the title, or null if Rotten Tomatoes has none or does not answer.
    async ratings(title: Query): Promise<RottenTomatoesRatings | null> {
      if (!title.title) return null;
      const key = `rt:${title.mediaType}:${title.year}:${title.title}`;
      const cached = await load(key);
      if (cached !== undefined) return cached;
      let ratings: RottenTomatoesRatings | null;
      try {
        ratings = ratingsOf(await request(title), title);
      } catch (error) {
        log.warn('could not get the Rotten Tomatoes scores', { error });
        return null;
      }
      await store(key, ratings);
      return ratings;
    },
  };
}

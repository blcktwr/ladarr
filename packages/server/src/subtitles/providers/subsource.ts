import { normalizeTitle } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { bytesOf, codeOf, getWithKey, NO_FLAGS, slugOf } from './shared.ts';

const API = 'https://api.subsource.net/api/v1';
// The names of the service that are not the ones of slugOf().
const NAMES: Record<string, string> = { gd: 'gaelic', ps: 'pushto', pt: 'portuguese,brazilian_portuguese', tl: 'tagalog', zh: 'chinese_bg_code' };
// The most pages of 100 results that one search reads.
const PAGES = 3;

type Title = { movieId: number; title: string; releaseYear: number; season?: number | null };
type Item = { subtitleId: number; language: string; releaseInfo: string[]; hearingImpaired?: boolean; foreignParts?: boolean };

const send = (context: SubtitleContext, path: string, params: Record<string, string> = {}) =>
  getWithKey('SubSource', context, new URL(`${API}/${path}?${new URLSearchParams(params)}`), new URL(API).origin, {
    'X-API-Key': String(context.settings.apikey ?? ''),
  });

// The id of the movie, or of the season of the series.
async function idOf(query: SubtitleQuery, context: SubtitleContext) {
  const season: Record<string, string> = query.season === null ? {} : { season: String(query.season) };
  const titles = async (params: Record<string, string>) =>
    ((await (await send(context, 'movies/search', { ...params, ...season })).json()) as { data: Title[] }).data.filter(
      (item) => query.season === null || (item.season ?? query.season) === query.season,
    );
  if (query.imdbId) {
    const [found] = await titles({ searchType: 'imdb', imdb: query.imdbId });
    if (found) return found.movieId;
  }
  const wanted = normalizeTitle(query.title);
  // The year of a season is not the year of its series.
  return (await titles({ searchType: 'text', q: query.title })).find(
    (item) => normalizeTitle(item.title) === wanted && (query.media === 'tv' || !query.year || Number(item.releaseYear) === query.year),
  )?.movieId;
}

export const subsource: SubtitleProvider = {
  id: 'subsource',
  name: 'SubSource',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [{ key: 'apikey', type: 'text', secret: true }],
  async search(query, context) {
    const id = await idOf(query, context);
    if (id === undefined) return [];
    const language = query.languages.map((code) => NAMES[code] ?? slugOf(code)).join(',');
    const items: Item[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const response = await send(context, 'subtitles', { movieId: String(id), language, limit: '100', page: String(page) });
      const body = (await response.json()) as { data: Item[]; pagination?: { pages: number } };
      items.push(...body.data);
      if (page >= (body.pagination?.pages ?? 1)) break;
    }
    return items.flatMap((item) => {
      const code = codeOf(item.language);
      // A forced subtitle has the foreign lines only.
      if (!code || !query.languages.includes(code) || item.foreignParts) return [];
      const download = async () => bytesOf(await send(context, `subtitles/${item.subtitleId}/download`));
      return item.releaseInfo.map((release) => ({ ...NO_FLAGS, language: code, release, hearingImpaired: Boolean(item.hearingImpaired), download }));
    });
  },
};

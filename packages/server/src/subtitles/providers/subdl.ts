import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { languageCode } from '../files.ts';
import { bytesOf, getWithKey, NO_FLAGS } from './shared.ts';

const API = 'https://api.subdl.com/api/v1/subtitles';
const FILES = 'https://dl.subdl.com';
// The languages that the service splits by variant.
const CODES: Record<string, string> = { pt: 'PT,BR_PT', zh: 'ZH,ZH_BG' };
// The most pages of 30 results that one search reads.
const PAGES = 2;

type Item = {
  language: string;
  release_name: string;
  releases?: string[];
  url: string;
  hi?: boolean;
  ai_translated?: boolean;
  season?: number | null;
  episode?: number | null;
  full_season?: boolean;
  episode_from?: number | null;
  episode_end?: number | null;
};

async function itemsOf(context: SubtitleContext, params: Record<string, string>) {
  const url = new URL(API);
  url.search = String(new URLSearchParams({ api_key: String(context.settings.api_key ?? ''), ...params }));
  const items: Item[] = [];
  for (let page = 1; page <= PAGES; page++) {
    if (page > 1) url.searchParams.set('page', String(page));
    const response = await getWithKey('SubDL', context, url, url.origin);
    const body = (await response.json()) as { status: boolean; error?: string; subtitles?: Item[]; totalPages?: number };
    if (!body.status && !/can't find/i.test(body.error ?? '')) throw new Error(`SubDL did not do the search: ${body.error}`);
    items.push(...(body.subtitles ?? []));
    if (page >= (body.totalPages ?? 1)) break;
  }
  return items;
}

async function search(query: SubtitleQuery, context: SubtitleContext) {
  const params = {
    type: query.media,
    languages: query.languages.map((language) => CODES[language] ?? language.toUpperCase()).join(','),
    subs_per_page: '30',
    releases: '1',
    ...(query.imdbId ? { imdb_id: query.imdbId } : { tmdb_id: String(query.tmdbId) }),
  };
  if (query.media === 'movie') return itemsOf(context, params);
  const season = { ...params, season_number: String(query.season) };
  const items = await itemsOf(context, { ...season, episode_number: String(query.episode) });
  // A season pack has no episode, so the search for the episode can miss it.
  return items.length ? items : itemsOf(context, season);
}

export const subdl: SubtitleProvider = {
  id: 'subdl',
  name: 'SubDL',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [
    { key: 'api_key', type: 'text', secret: true },
    { key: 'include_ai_translated', type: 'switch' },
  ],
  async search(query, context) {
    const items = await search(query, context);
    return items.flatMap((item) => {
      const language = item.language === 'BR_PT' ? 'pt' : languageCode(item.language.toLowerCase());
      if (!language || !query.languages.includes(language)) return [];
      if (item.ai_translated && !context.settings.include_ai_translated) return [];
      const range = Boolean(item.episode_from && item.episode_end && item.episode_from !== item.episode_end);
      if (range && query.episode !== null && (query.episode < item.episode_from! || query.episode > item.episode_end!)) return [];
      const download = async () => {
        const key = { 'x-api-key': String(context.settings.api_key ?? '') };
        return bytesOf(await getWithKey('SubDL', context, new URL(item.url, FILES), FILES, key));
      };
      return (item.releases?.length ? item.releases : [item.release_name]).map((release) => ({
        ...NO_FLAGS,
        language,
        release,
        season: query.media === 'tv' ? (item.season ?? null) : null,
        episode: query.media === 'tv' && !range && !item.full_season ? (item.episode ?? null) : null,
        hearingImpaired: Boolean(item.hi),
        machine: Boolean(item.ai_translated),
        download,
      }));
    });
  },
};

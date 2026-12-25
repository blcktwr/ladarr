import type { SubtitleContext, SubtitleProvider } from '../../types.ts';
import { bytesOf, get, NO_FLAGS } from './shared.ts';

const API = 'https://subx-api.duckdns.org/api/subtitles';

type Item = { id: string; title: string; description?: string; season: number | null; episode: number | null };

const send = (context: SubtitleContext, path: string) =>
  get('SubX', context, `${API}/${path}`, { Authorization: `Bearer ${context.settings.api_key ?? ''}` });

async function itemsOf(context: SubtitleContext, params: Record<string, string>) {
  return ((await (await send(context, `search?${new URLSearchParams(params)}`)).json()) as { items: Item[] }).items;
}

export const subx: SubtitleProvider = {
  id: 'subx',
  name: 'SubX',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [{ key: 'api_key', type: 'text', secret: true }],
  async search(query, context) {
    // The service has Spanish only.
    if (!query.languages.includes('es')) return [];
    const params: Record<string, string> = {
      video_type: query.media === 'tv' ? 'episode' : 'movie',
      limit: '200',
      ...(query.imdbId ? { imdb_id: query.imdbId } : { title: query.title }),
      ...(query.year ? { year: String(query.year) } : {}),
    };
    if (query.season !== null) params.season = String(query.season);
    let items = await itemsOf(context, query.episode === null ? params : { ...params, episode: String(query.episode) });
    // A season pack has no episode, so the search for the episode does not give it.
    if (!items.length && query.episode !== null) items = (await itemsOf(context, params)).filter((item) => item.episode === null);
    return items.map((item) => ({
      ...NO_FLAGS,
      language: 'es',
      release: item.description || item.title,
      season: item.season,
      episode: item.episode,
      download: async () => bytesOf(await send(context, `${encodeURIComponent(item.id)}/download`)),
    }));
  },
};

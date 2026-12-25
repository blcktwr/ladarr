import type { SubtitleContext, SubtitleProvider } from '../../types.ts';
import { AGENT, bytesOf, check, codeOf, get, NO_FLAGS, textOf } from './shared.ts';

const BASE = 'https://yifysubtitles.ch';

async function download(context: SubtitleContext, link: string) {
  const referer = new URL(link, BASE);
  const page = await (await get('YIFY', context, referer)).text();
  const href = /<a [^>]*download-subtitle[^>]*href="([^"]+)"/.exec(page)?.[1];
  if (!href) throw new Error('YIFY gave no link to the file.');
  return bytesOf(await get('YIFY', context, new URL(href, BASE), { Referer: referer.href }));
}

export const yifysubtitles: SubtitleProvider = {
  id: 'yifysubtitles',
  name: 'YIFY',
  media: ['movie'],
  interval: 1000,
  fields: [],
  async search(query, context) {
    if (!query.imdbId) return [];
    const response = await context.fetch(`${BASE}/movie-imdb/${query.imdbId}`, { headers: { 'User-Agent': AGENT } });
    // The site does not have the movie.
    if (response.status === 404) return [];
    const page = await (await check('YIFY', response)).text();
    const rows = [...page.matchAll(/<tr data-id="\d+">[\s\S]*?<\/tr>/g)].map(([row]) => ({
      row,
      rating: Number(/class="label[^"]*">(-?\d+)</.exec(row)?.[1] ?? 0),
    }));
    return rows
      .sort((a, b) => b.rating - a.rating)
      .flatMap(({ row }) => {
        const language = codeOf(/class="sub-lang">([^<]*)</.exec(row)?.[1] ?? '');
        const [, link, label] = /<a href="(\/subtitles\/[^"]+)">([\s\S]*?)<\/a>/.exec(row) ?? [];
        if (!language || !query.languages.includes(language) || !link) return [];
        return [{
          ...NO_FLAGS,
          language,
          release: textOf(label!).replace(/^subtitle /, ''),
          hearingImpaired: row.includes('hi-subtitle'),
          download: () => download(context, link),
        }];
      });
  },
};

import { normalizeTitle } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider } from '../../types.ts';
import { bytesOf, get, markerOf, NO_FLAGS, releaseOf, textOf } from './shared.ts';

const BASE = 'https://www.subtitulamos.tv';
// The first word of the name of each language of the site.
const LANGUAGES: Record<string, string> = { English: 'en', Español: 'es', Français: 'fr', Català: 'ca', Galego: 'gl' };

const send = (context: SubtitleContext, path: string) => get('Subtitulamos', context, new URL(path, BASE));

export const subtitulamostv: SubtitleProvider = {
  id: 'subtitulamostv',
  name: 'Subtitulamos',
  media: ['tv'],
  interval: 1000,
  fields: [],
  async search(query, context) {
    const response = await send(context, `/search/query?${new URLSearchParams({ q: query.title })}`);
    const shows = (await response.json()) as { show_id: number; show_name: string }[];
    const wanted = normalizeTitle(query.title);
    const show = shows.find((item) => normalizeTitle(item.show_name) === wanted);
    if (!show) return [];

    // The page of the show is one of its episodes, with links to the other seasons and episodes.
    let page = await (await send(context, `/shows/${show.show_id}`)).text();
    for (const [list, number] of [['season-choices', query.season], ['episode-choices', query.episode]] as const) {
      const choices = new RegExp(`id="${list}"[\\s\\S]*?</div>`).exec(page)?.[0] ?? '';
      const choice = [...choices.matchAll(/<a href="([^"]+)" class="choice ([^"]*)">\s*(\d+)\s*</g)].find((match) => Number(match[3]) === number);
      if (!choice) return [];
      if (!choice[2]!.includes('selected')) page = await (await send(context, choice[1]!)).text();
    }

    return page
      .split('language-name"')
      .slice(1)
      .flatMap((block) => {
        const language = LANGUAGES[/>\s*([^\s<]+)/.exec(block)?.[1] ?? ''];
        if (!language || !query.languages.includes(language)) return [];
        return block
          .split('class="version-container')
          .slice(1)
          .flatMap((version) => {
            // A translation that is not complete has no download link.
            const href = /href="(\/subtitles\/\d+\/download)"/.exec(version)?.[1];
            if (!href) return [];
            const download = async () => bytesOf(await send(context, href));
            const releases = textOf(/class="text tiny spaced bold">([^<]*)</.exec(version)?.[1] ?? '');
            // One version can be for some releases, with "/" between them.
            return releases.split('/').map((release) => ({
              ...NO_FLAGS,
              language,
              release: releaseOf(`${query.title} ${markerOf(query)}`, release.trim()),
              season: query.season,
              episode: query.episode,
              download,
            }));
          });
      });
  },
};

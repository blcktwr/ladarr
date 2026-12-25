import type { SubtitleContext, SubtitleProvider } from '../../types.ts';
import { languageCode } from '../files.ts';
import { bytesOf, get, markerOf, NO_FLAGS, showOf, textOf } from './shared.ts';

const BASE = 'https://www.tvsubtitles.net';
// The flags of the site that are not the code of their language.
const FLAGS: Record<string, string> = { br: 'pt', cn: 'zh', cz: 'cs', gr: 'el', jp: 'ja', kr: 'ko', ua: 'uk' };

const pageOf = async (context: SubtitleContext, path: string) => (await get('TVSubtitles', context, `${BASE}/${path}`)).text();

async function download(context: SubtitleContext, id: string) {
  // A script of the page builds the address of the file from some parts.
  const page = await pageOf(context, `download-${id}.html`);
  const path = [...page.matchAll(/var s\d\s*=\s*'([^']*)'/g)].map((match) => match[1]).join('');
  if (!path) throw new Error('TVSubtitles gave no link to the file.');
  return bytesOf(await get('TVSubtitles', context, new URL(path, `${BASE}/`)));
}

export const tvsubtitles: SubtitleProvider = {
  id: 'tvsubtitles',
  name: 'TVSubtitles',
  media: ['tv'],
  interval: 1000,
  fields: [],
  async search(query, context) {
    const list = await pageOf(context, 'tvshows.html');
    const shows = [...list.matchAll(/href="tvshow-(\d+)-\d+\.html"><b>([^<]*)<\/b>([\s\S]*?)<\/tr>/g)].map(([, id, label, rest]) => ({
      id: id!,
      name: textOf(label!).replace(/\s*\([^)]*\)$/, ''),
      year: Number(/<td>(\d{4})-/.exec(rest!)?.[1]) || undefined,
    }));
    const show = showOf(shows, query);
    if (!show) return [];

    const season = await pageOf(context, `tvshow-${show.id}-${query.season}.html`);
    const link = new RegExp(`<td>${query.season}x0*${query.episode}</td>\\s*<td[^>]*><a href="(episode-\\d+\\.html)"`).exec(season)?.[1];
    if (!link) return [];

    const page = await pageOf(context, link);
    return page
      .split('href="/subtitle-')
      .slice(1)
      .flatMap((block) => {
        const id = /^\d+/.exec(block)?.[0];
        const flag = /images\/flags\/(\w+)\.gif/.exec(block)?.[1];
        const language = flag ? (FLAGS[flag] ?? languageCode(flag)) : null;
        if (!id || !language || !query.languages.includes(language)) return [];
        const field = (name: string) => textOf(new RegExp(`<p [^>]*title="${name}"[^>]*>\\s*<img[^>]*>([^<]*)`).exec(block)?.[1] ?? '');
        const [rip, group] = [field('rip'), field('release')];
        const release = [query.title, markerOf(query), rip].filter(Boolean).join(' ') + (group && `-${group}`);
        return [{ ...NO_FLAGS, language, release, season: query.season, episode: query.episode, download: () => download(context, id) }];
      });
  },
};

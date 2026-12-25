import { normalizeTitle, parseRelease } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { languageCode } from '../files.ts';
import { bytesOf, codeOf, get, markerOf, NO_FLAGS, textOf } from './shared.ts';

const BASE = 'https://www.subtitlecat.com/';
// One request reads each result, so a search reads only the first ones.
const PAGES = 5;

const send = (context: SubtitleContext, path: string) => get('Subtitlecat', context, new URL(path, BASE));

// The search answers other titles too.
function isVideo(release: string, query: SubtitleQuery) {
  const parsed = parseRelease(release);
  if (normalizeTitle(parsed.title) !== normalizeTitle(query.title)) return false;
  if (query.media === 'movie') return parsed.year === null || parsed.year === query.year;
  return parsed.season === query.season && parsed.episodes.includes(query.episode!);
}

export const subtitlecat: SubtitleProvider = {
  id: 'subtitlecat',
  name: 'Subtitlecat',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [{ key: 'include_machine_translated', type: 'switch' }],
  async search(query, context) {
    const term = `${query.title} ${query.media === 'tv' ? markerOf(query) : (query.year ?? '')}`.trim();
    const list = await (await send(context, `index.php?${new URLSearchParams({ search: term })}`)).text();
    const machines = Boolean(context.settings.include_machine_translated);
    // The site translates each upload by machine to all the other languages. The search page names the language of
    // the upload.
    const uploads = [...list.matchAll(/<a href="(subs\/[^"]+)">([^<]*)<\/a>(?:\s*\(translated from ([^<]+)\))?/g)]
      .map(([, href, label, from]) => ({ href: href!, release: textOf(label!), source: from ? codeOf(from) : null }))
      .filter(({ release, source }) => isVideo(release, query) && (machines || source === null || query.languages.includes(source)))
      .slice(0, PAGES);

    const results = [];
    for (const { href, release, source } of uploads) {
      const page = await (await send(context, href)).text();
      for (const [, code, file] of page.matchAll(/<a id="download_([^"]+)"[^>]*?href="([^"]+)"/g)) {
        const language = languageCode(code!);
        const machine = source !== null && language !== source;
        if (!language || !query.languages.includes(language) || (machine && !machines)) continue;
        // A "#" or a "?" in a file name is not the end of the path.
        const download = async () => bytesOf(await send(context, file!.replace(/[#?]/g, encodeURIComponent)));
        results.push({ ...NO_FLAGS, language, release, machine, download });
      }
    }
    return results;
  },
};

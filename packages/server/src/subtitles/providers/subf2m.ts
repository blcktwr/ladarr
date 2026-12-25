import { normalizeTitle } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { AGENT, bytesOf, check, codeOf, get, NO_FLAGS, slugOf, textOf } from './shared.ts';

const BASE = 'https://subf2m.co';
const SEASONS = 'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth'.split(' ');
// The site has two lists for Portuguese.
const SLUGS: Record<string, string[]> = { pt: ['portuguese', 'brazillian-portuguese'] };

const headersOf = (context: SubtitleContext) => ({ 'User-Agent': String(context.settings.user_agent || AGENT) });
const send = (context: SubtitleContext, path: string) => get('Subf2m', context, `${BASE}${path}`, headersOf(context));
const pageOf = async (context: SubtitleContext, path: string) => (await send(context, path)).text();

// The pages of the movie, or of the season, that have the title. The one with the most subtitles is first.
async function titlesOf(query: SubtitleQuery, context: SubtitleContext) {
  const page = await pageOf(context, `/subtitles/searchbytitle?${new URLSearchParams({ query: query.title, l: '' })}`);
  const wanted = normalizeTitle(query.title);
  const season = query.season === null ? [] : [SEASONS[query.season - 1], String(query.season)];
  return [...page.matchAll(/<a href="(\/subtitles\/[^"]+)">([^<]*)<\/a>\s*<\/div>(?:\s*<div class="subtle count">\s*(\d+))?/g)]
    .filter((match) => {
      const label = textOf(match[2]!);
      if (query.media === 'movie') {
        const [, title, year] = /^(.*?)\s*\((\d{4})\)$/.exec(label) ?? [];
        return title !== undefined && normalizeTitle(title) === wanted && Number(year) === query.year;
      }
      // "Title - First Season (year)"
      const [, title, number] = /^(.*?)\s*[-(]\s*(\w+) (?:season|series)\b/i.exec(label) ?? [];
      return title !== undefined && normalizeTitle(title) === wanted && season.includes(number!.toLowerCase());
    })
    .filter((match) => match[3] !== '0')
    .sort((a, b) => Number(b[3] ?? 0) - Number(a[3] ?? 0))
    .map((match) => match[1]!);
}

async function download(context: SubtitleContext, path: string) {
  const href = /href="(\/subtitles\/[^"]+\/download)"/.exec(await pageOf(context, path))?.[1];
  if (!href) throw new Error('Subf2m gave no link to the file.');
  return bytesOf(await send(context, href));
}

async function resultsOf(query: SubtitleQuery, context: SubtitleContext, title: string) {
  const results = [];
  for (const slug of query.languages.flatMap((language) => SLUGS[language] ?? [slugOf(language)])) {
    const response = await context.fetch(`${BASE}${title}/${slug}`, { headers: headersOf(context) });
    // The title has no list for the language.
    if (response.status === 404) continue;
    const page = await (await check('Subf2m', response)).text();
    const imdbId = /class="imdb" href="[^"]*\/title\/(tt\d+)/.exec(page)?.[1];
    if (imdbId && query.imdbId && imdbId !== query.imdbId) return [];
    for (const item of page.split("<li class='item").slice(1)) {
      const path = /href='(\/subtitles\/[^']+\/\d+)'/.exec(item)?.[1];
      const releases = /class='scrolllist'>([\s\S]*?)<\/ul>/.exec(item)?.[1];
      if (!path || !releases) continue;
      for (const [, release] of releases.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
        results.push({ ...NO_FLAGS, language: codeOf(slug)!, release: textOf(release!), download: () => download(context, path) });
      }
    }
  }
  return results;
}

export const subf2m: SubtitleProvider = {
  id: 'subf2m',
  name: 'Subf2m',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [
    { key: 'user_agent', type: 'text' },
    { key: 'verify_ssl', type: 'switch', default: true },
  ],
  async search(query, context) {
    // Some titles have some pages. The first one with a subtitle is good.
    for (const title of (await titlesOf(query, context)).slice(0, 3)) {
      const results = await resultsOf(query, context, title);
      if (results.length) return results;
    }
    return [];
  },
};

import { normalizeTitle } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { bytesOf, get, markerOf, NO_FLAGS, showName, showOf, textOf } from './shared.ts';

// The address with www answers a redirect.
const BASE = 'https://feliratok.eu/index.php';
const LANGUAGES: Record<string, string> = { Magyar: 'hu', Angol: 'en' };

type Item = { language: string; nev: string; felirat: string; evadpakk: string };
type Found = { id: string; language: string; releases: string; video: string; season: number | null; episode: number | null };

const send = (context: SubtitleContext, params: Record<string, string>) =>
  get('SuperSubtitles', context, `${BASE}?${new URLSearchParams(params)}`);

async function movieResults(query: SubtitleQuery, context: SubtitleContext): Promise<Found[]> {
  const page = await (await send(context, { search: query.title, soriSorszam: '', nyelv: '', tab: 'film' })).text();
  const wanted = normalizeTitle(query.title);
  return page
    .split('id="vilagit"')
    .slice(1)
    .flatMap((row) => {
      const id = /action=letolt[^"]*?felirat=(\d+)/.exec(row)?.[1];
      // "Title (year) (release, release)"
      const [, title, year, releases] = /^(.*?) \((\d{4})\) \((.*)\)$/.exec(textOf(/class="eredeti">([^<]*)</.exec(row)?.[1] ?? '')) ?? [];
      // A forced subtitle has the foreign lines only.
      if (!id || !title || /szinkronoshoz|forced/i.test(row)) return [];
      if (normalizeTitle(title) !== wanted || Number(year) !== query.year) return [];
      const language = textOf(/<small>([^<]*)<\/small>/.exec(row)?.[1] ?? '');
      return [{ id, language, releases: releases!, video: `${title} ${year}`, season: null, episode: null }];
    });
}

// The subtitles of one episode, or of a season when there is no episode.
async function listOf(context: SubtitleContext, params: Record<string, string>) {
  const response = await send(context, { action: 'xbmc', ...params });
  // A list is an object with one field for each item. The service sometimes answers a bad JSON for an empty one.
  return Object.values((await response.json().catch(() => ({}))) as Record<string, Item>);
}

async function episodeResults(query: SubtitleQuery, context: SubtitleContext): Promise<Found[]> {
  const response = await send(context, { term: query.title, nyelv: '0', action: 'autoname' });
  const shows = ((await response.json()) as { name: string; ID: string }[]).map((item) => ({ id: item.ID, ...showName(item.name) }));
  const show = showOf(shows, query);
  if (!show) return [];
  const params = { sid: show.id, ev: String(query.season) };
  const wanted = (item: Item) => query.languages.includes(LANGUAGES[item.language] ?? '');
  let items = (await listOf(context, { ...params, rtol: String(query.episode) })).filter(wanted);
  // The search for an episode does not give the season packs.
  if (!items.length) items = (await listOf(context, params)).filter((item) => wanted(item) && item.evadpakk === '1');
  return items.map((item) => ({
    id: item.felirat,
    language: item.language,
    // "Title - 1x02 (release)" or "Title (Season 1) (release, release)"
    releases: /\(([^()]*)\)$/.exec(item.nev)?.[1] ?? '',
    video: `${query.title} ${item.evadpakk === '1' ? markerOf(query).slice(0, 3) : markerOf(query)}`,
    season: query.season,
    episode: item.evadpakk === '1' ? null : query.episode,
  }));
}

export const supersubtitles: SubtitleProvider = {
  id: 'supersubtitles',
  name: 'SuperSubtitles',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [],
  async search(query, context) {
    if (!query.languages.some((language) => Object.values(LANGUAGES).includes(language))) return [];
    const found = await (query.media === 'tv' ? episodeResults : movieResults)(query, context);
    return found.flatMap(({ id, language: label, releases, video, season, episode }) => {
      const language = LANGUAGES[label];
      if (!language || !query.languages.includes(language)) return [];
      const download = async () => bytesOf(await send(context, { action: 'letolt', felirat: id }));
      return releases.split(', ').map((release) => ({ ...NO_FLAGS, language, release: `${video} ${release}`, season, episode, download }));
    });
  },
};

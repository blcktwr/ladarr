import { normalizeTitle } from '../../library/grab/release.ts';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { QuotaError } from './quota.ts';
import { AGENT, bytesOf, codeOf, get, markerOf, NO_FLAGS, releaseOf, showName, showOf, textOf } from './shared.ts';

const BASE = 'https://www.addic7ed.com';
const DAY = 24 * 60 * 60_000;
// The cookie of each login.
const sessions = new Map<string, string>();
// shortcut: the count of the downloads is in memory, so a restart forgets it. The service still has its own limit.
const downloads: number[] = [];

type Row = { language: string; version: string; href: string; hearingImpaired: boolean; video: string; referer: string };

const agentOf = (context: SubtitleContext) => String(context.settings.user_agent || AGENT);

// The cookies of the browser, or else the ones of a login.
async function cookieOf(context: SubtitleContext, account: string) {
  const { cookies, username, password } = context.settings;
  if (cookies) return String(cookies).trim();
  const saved = sessions.get(account);
  if (saved) return saved;
  if (!username || !password) throw new Error('Addic7ed needs cookies, or a username and a password.');
  const response = await context.fetch(`${BASE}/dologin.php`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'User-Agent': agentOf(context), Referer: `${BASE}/login.php` },
    body: new URLSearchParams({ username: String(username), password: String(password), Submit: 'Log in', url: '', remember: 'true' }),
  });
  const cookie = response.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  // The login page has a CAPTCHA, which only a browser can answer.
  if (response.status !== 302 || !cookie) throw new Error('Addic7ed did not accept the login. Use the cookies of a browser.');
  sessions.set(account, cookie);
  return cookie;
}

async function load(context: SubtitleContext, path: string, referer = `${BASE}/`) {
  const account = JSON.stringify([context.settings.username, context.settings.password]);
  const request = async () =>
    get('Addic7ed', context, `${BASE}/${path}`, { Cookie: await cookieOf(context, account), 'User-Agent': agentOf(context), Referer: referer });
  const signedOut = (response: Response) => new URL(response.url).pathname === '/login.php';
  let response = await request();
  // The session of a login ends after some time.
  if (signedOut(response) && sessions.delete(account)) response = await request();
  if (signedOut(response)) throw new Error('The session of Addic7ed is not valid. Set new cookies.');
  return response;
}

const pageOf = async (context: SubtitleContext, path: string, referer?: string) => (await load(context, path, referer)).text();

async function episodeRows(query: SubtitleQuery, context: SubtitleContext): Promise<Row[]> {
  const list = await pageOf(context, 'shows.php');
  const shows = [...list.matchAll(/<a href="\/show\/(\d+)"[^>]*>([^<]*)<\/a>/g)].map(([, id, label]) => ({ id: id!, ...showName(textOf(label!)) }));
  const show = showOf(shows, query);
  if (!show) return [];
  const referer = `${BASE}/show/${show.id}`;
  const params = new URLSearchParams({ show: show.id, season: String(query.season), langs: '|' });
  const season = await pageOf(context, `ajax_loadShow.php?${params}`, referer);
  return [...season.matchAll(/<tr class="epeven[\s\S]*?<\/tr>/g)].flatMap(([row]) => {
    // Season, episode, title, language, version, state, hearing impaired, corrected, HD, download.
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((match) => match[1]!);
    const href = /href="(\/(?:original|updated)\/[^"]+)"/.exec(row)?.[1];
    // A percentage is a translation that is not complete.
    if (Number(cells[1]) !== query.episode || !href || cells[5]?.includes('%')) return [];
    return [{ language: textOf(cells[3]!), version: textOf(cells[4]!), href, hearingImpaired: textOf(cells[6] ?? '') !== '', video: `${query.title} ${markerOf(query)}`, referer }];
  });
}

async function movieRows(query: SubtitleQuery, context: SubtitleContext): Promise<Row[]> {
  const results = await pageOf(context, `search.php?${new URLSearchParams({ search: query.title })}`);
  const wanted = normalizeTitle(`${query.title} ${query.year}`);
  const id = [...results.matchAll(/<a href="movie\/(\d+)"[^>]*>([^<]*)<\/a>/g)].find((match) => normalizeTitle(textOf(match[2]!)) === wanted)?.[1];
  if (!id) return [];
  const referer = `${BASE}/movie/${id}`;
  const page = await pageOf(context, `movie/${id}`);
  // One table for each version of the video, with one row for each language.
  return page
    .split('class="NewsTitle"')
    .slice(1)
    .flatMap((table) => {
      const version = /folder_page\.png"[^>]*>\s*\S+\s+([^<]*?),/.exec(table)?.[1] ?? '';
      return table
        .split('class="language">')
        .slice(1)
        .flatMap((row) => {
          const state = /<b>([^<]*)/.exec(row)?.[1];
          const href = /href="(\/(?:original|updated)\/[^"]+)"/.exec(row)?.[1];
          if (!href || state?.includes('%')) return [];
          const language = textOf(row.slice(0, row.indexOf('<')));
          return [{ language, version: textOf(version), href, hearingImpaired: row.includes('Hearing Impaired'), video: `${query.title} ${query.year}`, referer }];
        });
    });
}

async function download(context: SubtitleContext, { href, referer }: Row) {
  while (downloads.length && downloads[0]! <= Date.now() - DAY) downloads.shift();
  if (downloads.length >= (context.settings.vip ? 80 : 40)) throw new QuotaError(downloads[0]! + DAY);
  const response = await load(context, href.slice(1), referer);
  // Over the limit of the day, the service answers a web page and not the file.
  if (response.headers.get('content-type')?.startsWith('text/html')) throw new QuotaError(Date.now() + DAY);
  downloads.push(Date.now());
  return bytesOf(response);
}

export const addic7ed: SubtitleProvider = {
  id: 'addic7ed',
  name: 'Addic7ed',
  media: ['movie', 'tv'],
  interval: 1000,
  fields: [
    { key: 'username', type: 'text' },
    { key: 'password', type: 'password', secret: true },
    { key: 'cookies', type: 'password', secret: true },
    { key: 'user_agent', type: 'text' },
    { key: 'vip', type: 'switch' },
  ],
  async search(query, context) {
    const rows = await (query.media === 'tv' ? episodeRows : movieRows)(query, context);
    return rows.flatMap((row) => {
      const language = codeOf(row.language);
      if (!language || !query.languages.includes(language)) return [];
      return [{
        ...NO_FLAGS,
        language,
        release: releaseOf(row.video, row.version),
        season: query.season,
        episode: query.episode,
        hearingImpaired: row.hearingImpaired,
        download: () => download(context, row),
      }];
    });
  },
};

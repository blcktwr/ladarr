import type { SubtitleContext, SubtitleProvider, SubtitleQuery } from '../../types.ts';
import { languageCode } from '../files.ts';
import { QuotaError } from './quota.ts';
import { AGENT, follow } from './shared.ts';

const API = 'https://api.opensubtitles.com/api/v1';

// The codes of the service for the languages that it splits by region.
const CODES: Record<string, string[]> = { es: ['ea', 'es', 'sp'], pt: ['pm', 'pt-br', 'pt-pt'], zh: ['zh-ca', 'zh-cn', 'zh-tw'] };
const languageOf = (code: string) => (code === 'ea' || code === 'sp' ? 'es' : code === 'pm' ? 'pt' : languageCode(code));

type Session = { token: string; api: string };
// A login gives a token for one day, and the service limits the logins.
const sessions = new Map<string, Session>();

type Attributes = {
  language: string;
  release?: string;
  hearing_impaired?: boolean;
  ai_translated?: boolean;
  machine_translated?: boolean;
  moviehash_match?: boolean;
  feature_details?: { season_number?: number; episode_number?: number };
  files?: { file_id: number; file_name?: string }[];
};

async function send(context: SubtitleContext, url: string, init: RequestInit = {}, token?: string) {
  const target = new URL(url);
  const headers = {
    'Api-Key': String(context.settings.api_key ?? ''),
    Accept: 'application/json',
    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const response = await follow('OpenSubtitles.com', context, target, target.origin, headers, init);
  // 406 is the daily limit of the account, and 429 is the limit of requests.
  if (response.status === 406 || response.status === 429) {
    const body = (await response.json().catch(() => ({}))) as { reset_time_utc?: string };
    const reset = Date.parse(body.reset_time_utc ?? '');
    throw new QuotaError(Number.isFinite(reset) ? reset : Date.now() + (response.status === 406 ? 60 * 60_000 : 60_000));
  }
  return response;
}

async function answerOf<T>(response: Response) {
  if (!response.ok) throw new Error(`OpenSubtitles.com answered with status ${response.status}.`);
  return (await response.json()) as T;
}

// Null for a provider with no account. The service then counts the downloads of the key.
async function login(context: SubtitleContext, account: string): Promise<Session | null> {
  const { username, password } = context.settings;
  if (!username || !password) return null;
  const saved = sessions.get(account);
  if (saved) return saved;
  const api = context.baseUrl ?? API;
  const body = await answerOf<{ token: string; base_url?: string }>(await send(context, `${api}/login`, { method: 'POST', body: JSON.stringify({ username, password }) }));
  // A VIP account has a host of its own. The address of the tests stays.
  const session = { token: body.token, api: !context.baseUrl && body.base_url ? `https://${body.base_url}/api/v1` : api };
  sessions.set(account, session);
  return session;
}

async function download(context: SubtitleContext, fileId: number) {
  const account = JSON.stringify([context.settings.api_key, context.settings.username, context.settings.password, context.baseUrl]);
  const request = async () => {
    const session = await login(context, account);
    return send(context, `${session?.api ?? context.baseUrl ?? API}/download`, { method: 'POST', body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }) }, session?.token);
  };
  let response = await request();
  // The token is too old.
  if (response.status === 401 && sessions.delete(account)) response = await request();
  const { link } = await answerOf<{ link: string }>(response);
  const file = await context.fetch(link, { headers: { 'User-Agent': AGENT } });
  if (!file.ok) throw new Error(`OpenSubtitles.com answered with status ${file.status}.`);
  return new Uint8Array(await file.arrayBuffer());
}

function parametersOf(query: SubtitleQuery, settings: SubtitleContext['settings']) {
  const params = new URLSearchParams({
    languages: query.languages.flatMap((language) => CODES[language] ?? [language]).sort().join(','),
    foreign_parts_only: 'exclude',
  });
  if (!settings.include_ai_translated) params.set('ai_translated', 'exclude');
  if (settings.include_machine_translated) params.set('machine_translated', 'include');
  if (settings.use_hash !== false && query.hash) params.set('moviehash', query.hash);
  const imdb = query.imdbId?.replace(/^tt0*/, '');
  // An episode is found by the id of its series.
  const prefix = query.media === 'tv' ? 'parent_' : '';
  params.set(`${prefix}${imdb ? 'imdb_id' : 'tmdb_id'}`, imdb || String(query.tmdbId));
  if (query.season !== null) params.set('season_number', String(query.season));
  if (query.episode !== null) params.set('episode_number', String(query.episode));
  // The service asks for sorted parameters, and answers a redirect to other requests.
  params.sort();
  return params;
}

export const opensubtitlescom: SubtitleProvider = {
  id: 'opensubtitlescom',
  name: 'OpenSubtitles.com',
  media: ['movie', 'tv'],
  interval: 250,
  fields: [
    { key: 'api_key', type: 'text', secret: true },
    { key: 'username', type: 'text' },
    { key: 'password', type: 'password', secret: true },
    { key: 'use_hash', type: 'switch', default: true },
    { key: 'include_ai_translated', type: 'switch' },
    { key: 'include_machine_translated', type: 'switch' },
  ],
  async search(query, context) {
    const url = `${context.baseUrl ?? API}/subtitles?${parametersOf(query, context.settings)}`;
    const { data } = await answerOf<{ data: { attributes: Attributes }[] }>(await send(context, url));
    return data.flatMap(({ attributes }) => {
      const language = languageOf(attributes.language.toLowerCase());
      const file = attributes.files?.[0];
      if (!language || !file) return [];
      return [{
        language,
        release: attributes.release || file.file_name || '',
        season: attributes.feature_details?.season_number ?? null,
        episode: attributes.feature_details?.episode_number ?? null,
        hashMatch: Boolean(attributes.moviehash_match),
        hearingImpaired: Boolean(attributes.hearing_impaired),
        machine: Boolean(attributes.ai_translated || attributes.machine_translated),
        download: () => download(context, file.file_id),
      }];
    });
  },
};

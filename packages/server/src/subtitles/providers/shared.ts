import { normalizeTitle } from '../../library/grab/release.ts';
import { codeOf } from '../../library/languages.ts';
import { APP_VERSION } from '../../system/version.ts';
import type { SubtitleContext, SubtitleQuery } from '../../types.ts';
import { QuotaError } from './quota.ts';

export const AGENT = `ladarr v${APP_VERSION}`;
export const NO_FLAGS = { hashMatch: false, hearingImpaired: false, machine: false };

// ---- Requests

// The time at which a service that answered 429 takes requests again.
async function resetOf(response: Response) {
  const body = (await response.json().catch(() => null)) as { resetAt?: string; retryAfter?: number } | null;
  // The header is a date, or seconds since 1970.
  const reset = response.headers.get('x-ratelimit-reset');
  const after = Number(response.headers.get('retry-after') ?? body?.retryAfter);
  const at = Date.parse(body?.resetAt ?? '') || (after > 0 && Date.now() + after * 1000) || Number(reset) * 1000 || Date.parse(reset ?? '');
  return at || Date.now() + 60_000;
}

export async function check(name: string, response: Response) {
  if (response.status === 429) throw new QuotaError(await resetOf(response));
  if (!response.ok) throw new Error(`${name} answered with status ${response.status}.`);
  return response;
}

export const get = async (name: string, context: SubtitleContext, url: string | URL, headers: Record<string, string> = {}) =>
  check(name, await context.fetch(url, { headers: { 'User-Agent': AGENT, ...headers } }));

// On a redirect, fetch removes Authorization and Cookie only. A secret in another header, in the address, or in the body
// goes to the origin of the service only, so this follows each redirect itself.
export async function follow(name: string, context: SubtitleContext, url: URL, origin: string, headers: Record<string, string> = {}, init: RequestInit = {}) {
  let next = url;
  for (let hop = 0; hop < 5; hop++) {
    const own = next.origin === origin;
    if (!own && next.searchParams.has('api_key')) next.searchParams.delete('api_key');
    const response = await context.fetch(next, { ...(own ? init : {}), redirect: 'manual', headers: { 'User-Agent': AGENT, ...(own ? headers : {}) } });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || !location) return response;
    next = new URL(location, next);
  }
  throw new Error(`${name} sent too many redirects.`);
}

export const getWithKey = async (name: string, context: SubtitleContext, url: URL, origin: string, headers: Record<string, string> = {}) =>
  check(name, await follow(name, context, url, origin, headers));

export const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer());

// ---- Languages

export { codeOf };

const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
// The name of a language in the addresses of Subscene and of the services that came after it.
export const slugOf = (code: string) =>
  ({ bn: 'bengali', fa: 'farsi_persian' })[code] ?? names.of(code)?.toLowerCase().replaceAll(' ', '_') ?? code;

// ---- Pages and names

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// The text of a piece of HTML: no tags, no entities, one space between words.
export const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, key: string) => {
      if (key[0] !== '#') return ENTITIES[key] ?? entity;
      const point = Number(key.slice(1).replace(/^x/i, '0x'));
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/\s+/g, ' ')
    .trim();

// "S01E02"
export const markerOf = ({ season, episode }: SubtitleQuery) => `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;

// choose() reads the group of a release after its last "-". The sites that list versions write it as the last word.
export const releaseOf = (video: string, version: string) => `${video} ${version}`.replace(/ (?=[a-z0-9]+$)/i, '-');

// "Archer (2009)" -> the name and the year.
export function showName(label: string) {
  const [, name = label, year] = /^(.*?)\s*\((\d{4})\)$/.exec(label) ?? [];
  return { name, year: year ? Number(year) : undefined };
}

// The show of a list that has the title of the query. The year tells two shows with one name apart.
export function showOf<T extends { name: string; year?: number }>(shows: T[], { title, year }: SubtitleQuery) {
  const wanted = normalizeTitle(title);
  const distance = (show: T) => (year && show.year ? Math.abs(show.year - year) : 0.5);
  return shows.filter((show) => normalizeTitle(show.name) === wanted && distance(show) <= 1).sort((a, b) => distance(a) - distance(b))[0];
}

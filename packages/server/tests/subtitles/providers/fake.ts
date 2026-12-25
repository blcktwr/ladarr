import { readFileSync } from 'node:fs';
import { unzipSync, zipSync } from 'fflate';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery, SubtitleResult } from '../../../src/types.ts';
import { blockOutside } from '../../helpers/test-rotten-tomatoes.ts';

// A provider sends every request with context.fetch. The global fetch cannot reach a service here.
blockOutside();

// ---- Recorded data

export const read = (path: string) => new Uint8Array(readFileSync(new URL(`./data/${path}`, import.meta.url)));
export const text = (path: string) => new TextDecoder().decode(read(path));
export const load = <T = any>(path: string) => JSON.parse(text(path)) as T;

// ---- Answers

export const file = (body: Uint8Array, type = 'application/octet-stream', headers: Record<string, string> = {}) =>
  new Response(new Uint8Array(body), { headers: { 'content-type': type, ...headers } });
export const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
export const page = (path: string) => html(text(path));
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
export const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });
export const zip = (entries: Record<string, Uint8Array>) => file(zipSync(entries), 'application/zip');

// ---- The fake context.fetch

export type Call = {
  method: string;
  url: URL;
  // The host without `www.`, and the path without percent codes.
  host: string;
  path: string;
  headers: Headers;
  body: string;
};

export function fakeFetch(route: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    let request = new Request(input, init);
    for (;;) {
      const url = new URL(request.url);
      const call: Call = {
        method: request.method,
        url,
        host: url.hostname.replace(/^www\./, ''),
        path: decodeURIComponent(url.pathname),
        headers: request.headers,
        body: request.body ? await request.text() : '',
      };
      calls.push(call);
      const response = route(call) ?? new Response('Not found', { status: 404 });
      const location = response.headers.get('location');
      if (request.redirect !== 'follow' || !location || response.status < 300 || response.status > 399) {
        return Object.defineProperty(response, 'url', { value: request.url });
      }
      // As fetch does: 307 and 308 keep the method and the body, the others become a GET, and a different origin
      // does not get the credentials.
      const next = new URL(location, url);
      const headers = new Headers(request.headers);
      if (next.origin !== url.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
      }
      const keeps = response.status === 307 || response.status === 308;
      if (!keeps) headers.delete('content-type');
      request = new Request(next, { headers, ...(keeps && { method: request.method, body: call.body || undefined }) });
    }
  };
  return { fetch, calls };
}

// ---- Redirects

// The service moves each request that `asked` selects to `/moved` on `origin`, or on its own origin for null.
// The new address keeps the query, so a key that is in the query is in it too.
export function movedTo(route: (call: Call) => Response | undefined, origin: string | null, asked: (call: Call) => boolean, status = 302) {
  const hosts = new Map<string, string>();
  return (call: Call) => {
    if (call.path.startsWith('/moved/')) {
      const path = call.path.slice('/moved'.length);
      return route({ ...call, path, host: hosts.get(path)! });
    }
    if (!asked(call)) return route(call);
    hosts.set(call.path, call.host);
    return redirect(`${origin ?? call.url.origin}/moved${call.url.pathname}${call.url.search}`, status);
  };
}

// Whether the address, a header, or the body of the request has the secret.
export const carries = (call: Call, secret: string) => [call.url.href, call.body, ...call.headers.values()].some((value) => value.includes(secret));

// ---- Context and queries

export const context = (fetch: typeof globalThis.fetch, settings: SubtitleContext['settings'] = {}, baseUrl?: string): SubtitleContext => ({
  fetch,
  settings,
  ...(baseUrl && { baseUrl }),
});

export const movie = (over: Partial<SubtitleQuery> = {}): SubtitleQuery => ({
  media: 'movie',
  title: 'The Matrix',
  year: 1999,
  imdbId: 'tt0133093',
  tmdbId: 603,
  season: null,
  episode: null,
  languages: ['en'],
  fileName: 'The.Matrix.1999.1080p.BluRay.x264-GROUP',
  hash: '8e245d9679d31e12',
  size: 1992052865,
  ...over,
});

export const episode = (over: Partial<SubtitleQuery> = {}): SubtitleQuery => ({
  media: 'tv',
  title: 'Breaking Bad',
  year: 2008,
  imdbId: 'tt0903747',
  tmdbId: 1396,
  season: 1,
  episode: 1,
  languages: ['en'],
  fileName: 'Breaking.Bad.S01E01.720p.HDTV.x264-GROUP',
  hash: '5b8f8f4e41ccb21e',
  size: 734003200,
  ...over,
});

// ---- Checks

// The declaration of a provider, in a form that does not use the order of its fields.
export const kind = (provider: SubtitleProvider) => ({
  id: provider.id,
  name: provider.name,
  media: [...provider.media].sort(),
  interval: provider.interval,
  fields: provider.fields
    .map((field) => [field.key, field.type === 'switch' && 'switch', field.secret && 'secret', field.default && 'on'].filter(Boolean).join(' '))
    .sort(),
});

export const found = (results: SubtitleResult[], release: string) => {
  const result = results.find((item) => item.release.includes(release));
  if (!result) throw new Error(`No result has "${release}". Releases: ${results.map((item) => item.release).join(' | ')}`);
  return result;
};

// The bytes of a subtitle as a string, one character for each byte.
const raw = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
export const subtitle = (path: string) => raw(read(path));

// A download is an SRT file, or an archive that holds one.
export const subtitles = (bytes: Uint8Array) =>
  bytes[0] === 0x50 && bytes[1] === 0x4b
    ? Object.entries(unzipSync(bytes))
        .filter(([name]) => name.toLowerCase().endsWith('.srt'))
        .map(([, content]) => raw(content))
    : [raw(bytes)];

import { request } from 'node:https';
import { Readable } from 'node:stream';

// A fetch that accepts any certificate. The user selects it for a provider whose host has a bad one.
export const insecureFetch: typeof fetch = async (input, init) => {
  const sent = new Request(input, init);
  if (!sent.url.startsWith('https:')) return fetch(sent);
  const body = sent.body ? Buffer.from(await sent.arrayBuffer()) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(sent.url, { method: sent.method, headers: Object.fromEntries(sent.headers), rejectUnauthorized: false, signal: sent.signal }, (res) => {
      const location = res.headers.location;
      if (location && sent.redirect === 'follow' && res.statusCode! >= 300 && res.statusCode! < 400) {
        res.resume();
        const next = new URL(location, sent.url);
        const headers = new Headers(sent.headers);
        // The credentials stay on their host, as with fetch.
        if (next.origin !== new URL(sent.url).origin) for (const name of ['authorization', 'cookie']) headers.delete(name);
        resolve(insecureFetch(next, { headers, signal: sent.signal }));
        return;
      }
      const empty = res.statusCode === 204 || res.statusCode === 304;
      const headers = Object.entries(res.headers).flatMap(([name, value]) => [value ?? []].flat().map((item): [string, string] => [name, item]));
      resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode, headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
};

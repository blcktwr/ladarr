import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export const ACCOUNT = { apiKey: 'e2e-api-key', username: 'e2e-user', password: 'e2e-password' };
export const SPANISH = '1\n00:00:01,000 --> 00:00:02,000\nHola desde el servidor falso\n';
const TOKEN = 'e2e-token';
const FILE_ID = 1;

async function bodyOf(req: IncomingMessage) {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text || '{}') as Record<string, unknown>;
}

// A small OpenSubtitles.com for tests. It speaks the part of the REST API v1 that ladarr uses.
// It has one Spanish subtitle for the movie, and none in another language. The result is a hash match
// when the search sends `hash`.
export async function startFakeOpenSubtitles({ release, hash }: { release: string; hash: string }) {
  const requests: string[] = [];
  let origin = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (body: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    // The download link. It needs no key, as the real link.
    if (url.pathname === '/files/1.srt') return void res.writeHead(200, { 'content-type': 'application/x-subrip' }).end(SPANISH);
    if (!url.pathname.startsWith('/api/v1/')) return send({ message: 'Not found' }, 404);
    if (req.headers['api-key'] !== ACCOUNT.apiKey) return send({ message: 'You cannot consume this service' }, 403);
    const path = url.pathname.slice('/api/v1'.length);

    if (path === '/login' && req.method === 'POST') {
      const body = await bodyOf(req);
      if (body.username !== ACCOUNT.username || body.password !== ACCOUNT.password) return send({ message: 'Error, invalid username/password', status: 401 }, 401);
      // The real service answers its own host name here. A test address must not send a request to it.
      return send({ user: { allowed_downloads: 20, level: 'Sub leecher', user_id: 1, vip: false }, base_url: 'api.opensubtitles.invalid', token: TOKEN, status: 200 });
    }
    if (path === '/features') return send({ data: [{ id: '1', type: 'feature', attributes: { title: 'Movie Name', year: '2019', feature_type: 'Movie', imdb_id: 2, tmdb_id: 2 } }] });
    if (path === '/subtitles') {
      const languages = (url.searchParams.get('languages') ?? 'es').toLowerCase().split(',');
      const data = !languages.includes('es') ? [] : [{
        id: '1',
        type: 'subtitle',
        attributes: {
          subtitle_id: '1',
          language: 'es',
          release,
          hearing_impaired: false,
          foreign_parts_only: false,
          ai_translated: false,
          machine_translated: false,
          moviehash_match: url.searchParams.get('moviehash') === hash,
          url: `${origin}/subtitles/1`,
          uploader: { name: 'tester' },
          feature_details: { feature_type: 'Movie', year: 2019, title: 'Movie Name', movie_name: '2019 - Movie Name', imdb_id: 2, tmdb_id: 2 },
          files: [{ file_id: FILE_ID, file_name: `${release}.srt` }],
        },
      }];
      return send({ total_pages: 1, total_count: data.length, page: 1, data });
    }
    if (path === '/download' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send({ message: 'invalid token' }, 401);
      if (Number((await bodyOf(req)).file_id) !== FILE_ID) return send({ message: 'file not found' }, 404);
      return send({ link: `${origin}/files/1.srt`, file_name: `${release}.srt`, requests: 1, remaining: 19, message: '', reset_time: '23 hours and 59 minutes', reset_time_utc: new Date(Date.now() + 86_400_000).toISOString() });
    }
    send({ message: 'Not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    // The value of LADARR_OPENSUBTITLES_URL.
    url: `${origin}/api/v1`,
    requests,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

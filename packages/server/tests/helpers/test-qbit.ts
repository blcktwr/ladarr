import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { infoHashOf, magnetHash, torrentFiles } from '../../src/library/grab/torrent.ts';

export type FakeTorrent = {
  hash: string;
  name: string;
  size: number;
  progress: number;
  state: string;
  category: string;
  tags: string;
  save_path: string;
  content_path: string;
  dlspeed: number;
  eta: number;
  num_seeds: number;
  num_leechs: number;
  added_on: number;
  // The counters of the client, and the download limit of the torrent. -1 is no limit.
  uploaded?: number;
  downloaded?: number;
  dl_limit?: number;
  ratio?: number;
  seeding_time?: number;
  tracker?: string;
  priority?: number;
  num_complete?: number;
  num_incomplete?: number;
  availability?: number;
};

export type FakeTracker = { url: string; status: number; tier: number; num_peers: number; num_seeds: number; num_leeches: number; num_downloaded: number; msg: string };

type Options = {
  // "4" pauses and resumes. "5" stops and starts.
  flavor?: '4' | '5';
  username?: string;
  password?: string;
  // The key of the client. The client takes it as a Bearer token, from version 5.2.
  apiKey?: string;
  // The save folder of the client. A torrent that ladarr adds goes there.
  savePath?: string;
  onAcquisition?: (event: { type: 'magnet' | 'add'; hash: string | null }) => void;
  // The name of the session cookie. 'QBT_SID' gives QBT_SID_<port>, like qBittorrent 5.x. 'SID' is the older name.
  cookie?: 'SID' | 'QBT_SID';
  // With bypass authentication, a call with no session starts one, and the answer to that call sets the cookie. The login sets none.
  bypassAuth?: boolean;
};

// What the client remembers about the last /sync/maindata answer of one session.
// `trackers` has the torrents of each tracker address in that answer.
type Session = { rid: number; sent: Map<string, Record<string, unknown>>; trackers?: Map<string, string> };

// A small qBittorrent for tests. It speaks the part of the WebUI API that ladarr uses.
export async function startFakeQbit({ flavor = '5', username = 'admin', password = 'secret', apiKey, savePath = '/downloads', onAcquisition, cookie = 'SID', bypassAuth = false }: Options = {}) {
  const torrents = new Map<string, FakeTorrent>();
  const categories = new Map<string, { name: string; savePath: string }>();
  const trackers = new Map<string, FakeTracker[]>();
  // The files of a torrent, with the part of each one that the client reports. A torrent without an entry here has one file.
  const fileLists = new Map<string, { name: string; size: number; progress?: number }[]>();
  // The files that /torrents/fetchMetadata reports for a magnet. A file with a length also reports its size. `null` means the metadata is not ready yet.
  const metadata = new Map<string, (string | { path: string; length: number })[] | null>();
  // The fields of /app/preferences that the tests use, and one that ladarr must never pass on.
  const preferences: Record<string, unknown> = { queueing_enabled: true, max_active_downloads: 3, max_active_torrents: 5, max_active_uploads: 3, web_ui_password: 'must-not-leave' };
  const calls: { path: string; body?: string }[] = [];
  const receivedTorrents: Buffer[] = [];
  // The sessions of a login or of bypass authentication, by cookie value. A client with an API key has one session for each key.
  const sessions = new Map<string, Session>();
  const keySessions = new Map<string, Session>();
  // One line for each /sync/maindata call: the rid that the call sent, the rid of the answer, and whether the answer was a full one.
  const syncs: { requested: number; rid: number; full: boolean }[] = [];
  // qBittorrent 5.x puts the port of the web UI in the name of the cookie.
  let cookieName: string = cookie;
  const control = {
    // The number of /torrents/add requests that do the work but never answer, like a timeout.
    swallowAdds: 0,
    failAdds: false,
    down: false,
    loginFails: 0,
    // Waits before it answers /torrents/info, like a slow client.
    delayInfoMs: 0,
    // Waits before it answers /sync/maindata.
    delayMaindataMs: 0,
    // Waits after the answer to /torrents/add before the new torrent shows in /torrents/info, like a real client.
    listDelayMs: 0,
    // The number of /torrents/delete requests that fail with status 500, and keep the torrent.
    failDeletes: 0,
    // The calls that answer with status 500 and change nothing, such as 'torrents/addTags'.
    failing: new Set<string>(),
    // Waits before a call does its work, to hold a call of ladarr open.
    gate: undefined as ((path: string) => Promise<unknown> | void) | undefined,
  };
  // The time when each torrent that a delayed add sent shows up in the list.
  const hiddenUntil = new Map<string, number>();

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname.replace('/api/v2/', '');
    if (control.down) return void req.socket.destroy();

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const type = req.headers['content-type'] ?? '';
    const form: Record<string, string> = {};
    let files: Buffer[] = [];
    if (type.startsWith('application/x-www-form-urlencoded')) for (const [k, v] of new URLSearchParams(raw.toString())) form[k] = v;
    else if (type.startsWith('multipart/form-data')) {
      const data = await new Response(raw, { headers: { 'content-type': type } }).formData();
      for (const [key, value] of data.entries()) {
        if (typeof value === 'string') form[key] = value;
        else files.push(Buffer.from(await value.arrayBuffer()));
      }
    }
    calls.push({ path, body: JSON.stringify(form) });

    // The headers that every answer of this call carries, for the cookie of a session that bypass authentication started.
    const extraHeaders: Record<string, string> = {};
    const send = (status: number, body: unknown = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...extraHeaders, ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    await control.gate?.(path);
    if (control.failing.has(path)) return send(500);

    if (path === 'auth/login') {
      if (bypassAuth) return send(200, 'Ok.');
      if (control.loginFails > 0) {
        control.loginFails--;
        return send(200, 'Fails.');
      }
      if (form.username !== username || form.password !== password) return send(200, 'Fails.');
      const sid = Math.random().toString(36).slice(2);
      sessions.set(sid, { rid: 0, sent: new Map() });
      return send(200, 'Ok.', { 'set-cookie': `${cookieName}=${sid}; HttpOnly; path=/` });
    }
    const sid = req.headers.cookie?.split(';').map((pair) => pair.trim().split('=')).find(([name]) => name === cookieName)?.[1];
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    let session: Session | undefined;
    if (bearer !== undefined) {
      if (apiKey === undefined || bearer !== apiKey) return send(apiKey !== undefined ? 401 : 403, 'Forbidden');
      session = keySessions.get(bearer) ?? keySessions.set(bearer, { rid: 0, sent: new Map() }).get(bearer);
    } else if (sid && sessions.has(sid)) session = sessions.get(sid);
    else if (bypassAuth) {
      const created = Math.random().toString(36).slice(2);
      session = { rid: 0, sent: new Map() };
      sessions.set(created, session);
      Object.assign(extraHeaders, { 'set-cookie': `${cookieName}=${created}; HttpOnly; path=/` });
    } else return send(403, 'Forbidden');

    if (path === 'sync/maindata') {
      if (control.delayMaindataMs) await new Promise((resolve) => setTimeout(resolve, control.delayMaindataMs));
      const requested = Number(url.searchParams.get('rid') ?? 0);
      const view = new Map<string, Record<string, unknown>>();
      for (const { hash, ...fields } of torrents.values()) {
        if ((hiddenUntil.get(hash) ?? 0) > Date.now()) continue;
        view.set(hash, { uploaded: 0, downloaded: 0, dl_limit: -1, ...fields, total_size: fields.size, amount_left: Math.round(fields.size * (1 - fields.progress)), upspeed: 0, has_tracker_error: (trackers.get(hash) ?? []).some((row) => row.status === 5) });
      }
      // The client lists each tracker address once, with all its torrents.
      const addresses = new Map<string, string[]>();
      for (const hash of view.keys()) for (const { url } of trackers.get(hash) ?? []) addresses.set(url, [...(addresses.get(url) ?? []), hash]);
      // A session sends the changes only when the call has the rid of its last answer.
      const full = requested === 0 || requested !== session!.rid;
      let answer: Record<string, unknown>;
      if (full) answer = { full_update: true, torrents: Object.fromEntries(view), trackers: Object.fromEntries(addresses), categories: Object.fromEntries(categories), server_state: {} };
      else {
        const changed: Record<string, Record<string, unknown>> = {};
        for (const [hash, fields] of view) {
          const before = session!.sent.get(hash);
          const diff = before ? Object.fromEntries(Object.entries(fields).filter(([key, value]) => !Object.is(before[key], value))) : fields;
          if (Object.keys(diff).length) changed[hash] = diff;
        }
        const removed = [...session!.sent.keys()].filter((hash) => !view.has(hash));
        // A tracker that changed comes with all its torrents, not with the difference.
        const moved = [...addresses].filter(([url, hashes]) => session!.trackers?.get(url) !== hashes.join('|'));
        const gone = [...(session!.trackers?.keys() ?? [])].filter((url) => !addresses.has(url));
        answer = {
          ...(Object.keys(changed).length ? { torrents: changed } : {}),
          ...(removed.length ? { torrents_removed: removed } : {}),
          ...(moved.length ? { trackers: Object.fromEntries(moved) } : {}),
          ...(gone.length ? { trackers_removed: gone } : {}),
        };
      }
      session!.rid++;
      session!.sent = new Map([...view].map(([hash, fields]) => [hash, { ...fields }]));
      session!.trackers = new Map([...addresses].map(([url, hashes]) => [url, hashes.join('|')]));
      syncs.push({ requested, rid: session!.rid, full });
      return send(200, { rid: session!.rid, ...answer });
    }
    if (path === 'app/version') return send(200, flavor === '5' ? 'v5.0.4' : 'v4.6.7');
    if (path === 'app/webapiVersion') return send(200, flavor === '5' ? '2.11.3' : '2.9.3');
    if (path === 'app/preferences') return send(200, preferences);
    if (path === 'torrents/fetchMetadata') {
      const hash = magnetHash(form.source ?? '');
      onAcquisition?.({ type: 'magnet', hash: hash ?? null });
      if (!hash || !metadata.has(hash)) return send(404);
      const paths = metadata.get(hash);
      return paths ? send(200, { infohash_v1: hash, info: { files: paths.map((file) => typeof file === 'string' ? { path: file } : file) } }) : send(202, { infohash_v1: hash });
    }
    if (path === 'torrents/trackers') {
      const hash = url.searchParams.get('hash') ?? '';
      return torrents.has(hash) ? send(200, trackers.get(hash) ?? []) : send(404);
    }
    if (path === 'torrents/categories') return send(200, Object.fromEntries(categories));
    if (path === 'torrents/createCategory') {
      categories.set(form.category!, { name: form.category!, savePath: form.savePath! });
      return send(200);
    }
    if (path === 'torrents/add') {
      let hash: string | undefined;
      try {
        hash = files[0] ? infoHashOf(files[0]) : magnetHash(form.urls ?? '');
      } catch {
        // An unreadable submission is still an add attempt.
      }
      onAcquisition?.({ type: 'add', hash: hash ?? null });
      if (control.failAdds) return send(200, 'Fails.');
      if (!hash) return send(415);
      let name = 'torrent';
      if (files[0]) {
        receivedTorrents.push(files[0]);
        const text = files[0].toString('latin1');
        const at = text.indexOf('4:name') + 6;
        const colon = text.indexOf(':', at);
        name = text.slice(colon + 1, colon + 1 + Number(text.slice(at, colon)));
      }
      const existing = torrents.has(hash);
      if (!existing) {
        if (files[0] && !fileLists.has(hash)) {
          const manifest = torrentFiles(files[0]);
          if (manifest.some((file) => file.path.includes('/'))) fileLists.set(hash, manifest.map((file) => ({
            name: file.path, size: file.length, progress: manifest.length === 1 ? undefined : 0,
          })));
        }
        torrents.set(hash, { hash, name, size: 1_000_000, uploaded: 0, downloaded: 0, dl_limit: -1, progress: 0, state: 'metaDL', category: form.category ?? '', tags: form.tags ?? '', save_path: form.savepath ?? savePath, content_path: `${form.savepath ?? savePath}/${name}`, dlspeed: 0, eta: 8640000, num_seeds: 0, num_leechs: 0, added_on: Math.floor(Date.now() / 1000) });
      }
      if (control.swallowAdds > 0) {
        control.swallowAdds--;
        // The work is done, and the answer never comes.
        return void setTimeout(() => res.destroy(), 50);
      }
      if (!existing && control.listDelayMs) hiddenUntil.set(hash, Date.now() + control.listDelayMs);
      return send(200, existing ? 'Fails.' : 'Ok.');
    }
    if (path === 'torrents/info') {
      if (control.delayInfoMs) await new Promise((resolve) => setTimeout(resolve, control.delayInfoMs));
      const wanted = url.searchParams.get('hashes')?.split('|');
      const category = url.searchParams.get('category');
      const tag = url.searchParams.get('tag');
      const listed = [...torrents.values()].filter((t) => (hiddenUntil.get(t.hash) ?? 0) <= Date.now());
      return send(200, listed.filter((t) => (!wanted || wanted.includes(t.hash)) && (category === null || t.category === category) && (tag === null || t.tags.split(',').some((own) => own.trim() === tag))).map((t) => ({ ...t, total_size: t.size, amount_left: Math.round(t.size * (1 - t.progress)), upspeed: 0 })));
    }
    if (path === 'torrents/files') {
      const torrent = torrents.get(url.searchParams.get('hash') ?? '');
      if (!torrent) return send(404);
      return send(200, fileLists.get(torrent.hash)?.map((file) => ({ ...file, progress: file.progress ?? torrent.progress }))
        ?? [{ name: `${torrent.name}/${torrent.name}.mkv`, size: torrent.size, progress: torrent.progress }]);
    }
    if (path === 'torrents/delete') {
      if (control.failDeletes > 0) {
        control.failDeletes--;
        return send(500);
      }
      for (const hash of form.hashes!.split('|')) torrents.delete(hash);
      return send(200);
    }
    if (path === 'torrents/setDownloadLimit' || path === 'torrents/addTags' || path === 'torrents/removeTags') {
      for (const hash of form.hashes!.split('|')) {
        const torrent = torrents.get(hash);
        if (!torrent) continue;
        if (path === 'torrents/setDownloadLimit') {
          torrent.dl_limit = Number(form.limit) > 0 ? Number(form.limit) : -1;
          continue;
        }
        const own = torrent.tags.split(',').map((tag) => tag.trim()).filter(Boolean);
        const sent = (form.tags ?? '').split(',').map((tag) => tag.trim()).filter(Boolean);
        // Like the real client, a removal with no tag removes all the tags.
        const next = path === 'torrents/addTags' ? [...new Set([...own, ...sent])] : sent.length ? own.filter((tag) => !sent.includes(tag)) : [];
        torrent.tags = next.join(', ');
      }
      return send(200);
    }
    const pause = flavor === '5' ? 'stop' : 'pause';
    const resume = flavor === '5' ? 'start' : 'resume';
    if (path === `torrents/${pause}` || path === `torrents/${resume}`) {
      const paused = path === `torrents/${pause}`;
      for (const hash of form.hashes!.split('|')) {
        const torrent = torrents.get(hash);
        if (torrent) torrent.state = paused ? (flavor === '5' ? (torrent.progress >= 1 ? 'stoppedUP' : 'stoppedDL') : torrent.progress >= 1 ? 'pausedUP' : 'pausedDL') : torrent.progress >= 1 ? 'uploading' : 'downloading';
      }
      return send(200);
    }
    send(404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  if (cookie === 'QBT_SID') cookieName = `QBT_SID_${(server.address() as AddressInfo).port}`;

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    port: (server.address() as AddressInfo).port,
    torrents,
    metadata,
    trackers,
    preferences,
    categories,
    calls,
    receivedTorrents,
    control,
    syncs,
    // Ends all sessions, like a restart of the client.
    expireSessions: () => {
      sessions.clear();
      keySessions.clear();
    },
    // Changes a torrent the way a download would.
    progress(hash: string, progress: number, state = progress >= 1 ? 'uploading' : 'downloading') {
      const torrent = torrents.get(hash)!;
      Object.assign(torrent, { progress, state, dlspeed: progress >= 1 ? 0 : 1_000_000, eta: progress >= 1 ? 0 : 60, num_seeds: 3, num_leechs: 1 });
    },
    // Sets the files of a torrent, each with its own part. A pack downloads its files one by one.
    setFiles(hash: string, files: { name: string; size: number; progress: number }[]) {
      fileLists.set(hash, files);
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

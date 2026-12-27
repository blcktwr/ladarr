import type { TorrentStatus, TrackerStatus } from '@ladarr/shared/enums';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { outboundFetch } from '../../core/http.ts';
import { JobError } from '../../core/jobs.ts';
import type { ClientConfig, ClientSlots, QbittorrentErrorCode, QbittorrentOptions, Torrent, Tracker } from '../../types.ts';

// The address of the client. Returns null when host or port is not valid.
export function clientUrl({ host, port }: Pick<ClientConfig, 'host' | 'port'>): string | null {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? host : `http://${host}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    url.port = String(port);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

// The message never holds the password or the address.
export class ClientError extends JobError {
  code: QbittorrentErrorCode;
  constructor(code: QbittorrentErrorCode, message: string) {
    super('outage', message);
    this.code = code;
  }
}

// What the user can see about the wait or the work of a torrent. The client reports it. ladarr does not infer it.

const TRACKER_STATUS: TrackerStatus[] = ['disabled', 'not_contacted', 'working', 'updating', 'not_working', 'tracker_error'];

// The session cookie of the client. Version 5 names it QBT_SID_<port>. Before, the name was SID.
const SESSION_COOKIE = /^(?:QBT_)?SID(?:_\d+)?=/;

const STATUS: Record<string, TorrentStatus> = {
  error: 'error',
  missingFiles: 'error',
  metaDL: 'metadata',
  forcedMetaDL: 'metadata',
  queuedDL: 'queued',
  checkingDL: 'checking',
  checkingUP: 'checking',
  checkingResumeData: 'checking',
  allocating: 'checking',
  moving: 'moving',
  downloading: 'downloading',
  forcedDL: 'downloading',
  stalledDL: 'stalled',
  pausedDL: 'paused',
  stoppedDL: 'paused',
  pausedUP: 'complete',
  stoppedUP: 'complete',
  queuedUP: 'seeding',
  uploading: 'seeding',
  forcedUP: 'seeding',
  stalledUP: 'seeding',
};

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === 'string' ? value : '');
// The client sends -1 for a number that it does not know.
const known = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
// qBittorrent sends 8640000 for an unknown ETA.
const UNKNOWN_ETA = 8_640_000;

// The fields of `sync/maindata` that ladarr reads. The other fields can hold the address of a tracker, with a passkey.
const MAINDATA_FIELDS = ['has_tracker_error', 'progress', 'name', 'tags', 'uploaded', 'downloaded', 'dl_limit', 'state', 'added_on'];

// The hash names a tracker without its address.
const addressHash = (address: string) => createHash('sha256').update(address).digest('hex');

export function domainOf(address: string) {
  try {
    return new URL(address).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const hashList = (value: unknown) => (Array.isArray(value) ? value.filter((hash): hash is string => typeof hash === 'string').map((hash) => hash.toLowerCase()) : []);

// The client has 0 or -1 for no limit.
export const downloadLimit = (value: unknown) => (typeof value === 'number' && value > 0 ? value : -1);

function toTorrent(raw: Record<string, unknown>): Torrent | undefined {
  const hash = str(raw.hash).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) return;
  const amountLeft = num(raw.amount_left);
  const state = str(raw.state);
  const eta = num(raw.eta);
  return {
    hash,
    name: str(raw.name),
    sizeBytes: num(raw.total_size) || num(raw.size),
    progress: Math.min(Math.max(num(raw.progress), 0), 1),
    amountLeft,
    downloadRate: num(raw.dlspeed),
    uploadRate: num(raw.upspeed),
    etaSeconds: eta > 0 && eta < UNKNOWN_ETA ? eta : null,
    state,
    status: STATUS[state] ?? 'unknown',
    // A torrent with no data left is complete, even when the client has stopped it.
    complete: num(raw.progress) >= 1 && amountLeft === 0 && !['metaDL', 'forcedMetaDL', 'error', 'missingFiles'].includes(state),
    savePath: str(raw.save_path),
    contentPath: str(raw.content_path),
    category: str(raw.category),
    seeds: num(raw.num_seeds),
    peers: num(raw.num_leechs),
    addedAt: num(raw.added_on) * 1000,
    ratio: Math.max(num(raw.ratio), 0),
    seedingSeconds: num(raw.seeding_time),
    tracker: str(raw.tracker),
    queuePosition: num(raw.priority) > 0 ? num(raw.priority) : null,
    swarmSeeds: known(raw.num_complete),
    swarmPeers: known(raw.num_incomplete),
    availability: known(raw.availability),
  };
}

export function createQbittorrent(config: ClientConfig, { fetch: fetchImpl = fetch, timeoutMs = config.timeoutSeconds * 1000 }: QbittorrentOptions = {}) {
  const url = clientUrl(config);
  if (!url) throw new ClientError('unexpected', 'The address of the download client is not valid.');
  const sendRequest = outboundFetch(`Download client ${config.name}`, fetchImpl);
  // The answer of `sync/maindata` has the address of each tracker, so the log does not keep it.
  const sendSync = outboundFetch(`Download client ${config.name}`, fetchImpl, { answer: false });
  const base = `${url}/api/v2/`;
  const origin = new URL(url).origin;
  let cookie: string | null = null;
  // A key signs every request. There is no session to open.
  let signedIn = config.auth.type === 'apiKey';
  // From the version 2.11 of the API, the client stops and starts a torrent. Before, it paused and resumed.
  let stopsAndStarts: boolean | null = null;

  async function send(path: string, init: RequestInit & { query?: Record<string, string> } = {}) {
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
    try {
      const res = await (path === 'sync/maindata' ? sendSync : sendRequest)(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        // The client refuses a request whose Referer or Origin is not its own host.
        headers: { referer: origin, origin, ...(config.auth.type === 'apiKey' ? { authorization: `Bearer ${config.auth.apiKey}` } : cookie ? { cookie } : {}), ...(init.headers as Record<string, string> | undefined) },
      });
      // The server can set the session cookie on any answer. With "bypass authentication" on, it sets the cookie on the first call. The changes of `sync/maindata` belong to this session.
      if (config.auth.type === 'password') cookie = res.headers.getSetCookie().map((line) => line.split(';')[0]!).find((pair) => SESSION_COOKIE.test(pair)) ?? cookie;
      return res;
    } catch {
      throw new ClientError('unreachable', 'The download client did not answer.');
    }
  }

  async function login() {
    if (config.auth.type === 'apiKey') return;
    cookie = null;
    const res = await send('auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: config.auth.username, password: config.auth.password }),
    });
    if (res.status === 403) throw new ClientError('rejected', 'The download client banned this address after too many failed logins.');
    if (!res.ok) throw new ClientError('unexpected', `The download client answered with status ${res.status}.`);
    if ((await res.text()).trim() !== 'Ok.') throw new ClientError('rejected', 'The download client rejected the user name or the password.');
    signedIn = true;
  }

  // Signs in on the first call, and once more when the session has ended.
  async function call(path: string, init: RequestInit & { query?: Record<string, string> } = {}, allow404 = false) {
    if (!signedIn) await login();
    let res = await send(path, init);
    if (res.status === 403 && config.auth.type === 'password') {
      signedIn = false;
      // The send handler checks for the hash before it repeats an add.
      if (path !== 'torrents/add') {
        await login();
        res = await send(path, init);
      }
    }
    if (res.status === 404 && allow404) return res;
    if (!res.ok) throw new ClientError(res.status === 403 || res.status === 401 ? 'rejected' : 'unexpected', `The download client answered with status ${res.status}.`);
    return res;
  }

  async function rows(query: Record<string, string>) {
    const raw = (await (await call('torrents/info', { query })).json().catch(() => {
      throw new ClientError('unexpected', 'The download client sent an answer that cannot be read.');
    })) as unknown;
    if (!Array.isArray(raw)) throw new ClientError('unexpected', 'The download client sent an answer that cannot be read.');
    return raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
  }

  const info = async (query: Record<string, string>) => (await rows(query)).map(toTorrent).filter((item): item is Torrent => Boolean(item));

  async function apiVersion() {
    const text = (await (await call('app/webapiVersion')).text()).trim();
    const [major = 0, minor = 0] = text.split('.').map(Number);
    stopsAndStarts = major > 2 || (major === 2 && minor >= 11);
    return text;
  }

  async function metadata(magnet: string, hash: string, signal: AbortSignal, onPending?: () => void): Promise<{ path: string; sizeBytes: number | null }[]> {
    const end = Date.now() + 60_000;
    do {
      signal.throwIfAborted();
      const res = await call('torrents/fetchMetadata', { method: 'POST', body: new URLSearchParams({ source: magnet }) }, true);
      if (res.status === 404) return [];
      if (res.status === 200) {
        const data = await res.json().catch(() => null);
        if (data?.infohash_v1 !== hash || !Array.isArray(data.info?.files)) return [];
        return data.info.files.map((file: { path?: unknown; length?: unknown }) => ({ path: str(file?.path), sizeBytes: typeof file?.length === 'number' ? file.length : null }));
      }
      if (res.status !== 202) return [];
      onPending?.();
      await delay(1_000, undefined, { signal });
    } while (Date.now() < end);
    return [];
  }

  return {
    async test() {
      signedIn = config.auth.type === 'apiKey';
      await login();
      const version = (await (await call('app/version')).text()).trim();
      return { version, apiVersion: await apiVersion() };
    },

    // Adds a torrent. The caller must read the client again when this fails with 'unreachable', because the add may have worked.
    // `limits` are the share limits of one torrent. The time is in minutes. The client acts at the limit, as its own settings say.
    async add(source: { torrent: Buffer } | { magnet: string }, limits?: { ratio: number | null; minutes: number | null } | null) {
      const form = new FormData();
      if ('torrent' in source) form.set('torrents', new Blob([new Uint8Array(source.torrent)], { type: 'application/x-bittorrent' }), 'release.torrent');
      else form.set('urls', source.magnet);
      if (limits?.ratio) form.set('ratioLimit', String(limits.ratio));
      if (limits?.minutes) form.set('seedingTimeLimit', String(Math.round(limits.minutes)));
      const res = await call('torrents/add', { method: 'POST', body: form });
      const answer = (await res.text()).trim();
      if (answer === 'Fails.') throw new ClientError('rejected', 'The download client did not accept the torrent.');
      if (answer !== 'Ok.' && answer !== '') throw new JobError('uncertain', 'The download client sent an unknown add response.');
    },

    // Every torrent of the client.
    list: () => info({}),

    // One torrent by hash. Null when the client does not have it.
    async find(hash: string) {
      return (await info({ hashes: hash })).find((torrent) => torrent.hash === hash.toLowerCase()) ?? null;
    },

    // Every torrent of the client, in any category. For the choice of a download to attach.
    listAll: () => info({}),

    // The torrents with these hashes, in any category.
    async byHashes(hashes: string[]) {
      const found: Torrent[] = [];
      for (let i = 0; i < hashes.length; i += 40) found.push(...(await info({ hashes: hashes.slice(i, i + 40).join('|') })));
      return found;
    },

    // The trackers that the client reports for a torrent. Null when the client does not have the torrent.
    async trackers(hash: string): Promise<Tracker[] | null> {
      const res = await call('torrents/trackers', { query: { hash } }, true);
      if (res.status === 404) return null;
      const raw = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(raw)) throw new ClientError('unexpected', 'The download client sent an answer that cannot be read.');
      return raw
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        // DHT, PeX and LSD are not trackers. The client lists them with a name in stars.
        .filter((item) => !str(item.url).startsWith('** ['))
        .map((item) => {
          let host: string | null = null;
          try {
            host = new URL(str(item.url)).hostname || null;
          } catch {
            /* The address is not a URL. The host stays unknown. */
          }
          return {
            host,
            status: TRACKER_STATUS[num(item.status)] ?? 'unknown',
            tier: num(item.tier),
            // A message can quote the address of the announce, with the key in it. A whole address and a long token do not leave this function.
            message: str(item.msg)
              .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
              .replace(/[A-Za-z0-9_-]{20,}/g, '[hidden]')
              .slice(0, 200),
            seeds: known(item.num_seeds),
            peers: known(item.num_peers),
            downloaded: known(item.num_downloaded),
          };
        });
    },

    // What changed in the client since the answer with this `rid`. The client sends the whole list when `rid` is 0, or when the session does not know it.
    async maindata(rid: number) {
      const raw = (await (await call('sync/maindata', { query: { rid: String(rid) } })).json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.rid !== 'number') throw new ClientError('unexpected', 'The download client sent an answer that cannot be read.');
      const torrents: Record<string, Record<string, unknown>> = {};
      if (raw.torrents && typeof raw.torrents === 'object') {
        for (const [hash, fields] of Object.entries(raw.torrents)) {
          if (fields && typeof fields === 'object') torrents[hash.toLowerCase()] = Object.fromEntries(Object.entries(fields).filter(([name]) => MAINDATA_FIELDS.includes(name)));
        }
      }
      // A tracker that changed comes with all its torrents.
      const trackers: Record<string, { domain: string; hashes: string[] }> = {};
      if (raw.trackers && typeof raw.trackers === 'object') {
        for (const [address, hashes] of Object.entries(raw.trackers)) {
          const domain = domainOf(address);
          if (domain) trackers[addressHash(address)] = { domain, hashes: hashList(hashes) };
        }
      }
      const removedTrackers = Array.isArray(raw.trackers_removed) ? raw.trackers_removed.filter((address): address is string => typeof address === 'string').map(addressHash) : [];
      return { rid: raw.rid, full: raw.full_update === true, torrents, removed: hashList(raw.torrents_removed), trackers, removedTrackers };
    },

    // The queue limits of the client. Only these fields leave this function: the rest of the preferences hold settings of the client.
    async slots(): Promise<ClientSlots> {
      const raw = (await (await call('app/preferences')).json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object') throw new ClientError('unexpected', 'The download client sent an answer that cannot be read.');
      return {
        queueing: typeof raw.queueing_enabled === 'boolean' ? raw.queueing_enabled : null,
        maxActiveDownloads: known(raw.max_active_downloads),
        maxActiveTorrents: known(raw.max_active_torrents),
        maxActiveUploads: known(raw.max_active_uploads),
      };
    },

    async files(hash: string) {
      const res = await call('torrents/files', { query: { hash } }, true);
      if (res.status === 404) return [];
      const raw = (await res.json()) as { name?: unknown; size?: unknown; progress?: unknown }[];
      return raw.map((file) => ({ name: str(file.name), sizeBytes: num(file.size), progress: num(file.progress) }));
    },

    async metadataFiles(magnet: string, hash: string, signal: AbortSignal, onPending?: () => void): Promise<string[]> {
      return (await metadata(magnet, hash, signal, onPending)).map((file) => file.path);
    },

    // The files of a magnet and their sizes. The client gets them from the peers and does not download the torrent.
    metadata,

    // Removes one torrent. The data stays on the disk unless `deleteFiles` is true.
    async remove(hash: string, deleteFiles = false) {
      await call('torrents/delete', { method: 'POST', body: new URLSearchParams({ hashes: hash, deleteFiles: String(deleteFiles) }) });
    },

    // What a hold of the ratio changes in one torrent, as the client has it now. Null when the client does not have it.
    async holdState(hash: string) {
      const raw = (await rows({ hashes: hash })).find((item) => str(item.hash).toLowerCase() === hash);
      return raw ? { dlLimit: downloadLimit(raw.dl_limit), tags: str(raw.tags), state: str(raw.state), progress: num(raw.progress) } : null;
    },

    // -1 removes the limit.
    async setDownloadLimit(hash: string, limit: number) {
      await call('torrents/setDownloadLimit', { method: 'POST', body: new URLSearchParams({ hashes: hash, limit: String(limit) }) });
    },

    async addTag(hash: string, tag: string) {
      await call('torrents/addTags', { method: 'POST', body: new URLSearchParams({ hashes: hash, tags: tag }) });
    },

    // With no tag, the client removes all tags of the torrent, so the caller always gives one.
    async removeTag(hash: string, tag: string) {
      await call('torrents/removeTags', { method: 'POST', body: new URLSearchParams({ hashes: hash, tags: tag }) });
    },

    async setPaused(hash: string, paused: boolean) {
      if (stopsAndStarts === null) await apiVersion();
      const action = paused ? (stopsAndStarts ? 'stop' : 'pause') : stopsAndStarts ? 'start' : 'resume';
      await call(`torrents/${action}`, { method: 'POST', body: new URLSearchParams({ hashes: hash }) });
    },
  };
}

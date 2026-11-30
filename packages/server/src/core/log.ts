import type { LogEntry } from '@ladarr/shared/types';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Request, RequestHandler, Response } from 'express';
import pino from 'pino';
import { createStream, type RotatingFileStream } from 'rotating-file-stream';
import { db } from './db.ts';
import { bannedKey } from '../helpers/banned.ts';
import { outboundRequests, takeOutboundRequests } from './outbound.ts';
import type { Db, ItemFields, Level, LogFilter, QueueItem } from '../types.ts';

const SECRET_KEY = /pass|secret|token|api[-_]?key|authorization|cookie/i;
// Fields that can hold a credential in a body: a magnet link, a tracker, or a download link.
const SECRET_FIELD = /^(magnet_uri|magneturl|trackers?|link|guid)$/i;
const SECRET_PAIR = /\b(passkey|torrent[-_]?pass|rsskey|authkey|api[-_]?key|token|password|secret)\s*(?:=|%3D)[^&\s"'<>]+/gi;
// The same fields when they come inside the text of a body, in JSON or in XML.
const SECRET_JSON = /("(?:magnet_uri|magneturl|trackers?|link|guid)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const SECRET_XML_TAG = /<(link|guid)\b[^>]*>[\s\S]*?<\/\1>/gi;
const SECRET_XML_ATTR = /<(?:[\w.-]+:)?attr\b[^>]*\bname="magneturl"[^>]*>/gi;
// A feed body carries a secret in any address, also in its path.
const FEED = /<(?:rss|channel|item)\b/i;
const FEED_URL = /\b(?:https?|ftp):\/\/[^\s"'<>]+/gi;
const FEED_MAGNET = /\bmagnet:\?[^\s"'<>]+/gi;
const MAX_DEPTH = 6;
const MAX_TEXT = 2_000;

// qBittorrent lists a tracker as an object with the address in `url`, and no other secret key.
const trackerEntry = (value: object) =>
  'url' in value && ('tier' in value || 'num_peers' in value || 'num_seeds' in value || 'num_leeches' in value);

function redactText(text: string) {
  if (/^magnet:\?/i.test(text)) return '[redacted]';
  const out = text
    .replace(SECRET_JSON, '$1"[redacted]"')
    .replace(SECRET_XML_TAG, (match: string, tag: string) => `<${tag}>[redacted]</${tag}>`)
    .replace(SECRET_XML_ATTR, (tag: string) => tag.replace(/\bvalue="[^"]*"/i, 'value="[redacted]"'))
    .replace(SECRET_PAIR, '$1=[redacted]');
  if (!FEED.test(out)) return out;
  return out.replace(FEED_URL, '[redacted]').replace(FEED_MAGNET, '[redacted]');
}

// A long text makes the file big, and its start is enough to find the cause.
function truncate(value: unknown): unknown {
  if (typeof value === 'string') return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)} [truncated]` : value;
  if (Array.isArray(value)) return value.map(truncate);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncate(item)]));
}

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    // A body of JSON shows as JSON, so the fields of the body follow the same rules.
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length > 1) {
      try {
        return redact(JSON.parse(trimmed), depth);
      } catch {
        /* The text is not JSON. */
      }
    }
    return redactText(value);
  }
  if (value instanceof Error) return redact({ name: value.name, message: value.message, stack: value.stack }, depth);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[deep]';
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) || SECRET_FIELD.test(key) || (key === 'url' && trackerEntry(value)) ? '[redacted]' : redact(item, depth + 1)]),
  );
}

// The log goes to a file only. pino writes the entries, and rotating-file-stream rotates the file.
// The app entries and the requests have a file each: a request carries a body, and a few of them would push the entries
// of the app out of the file.
// Each log keeps the current file and one older file. Each file passes maxBytes by one entry at most.
// Each item has a file of its own, so the rotation of the app log does not cut the history of the item.
const silent = () => pino({ level: 'silent' });
let logger = silent();
let trafficLogger = silent();
let streams: RotatingFileStream[] = [];
let files = { logs: '', requests: '' };

let itemsDir = '';

// A file of one item keeps this much. A file that passes it drops its oldest lines down to a part of the limit, so the
// next lines do not rewrite it again at once.
const ITEM_BYTES = 512 * 1024;
const ITEM_KEPT_BYTES = ITEM_BYTES * 0.75;

// The file of an item holds the same line as the app log. The path is the ID of the item with a safe name.
const itemName = (itemId: string) => itemId.replace(/[^A-Za-z0-9]+/g, '_');
const itemFile = (itemId: string) => join(itemsDir, `${itemName(itemId)}.log`);

// Removes the oldest full lines of a file that passed its limit. The newest line stays.
function trim(file: string) {
  if (statSync(file).size <= ITEM_BYTES) return;
  const data = readFileSync(file);
  const newest = data.lastIndexOf(10, data.length - 2) + 1;
  const start = Math.min(data.indexOf(10, data.length - ITEM_KEPT_BYTES - 1) + 1, newest);
  writeFileSync(`${file}.tmp`, data.subarray(start));
  renameSync(`${file}.tmp`, file);
}

// Takes a line of an item from the app log and writes it to the file of the item. A line of a target also goes to the
// file of its title, so the page reads the whole log of a series in one place.
const keepItemLine = (line: string) => {
  if (!itemsDir || !line.includes('"type":"catalog"')) return;
  let entry: { type?: unknown; itemId?: unknown; titleKey?: unknown };
  try {
    entry = JSON.parse(line) as { type?: unknown; itemId?: unknown; titleKey?: unknown };
  } catch {
    return;
  }
  if (entry.type !== 'catalog' || typeof entry.itemId !== 'string') return;
  const append = (id: string) => {
    try {
      mkdirSync(itemsDir, { recursive: true });
      appendFileSync(itemFile(id), line);
      trim(itemFile(id));
    } catch {
      /* The app log still has the line. */
    }
  };
  append(entry.itemId);
  if (typeof entry.titleKey === 'string' && entry.titleKey !== entry.itemId) append(entry.titleKey);
};

// A request has no level: it is written to the same file, and the code of the answer says how it went.
// pino always writes the level, so the stream of the requests drops it before the line reaches the file.
const dropLevel = (stream: { write: (line: string) => void }) => ({
  write(line: string) {
    let text = line;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      delete entry.level;
      text = `${JSON.stringify(entry)}\n`;
    } catch {
      /* A line that is not JSON goes as it came. */
    }
    stream.write(text);
  },
});

const makeLogger = (stream: { write: (line: string) => void }) =>
  pino(
    {
      level: 'info',
      messageKey: 'message',
      // The time is text, the level is its name, and the entry has no process ID or host name.
      timestamp: pino.stdTimeFunctions.isoTime,
      base: null,
      formatters: { level: (label) => ({ level: label }) },
    },
    stream,
  );

export function logToFile(file: string, maxBytes = 1_000_000) {
  mkdirSync(dirname(file), { recursive: true });
  files = { logs: file, requests: join(dirname(file), 'requests.log') };
  itemsDir = join(dirname(file), 'items');
  const open = (name: string) => createStream(basename(name), { path: dirname(name), size: `${maxBytes}B`, rotate: 1 });
  streams = [open(files.logs), open(files.requests)];
  const app = streams[0]!;
  logger = makeLogger({
    write(line: string) {
      app.write(line);
      keepItemLine(line);
    },
  });
  trafficLogger = makeLogger(dropLevel(streams[1]!));
}

// Removes the file of one item. Only the removal of the item by the user calls it.
export function deleteItemLog(itemId: string) {
  if (!itemsDir) return;
  try {
    rmSync(itemFile(itemId), { force: true });
  } catch {
    /* A file that cannot be removed stays. */
  }
}

// Removes the files of all items whose ID starts with this text. An episode can have a file and no queue entry.
export function deleteItemLogs(prefix: string) {
  if (!itemsDir) return;
  const start = itemName(prefix);
  try {
    for (const name of readdirSync(itemsDir)) if (name.startsWith(start)) rmSync(join(itemsDir, name), { force: true });
  } catch {
    /* A file that cannot be removed stays. */
  }
}

// Writes what is waiting and closes the files. Call it before the process exits.
export function closeLog(): Promise<void> {
  const open = streams;
  streams = [];
  trafficLogger = silent();
  logger = silent();
  return Promise.all(open.map((stream) => new Promise<void>((resolve) => stream.end(resolve)))).then(() => undefined);
}

// A line of a piece of work links the requests that the work sent. A line of an item links only the requests that came
// after the previous line of an item. A line that already holds its own requests keeps only them.
function linkedRequests(fields: Record<string, unknown>) {
  const made = fields.type === 'catalog' ? takeOutboundRequests() : outboundRequests();
  if (Array.isArray(fields.requests)) return {};
  return made.length ? { requests: made } : {};
}

function write(level: Level, message: string, fields: Record<string, unknown> = {}, target: 'logs' | 'requests' = 'logs') {
  // The fields are redacted first: a cut JSON body would not parse, and its keys would leak.
  const loggerOf = target === 'requests' ? trafficLogger : logger;
  const named = { type: 'system', ...fields };
  const entry = target === 'logs' ? { ...named, ...linkedRequests(named) } : fields;
  loggerOf[level](truncate(redact(entry)) as object, redact(message) as string);
}

export const log = {
  info: (message: string, fields?: Record<string, unknown>) => write('info', message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => write('warn', message, fields),
  error: (message: string, fields?: Record<string, unknown>) => write('error', message, fields),
};

const pad = (value: number) => String(value).padStart(2, '0');

// The fields that name the title or the target of a catalog log.
export function itemFields(entry: QueueItem): ItemFields {
  const title = db.data.titles[entry.titleKey];
  const episode = entry.season === null || entry.number === null ? undefined : title?.episodes.find((item) => item.season === entry.season && item.number === entry.number);
  return {
    itemId: entry.id,
    itemType: entry.titleKey.split(':')[0] ?? 'unknown',
    titleKey: entry.titleKey,
    title: title?.meta.title ?? entry.titleKey,
    target: entry.season === null || entry.number === null ? 'Movie' : `S${pad(entry.season)}E${pad(entry.number)}`,
    ...(episode?.name ? { episode: episode.name } : {}),
    attempt: entry.attempt,
    sinceCreatedMs: Date.now() - entry.createdAt,
  };
}

// The fields of a log about the title itself, before any target exists.
export function titleFields(title: { key: string; mediaType: string; meta: { title: string } }): ItemFields {
  return {
    itemId: title.key,
    itemType: title.mediaType,
    titleKey: title.key,
    title: title.meta.title,
    target: title.mediaType === 'movie' ? 'Movie' : 'Series',
  };
}

// Writes a catalog log. `event` is stable, so a person reads the process of one item in one pass, and a search on the
// event finds every step of a kind. `fields` holds the detail of that step, next to the item fields.
export const catalog = {
  info: (event: string, message: string, item: ItemFields, fields?: Record<string, unknown>) => write('info', message, { type: 'catalog', event, ...fields, ...item }),
  warn: (event: string, message: string, item: ItemFields, fields?: Record<string, unknown>) => write('warn', message, { type: 'catalog', event, ...fields, ...item }),
  error: (event: string, message: string, item: ItemFields, fields?: Record<string, unknown>) => write('error', message, { type: 'catalog', event, ...fields, ...item }),
};

// The requests to the server and from the server. They go in their own file, so the app log stays readable.
export const traffic = {
  info: (message: string, fields?: Record<string, unknown>) => write('info', message, fields, 'requests'),
  warn: (message: string, fields?: Record<string, unknown>) => write('warn', message, fields, 'requests'),
};

function seerrDetails(req: Request, res: Response) {
  const started = performance.now();
  const remoteAddress = req.socket.remoteAddress;
  let body: unknown = null;
  let bodyBytes = 0;
  const end = res.end;
  res.end = function (...args: unknown[]) {
    const [chunk] = args;
    if (!res.headersSent && req.method !== 'HEAD' && (typeof chunk === 'string' || Buffer.isBuffer(chunk))) {
      bodyBytes = Buffer.byteLength(chunk);
      if (bodyBytes) {
        // Keep complete JSON so the logger can redact its fields before it writes them.
        body = bodyBytes <= 8192 && res.get('content-type')?.startsWith('application/json') ? chunk.toString() : `[${bodyBytes} bytes]`;
      }
    }
    return Reflect.apply(end, this, args);
  };
  return () => ({
    request: {
      remoteAddress,
      bodyFields: req.body && typeof req.body === 'object' ? Object.keys(req.body).slice(0, 32) : undefined,
    },
    response: {
      completed: res.writableFinished,
      durationMs: Math.round(performance.now() - started),
      ...(res.writableFinished ? { body, bodyBytes } : {}),
    },
  });
}

export function inbound({ quiet = [], seerrPaths = [] }: { quiet?: string[]; seerrPaths?: string[] } = {}): RequestHandler {
  const prefixes = seerrPaths.map((base) => base.toLowerCase());
  return (req, res, next) => {
    const asked = req.originalUrl.split('?')[0]!;
    // A quiet path that ends with a slash covers each path under it.
    if (quiet.some((entry) => (entry.endsWith('/') ? asked.startsWith(entry) : asked === entry))) return next();
    const url = URL.parse(req.originalUrl, `${req.protocol}://${req.get('host') ?? 'localhost'}`);
    if (url) {
      url.username = '';
      url.password = '';
      for (const key of url.searchParams.keys()) {
        if (SECRET_KEY.test(key)) url.searchParams.set(key, '[redacted]');
      }
      const path = req.path.toLowerCase();
      const trace = prefixes.some((base) => base === '/' || path === base || path.startsWith(`${base}/`)) ? seerrDetails(req, res) : undefined;
      res.once(trace ? 'close' : 'finish', () => {
        const details = trace?.();
        traffic.info('request', {
          direction: 'inbound',
          ...(details ? { system: 'Seerr' } : {}),
          ...(details && !res.writableFinished ? { code: 'connection_closed' } : {}),
          request: { method: req.method, url: url.toString(), headers: req.headers, ...details?.request },
          response: { status: res.writableFinished ? res.statusCode : undefined, headers: res.getHeaders(), ...details?.response },
        });
      });
    }
    next();
  };
}

// A line about a banned title does not show. It names its title in its key, or at the start of its item ID.
const hidden = (entry: LogEntry) =>
  [entry.titleKey, entry.key, entry.itemId].some((value) => typeof value === 'string' && bannedKey(value.split(':', 2).join(':')));

const matches = (entry: LogEntry, filter: LogFilter) =>
  !hidden(entry) &&
  (!filter.type || (entry.type ?? 'system') === filter.type) &&
  (!filter.itemId || entry.itemId === filter.itemId) &&
  (!filter.itemType || entry.itemType === filter.itemType) &&
  (!filter.requestId || entry.requestId === filter.requestId);

const parseLines = (text: string): LogEntry[] =>
  text
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LogEntry];
      } catch {
        return [];
      }
    });

// The file of an item holds its whole log, so the limit does not cut it. The file of a title also holds the lines of
// its targets.
async function readItemLog(itemId: string, filter: LogFilter): Promise<LogEntry[]> {
  if (!itemsDir) return [];
  const text = await readFile(itemFile(itemId), 'utf8').catch(() => '');
  return parseLines(text).filter((entry) => matches(entry, { ...filter, itemId: undefined }));
}

async function readAppLog(limit: number, filter: LogFilter): Promise<LogEntry[]> {
  const file = files[filter.kind ?? 'logs'];
  if (!file) return [];
  const entries: LogEntry[] = [];
  for (const name of [`${file}.1`, file]) {
    const text = await readFile(name, 'utf8').catch(() => '');
    entries.push(...parseLines(text));
  }
  return entries.filter((entry) => matches(entry, filter)).slice(-limit);
}

export async function recentLogs(limit: number, filter: LogFilter = {}): Promise<LogEntry[]> {
  if (filter.itemId && (filter.kind ?? 'logs') === 'logs') return readItemLog(filter.itemId, filter);
  return readAppLog(limit, filter);
}

import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { emptyData, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { createFinder } from '../../src/library/grab/finder.ts';
import type { ffprobeRaw } from '../../src/library/probe.ts';
import { createImportStatus } from '../../src/library/imports/status.ts';
import { createImporter } from '../../src/library/imports/importer.ts';
import { importRunHandler } from '../../src/jobs/import-run.ts';
import { importResumeHandler } from '../../src/jobs/import-resume.ts';
import { importLocalHandler } from '../../src/jobs/import-local.ts';
import { queueGrabHandler } from '../../src/jobs/queue-grab.ts';
import { queueRetryHandler } from '../../src/jobs/queue-retry.ts';
import { queueSearchHandler } from '../../src/jobs/queue-search.ts';
import { queueSendHandler } from '../../src/jobs/queue-send.ts';
import { createIndexerService } from '../../src/library/grab/torznab.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { createLimiter } from '../../src/core/limiter.ts';
import { createPoller } from '../../src/library/downloads/poller.ts';
import { createWatch } from '../../src/library/downloads/watch.ts';
import { createClients } from '../../src/library/downloads/client-api.ts';
import { createQueue } from '../../src/library/downloads/queue.ts';
import { startFakeQbit } from './test-qbit.ts';
import { indexer as indexerFixture } from './test-fixtures.ts';
import { infoHashOf } from '../../src/library/grab/torrent.ts';
import { createWorker } from '../../src/core/worker.ts';
import { startTestApp } from './test-app.ts';
import type { ClientConfig, Db, Handler, Indexer, ProbeResult, QueueEntry, StateHook } from '../../src/types.ts';

function releaseFiles(name: string) {
  const season = /(?:^|\.)S(\d{2})(E\d+)?(?:\.|$)/i.exec(name);
  if (season) return season[2] ? [`${name}.mkv`] : [1, 2, 3].map((n) => `Show.Name.S${season[1]}E0${n}.mkv`);
  if (/\.(?:19|20)\d{2}\.\d{3,4}p\./i.test(name)) return [`${name}.mkv`];
}

export const makeTorrent = (name: string, files?: string[], comment?: string) => {
  files ??= releaseFiles(name);
  const fileLength = 1000;
  const pieceLength = 16_384;
  const pieces = 'A'.repeat(20 * Math.ceil((files?.length ?? 1) * fileLength / pieceLength));
  const list = files ? `5:filesl${files.map((file) => `d6:lengthi${fileLength}e4:pathl${file.split('/').map((part) => `${part.length}:${part}`).join('')}ee`).join('')}e` : `6:lengthi${fileLength}e`;
  // The comment is a top-level key, outside the info dictionary, so the info hash does not change.
  const commentPart = comment === undefined ? '' : `7:comment${Buffer.byteLength(comment, 'utf8')}:${comment}`;
  return Buffer.from(`d8:announce5:http:${commentPart}4:infod${list}4:name${name.length}:${name}12:piece lengthi${pieceLength}e6:pieces${pieces.length}:${pieces}ee`);
};
export const hashOf = (name: string, files?: string[]) => infoHashOf(makeTorrent(name, files));

// `seeders: null` gives an item that says no number of seeders. `infoHash` gives an item that says the hash of its torrent.
export type FakeItem = { title: string; size: number; seeders?: number | null; category?: number; bad?: boolean; files?: string[]; comment?: string; torrent?: Buffer; infoHash?: boolean; description?: string; magnet?: string };
type TrackerEvent = { type: 'search'; season: string | null; episode: string | null } | { type: 'torrent'; title: string };

const xmlEscape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// A Torznab server like the one in the indexer manager. `items` is what every search returns.
export async function startFakeTracker(onAcquisition?: (event: TrackerEvent) => void) {
  const state = { items: [] as FakeItem[], searches: [] as URL[], downloads: [] as string[], fail: false, answer: undefined as ((url: URL) => FakeItem[]) | undefined };
  const advertised = new Map<string, FakeItem>();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const port = (server.address() as AddressInfo).port;
    if (state.fail) return void res.writeHead(500).end();
    if (url.pathname.endsWith('/download')) {
      const file = url.searchParams.get('file')!;
      state.downloads.push(file);
      onAcquisition?.({ type: 'torrent', title: file });
      const item = state.items.find((item) => item.title === file) ?? advertised.get(file);
      // The download address of the item redirects to a magnet link.
      if (item?.magnet) return void res.writeHead(302, { location: item.magnet }).end();
      if (item?.bad) return void res.end('<html>not a torrent</html>');
      return void res.end(item?.torrent ?? makeTorrent(file, item?.files, item?.comment));
    }
    const t = url.searchParams.get('t');
    if (t === 'caps') {
      return void res.end(`<caps><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q,year,imdbid"/></searching><categories><category id="5000" name="TV"/><category id="2000" name="Movies"/></categories></caps>`);
    }
    state.searches.push(url);
    onAcquisition?.({ type: 'search', season: url.searchParams.get('season'), episode: url.searchParams.get('ep') });
    const items = state.answer ? state.answer(url) : state.items;
    for (const item of items) advertised.set(item.title, item);
    res.end(
      `<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>${items
        .map(
          (item) =>
            `<item><title>${xmlEscape(item.title)}</title>${item.description === undefined ? '' : `<description>${xmlEscape(item.description)}</description>`}<guid>${xmlEscape(item.title)}</guid><link>http://127.0.0.1:${port}/1/download?file=${encodeURIComponent(item.title)}</link><size>${item.size}</size>${item.seeders === null ? '' : `<torznab:attr name="seeders" value="${item.seeders ?? 20}"/>`}${item.infoHash ? `<torznab:attr name="infohash" value="${infoHashOf(item.torrent ?? makeTorrent(item.title, item.files, item.comment))}"/>` : ''}<torznab:attr name="category" value="${item.category ?? 5030}"/></item>`,
        )
        .join('')}</channel></rss>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    port: (server.address() as AddressInfo).port,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function until(check: () => unknown, timeoutMs = 8_000) {
  // The timeout is real time. A test can mock or move `Date.now`.
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timeout: ${check.toString()}`);
}

export const MIB = 1024 * 1024;

type Options = {
  probe?: (path: string) => Promise<ProbeResult>;
  // The ffprobe read of a library file by the finder.
  fileProbe?: typeof ffprobeRaw;
  afterStep?: Parameters<typeof createImporter>[0]['afterStep'];
  fs?: Parameters<typeof createImporter>[0]['fs'];
  // Replaces the write of the database, to test a disk that fails at a chosen step.
  save?: () => Promise<void>;
  indexer?: Partial<Indexer>;
  // How often the size of a running copy is read.
  copyPollMs?: number;
  // How long each import check stays in `running`. The production default is 100 ms.
  checkDelayMs?: number;
  // The hook of the queue, for a test that watches the state changes.
  onState?: StateHook;
  // Called by the watch for each target of a torrent that the tracker deleted.
  onDeleted?: (entry: QueueEntry) => void;
  onAcquisition?: (event: AcquisitionEvent) => void;
  // The clock of the watch of the clients. A test moves it to pass the 15 minutes of the text read.
  watchNow?: () => number;
  // More job handlers, for a test that needs the metadata or the first search.
  handlers?: (context: {
    db: Db;
    events: ReturnType<typeof createEvents>;
    queue: ReturnType<typeof createQueue>;
    finder: ReturnType<typeof createFinder>;
    indexers: ReturnType<typeof createIndexerService>;
    clients: ReturnType<typeof createClients>;
    importStatus: ReturnType<typeof createImportStatus>;
    enqueue: Parameters<typeof createFinder>[0]['enqueue'];
  }) => Record<string, Handler>;
};

type AcquisitionEvent = TrackerEvent | { type: 'magnet' | 'add'; hash: string | null };

// The whole path with real servers: Torznab and qBittorrent are fakes on local ports, the folders are real.
export async function startPipeline(options: Options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-pipe-')));
  const folders = { tv: join(dir, 'tv'), movies: join(dir, 'movies'), downloads: join(dir, 'downloads') };
  for (const folder of Object.values(folders)) mkdirSync(folder);

  const db: Db = await open('unused.json');
  Object.assign(db.data, emptyData());
  db.data.roots = {
    tv: { id: 'tv', path: folders.tv, mediaType: 'tv', dev: statSync(folders.tv).dev },
    movie: { id: 'movie', path: folders.movies, mediaType: 'movie', dev: statSync(folders.movies).dev },
  };
  const acquisition: AcquisitionEvent[] = [];
  function record(event: AcquisitionEvent) {
    acquisition.push(event);
    options.onAcquisition?.(event);
  }
  const tracker = await startFakeTracker(record);
  const qbit = await startFakeQbit({ savePath: folders.downloads, onAcquisition: record });
  db.data.indexers[1] = indexerFixture({ baseUrl: `http://127.0.0.1:${tracker.port}/1/`, ...options.indexer });
  const config: ClientConfig = { id: 'client-1', name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: qbit.port, auth: { type: 'password', username: 'admin', password: 'secret' }, enabled: true, maxDownloads: 0, trackerSeconds: 2, pollSeconds: 10, timeoutSeconds: 15, rereadMinutes: 15, replaceDeleted: true, deleteFiles: true };
  db.data.downloadClients = [config];

  const events = createEvents();
  const published: { type: string; data: any }[] = [];
  const originalPublish = events.publish;
  events.publish = (type, data) => {
    published.push({ type, data });
    return originalPublish(type, data);
  };
  const save = options.save ?? (async () => {});
  const queue = createQueue(events, () => {}, options.onState);
  const limiter = createLimiter();
  const indexers = createIndexerService(limiter, { timeoutMs: 2_000 });
  const clients = createClients();
  const importStatus = createImportStatus(events, { pollMs: options.copyPollMs ?? 20 });
  let real!: ReturnType<typeof createWorker>;
  const finder = createFinder({ queue, indexers, enqueue: (input) => real.enqueue(input), clients, probe: options.fileProbe });
  const handlers = {
    'queue.search': queueSearchHandler(finder),
    'queue.grab': queueGrabHandler({ queue, finder, indexers, clients, save, enqueue: (input) => real.enqueue(input), reconcileMs: 20 }),
    'queue.send': queueSendHandler({ queue, finder, indexers, clients, save, enqueue: (input) => real.enqueue(input), reconcileMs: 20 }),
    'queue.retry': queueRetryHandler({ queue, finder, clients, enqueue: (input) => real.enqueue(input), events }),
    'import.run': importRunHandler({
      queue,
      events,
      clients,
      save,
      probe: options.probe ?? (async () => ({ ok: true, durationSeconds: 2700, container: 'matroska', videoCodec: 'h264', audioLanguages: ['eng'] })),
      afterStep: options.afterStep,
      fs: options.fs,
      status: importStatus,
      partial: finder.partial,
      checkDelayMs: options.checkDelayMs ?? 0,
    }),
    'import.resume': importResumeHandler(),
    'import.local': importLocalHandler({ queue, clients }),
    ...options.handlers?.({ db, events, queue, finder, indexers, clients, importStatus, enqueue: (input) => real.enqueue(input) }),
  };
  real = createWorker(save, handlers, { tickMs: 15 });
  const poller = createPoller({ queue, events, clients, enqueue: (input) => real.enqueue(input), intervalMs: 20 });
  // The tests call `watch.tick()` themselves, and a test of the loop calls `watch.start()`.
  const watch = createWatch({ queue, finder, clients, onDeleted: options.onDeleted, ...(options.watchNow ? { now: options.watchNow } : {}) });
  real.start();
  poller.start();

  // Simulates the end of a download: the files exist in the download folder, the client lists them, and it reports 100%.
  function complete(name: string, files: Record<string, string>, hash = hashOf(name)) {
    const list: { name: string; size: number; progress: number }[] = [];
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(folders.downloads, name, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      list.push({ name: `${name}/${rel}`, size: Buffer.byteLength(content), progress: 1 });
    }
    qbit.setFiles(hash, list);
    qbit.progress(hash, 1);
  }

  return {
    dir,
    folders,
    db,
    queue,
    finder,
    indexers,
    clients,
    poller,
    watch,
    worker: real,
    events,
    importStatus,
    published,
    tracker,
    qbit,
    acquisition,
    complete,
    // The HTTP app on top of the same services, with a signed-in owner.
    api: (extra: Parameters<typeof startTestApp>[0] = {}) => startTestApp({ events, enqueue: (input) => real.enqueue(input), cancelJob: (id) => real.cancel(id), services: { queue, finder, poller, clients, importStatus }, ...extra }, db),
    async stop() {
      poller.stop();
      watch.stop();
      await real.stop();
      limiter.stop();
      tracker.close();
      qbit.close();
    },
  };
}

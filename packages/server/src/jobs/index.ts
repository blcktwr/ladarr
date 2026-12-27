import { db } from '../core/db.ts';
import { backupAutoHandler } from './backup-auto.ts';
import { cacheSweepHandler } from './cache-sweep.ts';
import { importResumeHandler } from './import-resume.ts';
import { importRunHandler } from './import-run.ts';
import { importLocalHandler } from './import-local.ts';
import { libraryScanHandler } from './library-scan.ts';
import { librarySearchHandler } from './library-search.ts';
import { libraryVerifyHandler } from './library-verify.ts';
import { verifySweepHandler } from './verify-sweep.ts';
import { metadataRefreshHandler } from './metadata-refresh.ts';
import { metadataSweepHandler } from './metadata-sweep.ts';
import { migrationImportHandler } from './migration-import.ts';
import { pushDeliverHandler } from './push-deliver.ts';
import { queueGrabHandler } from './queue-grab.ts';
import { queueInitialHandler } from './queue-initial.ts';
import { queueRetryHandler } from './queue-retry.ts';
import { queueRssHandler } from './queue-rss.ts';
import { queueSearchHandler } from './queue-search.ts';
import { queueSendHandler } from './queue-send.ts';
import { queueSweepHandler } from './queue-sweep.ts';
import { subtitlesRetryHandler } from './subtitles-retry.ts';
import { subtitlesSearchHandler } from './subtitles-search.ts';
import { updateAutoHandler } from './update-auto.ts';
import { webhookDeliverHandler } from './webhook-deliver.ts';
import type { Handler, IndexDeps } from '../types.ts';

export function jobHandlers({ backupDir, events, save, tmdb, enqueue, clients, queue, finder, indexers, importStatus, opensubtitlesUrl, updates, ratio }: IndexDeps): Record<string, Handler> {
  return {
    'backup.auto': backupAutoHandler(backupDir),
    ...(updates ? { 'update.auto': updateAutoHandler(updates) } : {}),
    'library.scan': libraryScanHandler({ events, queue, clients }),
    'library.verify': libraryVerifyHandler({ queue, clients, finder, events, enqueue, ratio }),
    'library.verify.sweep': verifySweepHandler({ enqueue }),
    ...(tmdb ? { 'cache.sweep': cacheSweepHandler(tmdb), 'metadata.refresh': metadataRefreshHandler({ tmdb, events }), 'metadata.sweep': metadataSweepHandler(), 'migration.import': migrationImportHandler({ tmdb, events, save, enqueue }) } : {}),
    'library.search': librarySearchHandler({ finder, enqueue }),
    'queue.search': queueSearchHandler(finder),
    'queue.initial': queueInitialHandler({ queue, finder }),
    'queue.rss': queueRssHandler(finder),
    'queue.sweep': queueSweepHandler(finder, queue),
    'queue.grab': queueGrabHandler({ queue, finder, indexers, clients, save, enqueue }),
    'queue.send': queueSendHandler({ queue, finder, indexers, clients, save, enqueue, ratio }),
    'queue.retry': queueRetryHandler({ queue, finder, clients, enqueue, events, ratio }),
    'import.run': importRunHandler({ queue, events, clients, save, status: importStatus, partial: finder.partial }),
    'import.resume': importResumeHandler(),
    'import.local': importLocalHandler({ queue, clients, ratio }),
    'subtitles.search': subtitlesSearchHandler({ events, opensubtitlesUrl }),
    'subtitles.retry': subtitlesRetryHandler({ enqueue }),
    ...webhookDeliverHandler({}),
    ...pushDeliverHandler({}),
  };
}

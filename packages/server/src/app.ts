import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import express from 'express';
import { requireAuth } from './core/auth.ts';
import { authApiKey } from './routes/auth/api-key/get.ts';
import { authRotateApiKey } from './routes/auth/api-key/rotate/post.ts';
import { authLogin } from './routes/auth/login/post.ts';
import { authLogout } from './routes/auth/logout/post.ts';
import { authSetup } from './routes/auth/setup/post.ts';
import { authStatus } from './routes/auth/status/get.ts';
import { jsonOnly } from './helpers/auth.ts';
import { db } from './core/db.ts';
import { alertsGet } from './routes/alerts/get.ts';
import { eventsGet } from './routes/events/get.ts';
import { imageGet } from './routes/images/[size]/[file]/get.ts';
import { cacheDelete } from './routes/cache/[kind]/delete.ts';
import { healthGet } from './routes/health/get.ts';
import { systemLogs } from './routes/system/logs/get.ts';
import { systemReset } from './routes/system/reset/post.ts';
import { systemSetupChecks } from './routes/system/setup-checks/get.ts';
import { systemStatus } from './routes/system/status/get.ts';
import { systemUpdateGet } from './routes/system/update/get.ts';
import { systemUpdatePost } from './routes/system/update/post.ts';
import { systemVersion } from './routes/system/version/get.ts';
import { backupsCreate } from './routes/backups/post.ts';
import { backupsGet } from './routes/backups/get.ts';
import { backupDelete } from './routes/backups/[name]/delete.ts';
import { backupDownload } from './routes/backups/[name]/download/get.ts';
import { backupRestoreSaved } from './routes/backups/[name]/restore/post.ts';
import { backupRestore } from './routes/backups/restore/post.ts';
import { backupName, sessionRequired } from './helpers/backups.ts';
import { migrationBackup } from './routes/migration/backup/post.ts';
import { migrationImport } from './routes/migration/import/post.ts';
import { migrationPreview } from './routes/migration/preview/post.ts';
import { migrationStatus } from './routes/migration/status/get.ts';
import { migrationTest } from './routes/migration/test/post.ts';
import { setupRestore } from './routes/setup/restore/post.ts';
import { calendarFeed } from './routes/calendar/feed.ics/get.ts';
import { calendarFeedTokenDelete } from './routes/calendar/feed/delete.ts';
import { calendarFeedTokenGet } from './routes/calendar/feed/get.ts';
import { calendarFeedTokenPost } from './routes/calendar/feed/post.ts';
import { calendarGet } from './routes/calendar/get.ts';
import { searchCast } from './routes/search/[mediaType]/[tmdbId]/cast/get.ts';
import { searchTitle } from './routes/search/[mediaType]/[tmdbId]/get.ts';
import { searchRatings } from './routes/search/[mediaType]/[tmdbId]/ratings/get.ts';
import { searchRecommendations } from './routes/search/[mediaType]/[tmdbId]/recommendations/get.ts';
import { searchSeasons } from './routes/search/[mediaType]/[tmdbId]/seasons/get.ts';
import { searchGet } from './routes/search/get.ts';
import { searchPerson } from './routes/search/person/[id]/get.ts';
import { discoveryFiltersGet } from './routes/discovery/filters/get.ts';
import { discoveryGet } from './routes/discovery/get.ts';
import { discoveryProvidersGet } from './routes/discovery/providers/get.ts';
import { openTarget, searchTarget } from './helpers/search.ts';
import { settingsCompleteSetup } from './routes/settings/complete-setup/post.ts';
import { settingsGet } from './routes/settings/get.ts';
import { settingsLanguagesGet } from './routes/settings/languages/get.ts';
import { settingsPatch } from './routes/settings/patch.ts';
import { librarySearchStart } from './routes/library/search/post.ts';
import { librarySearchPreview } from './routes/library/search/preview/post.ts';
import { restoreGate } from './system/restore.ts';
import { adapterAuth, wrongPath } from './proxy/router.ts';
import { seerrRouter, seerrWrongPath } from './proxy/seerr.ts';
import { adapter } from './proxy/indexer.ts';
import { indexerSystemStatus } from './routes/indexers/adapter/system/status/get.ts';
import { onError } from './core/errors.ts';
import { createEvents } from './core/events.ts';
import { indexersGet } from './routes/indexers/get.ts';
import { indexersCreate } from './routes/indexers/post.ts';
import { indexersTest } from './routes/indexers/test/post.ts';
import { indexerKeyGet } from './routes/indexers/[id]/key/get.ts';
import { indexerTestSaved } from './routes/indexers/[id]/test/post.ts';
import { indexersUpdate } from './routes/indexers/[id]/put.ts';
import { indexersPatch } from './routes/indexers/[id]/patch.ts';
import { indexersDelete } from './routes/indexers/[id]/delete.ts';
import { createClientCheck } from './library/downloads/client-api.ts';
import { clientsGet } from './routes/clients/get.ts';
import { clientsCreate } from './routes/clients/post.ts';
import { clientsTest } from './routes/clients/test/post.ts';
import { clientsTestSaved } from './routes/clients/[id]/test/post.ts';
import { clientsUpdate } from './routes/clients/[id]/put.ts';
import { clientsDelete } from './routes/clients/[id]/delete.ts';
import { createImportStatus } from './library/imports/status.ts';
import { importFolderPreview } from './routes/import/folder/preview/post.ts';
import { importFolderStart } from './routes/import/folder/post.ts';
import { importRunGet } from './routes/import/runs/[id]/get.ts';
import { importSourceDetect } from './routes/import/source/detect/post.ts';
import { importSourceStart } from './routes/import/source/post.ts';
import { importSourcePreview } from './routes/import/source/preview/post.ts';
import { renameApply } from './routes/rename/apply/post.ts';
import { renameExamples } from './routes/rename/examples/post.ts';
import { renameOverview } from './routes/rename/overview/post.ts';
import { renamePreview } from './routes/rename/preview/post.ts';
import { mappingApply } from './routes/mapping/apply/post.ts';
import { mappingPreview } from './routes/mapping/preview/post.ts';
import { mappingProposal } from './routes/mapping/proposal/post.ts';
import { ffprobeAvailable } from './library/probe.ts';
import { syncInstalled } from './subtitles/sync.ts';
import { toolsOutdated } from './system/version.ts';
import { createAttachCache } from './helpers/queue-attach.ts';
import { queueEntryAttachPost } from './routes/queue/entries/[id]/attach/post.ts';
import { queueEntryClientGet } from './routes/queue/entries/[id]/client/get.ts';
import { queueEntryExternalGet } from './routes/queue/entries/[id]/external/get.ts';
import { queueActionsPost } from './routes/queue/actions/post.ts';
import { queueEntryGet } from './routes/queue/entries/[id]/get.ts';
import { queueEntryFilesGet } from './routes/queue/entries/[id]/files/get.ts';
import { queueEntryMatchPost } from './routes/queue/entries/[id]/match/post.ts';
import { queueEntryReleaseGrabPost } from './routes/queue/entries/[id]/releases/grab/post.ts';
import { queueEntryReleaseMapPost } from './routes/queue/entries/[id]/releases/map/post.ts';
import { queueEntryReleaseTorrentGet } from './routes/queue/entries/[id]/releases/torrent/get.ts';
import { queueEntryTorrentGet } from './routes/queue/entries/[id]/torrent/get.ts';
import { queueGet } from './routes/queue/get.ts';
import { queueGroupGet } from './routes/queue/groups/[titleKey]/get.ts';
import { queueJobDelete } from './routes/queue/jobs/[id]/delete.ts';
import { queueJobPriorityPost } from './routes/queue/jobs/[id]/priority/post.ts';
import { queueJobRunPost } from './routes/queue/jobs/[id]/run/post.ts';
import { queueJobsGet } from './routes/queue/jobs/get.ts';
import { queuePausePost } from './routes/queue/pause/post.ts';
import { queueRecentGet } from './routes/queue/recent/get.ts';
import { queueSearchPost } from './routes/queue/search/post.ts';
import { queueSummaryGet } from './routes/queue/summary/get.ts';
import { enqueue as enqueueJob } from './core/jobs.ts';
import { titleParam } from './helpers/library.ts';
import { libraryGet } from './routes/library/get.ts';
import { libraryAdd } from './routes/library/post.ts';
import { libraryTitleGet } from './routes/library/[key]/get.ts';
import { libraryFileTorrentGet } from './routes/library/[key]/files/[fileId]/torrent/get.ts';
import { libraryAttachGet, libraryAttachPost } from './routes/library/[key]/attach.ts';
import { libraryTorrent } from './routes/library/[key]/torrent.ts';
import { MAX_TORRENT_BYTES } from './library/grab/torrent.ts';
import { libraryTitleUpdate } from './routes/library/[key]/patch.ts';
import { libraryTitleDelete } from './routes/library/[key]/delete.ts';
import { libraryRefresh } from './routes/library/[key]/refresh/post.ts';
import { libraryRescan } from './routes/library/[key]/rescan/post.ts';
import { librarySubtitlesSearch } from './routes/library/[key]/subtitles/post.ts';
import { libraryEpisodes } from './routes/library/[key]/episodes/get.ts';
import { librarySeasonUpdate } from './routes/library/[key]/seasons/[season]/patch.ts';
import { libraryEpisodeUpdate } from './routes/library/[key]/episodes/[season]/[number]/patch.ts';
import { libraryEpisodeDiscard } from './routes/library/[key]/episodes/[season]/[number]/delete.ts';
import { libraryToolsRouter } from './library/tools/tools.ts';
import { ratioGet } from './routes/ratio/get.ts';
import { ratioPatch } from './routes/ratio/patch.ts';
import { ratioHistoryMove } from './routes/ratio/history/move/post.ts';
import { ratioRuleCreate } from './routes/ratio/rules/post.ts';
import { ratioRulePreview } from './routes/ratio/rules/preview/post.ts';
import { ratioRuleUpdate } from './routes/ratio/rules/[id]/patch.ts';
import { ratioRuleDelete } from './routes/ratio/rules/[id]/delete.ts';
import { ratioTrackerUpdate } from './routes/ratio/trackers/[domain]/patch.ts';

import { inbound, log } from './core/log.ts';
import { withOutboundRequests } from './core/outbound.ts';
import { rootsAcceptMount } from './routes/roots/[id]/accept-mount/post.ts';
import { rootsDelete } from './routes/roots/[id]/delete.ts';
import { rootsUpdate } from './routes/roots/[id]/patch.ts';
import { rootsBrowse } from './routes/roots/browse/get.ts';
import { rootsCheck } from './routes/roots/check/post.ts';
import { rootsGet } from './routes/roots/get.ts';
import { rootsCreate } from './routes/roots/post.ts';
import { subtitlesGet } from './routes/subtitles/get.ts';
import { languageProfileDelete } from './routes/subtitles/profiles/[id]/delete.ts';
import { languageProfileUpdate } from './routes/subtitles/profiles/[id]/put.ts';
import { languageProfileCreate } from './routes/subtitles/profiles/post.ts';
import { subtitleProviderDelete } from './routes/subtitles/providers/[id]/delete.ts';
import { subtitleProviderSecretsGet } from './routes/subtitles/providers/[id]/secrets/get.ts';
import { subtitleProviderUpdate } from './routes/subtitles/providers/[id]/put.ts';
import { qualityGet } from './routes/quality/get.ts';
import { qualityOrderPut } from './routes/quality/order/put.ts';
import { qualityProfileDelete } from './routes/quality/profiles/[id]/delete.ts';
import { qualityProfileUpdate } from './routes/quality/profiles/[id]/put.ts';
import { qualityProfileCreate } from './routes/quality/profiles/post.ts';
import { qualitySizesPut } from './routes/quality/sizes/[media]/[quality]/put.ts';
import { pushGet } from './routes/push/get.ts';
import { pushSubscriptionDelete } from './routes/push/subscriptions/delete.ts';
import { pushSubscriptionCreate } from './routes/push/subscriptions/post.ts';
import { webhookDelete } from './routes/webhook/[id]/delete.ts';
import { webhookUpdate } from './routes/webhook/[id]/put.ts';
import { webhookTestSaved } from './routes/webhook/[id]/test/post.ts';
import { webhookGet } from './routes/webhook/get.ts';
import { webhookCreate } from './routes/webhook/post.ts';
import { webhookTest } from './routes/webhook/test/post.ts';
import type { AppOptions, EnqueueInput } from './types.ts';

export function createApp({ services, urlBase = '', events = createEvents(), webDir, devOrigin, heartbeat, tmdb, rottenTomatoes, configDir, backupDir, enqueue: enqueueInput, cancelJob, persist, restorer, indexers, installUpdate, pauseQueue, resumeQueue, restart, reset }: AppOptions = {}) {
  const enqueue = enqueueInput ?? ((input: EnqueueInput) => enqueueJob(input));
  const api = express.Router();
  const setupChanged = (kind: 'indexers' | 'clients') => {
    events.publish(`${kind}.changed`);
  };
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const json = express.json({ limit: '100kb' });
  api.use((req, res, next) => {
    if (services && req.method === 'POST' && /^\/library\/[^/]+\/torrent\/apply\/?$/i.test(req.path)) return next();
    json(req, res, next);
  });
  if (restorer) api.use(restoreGate(restorer));
  api.get('/health', healthGet(heartbeat));
  api.get('/auth/status', authStatus());
  api.post('/auth/setup', jsonOnly, authSetup());
  api.post('/auth/login', jsonOnly, authLogin());
  api.post('/auth/logout', requireAuth(), authLogout());
  // Only the owner session reads or rotates the key. The key cannot do it for itself.
  const sessionOnly = requireAuth({ allowApiKey: false });
  api.get('/auth/api-key', sessionOnly, authApiKey());
  api.post('/auth/api-key/rotate', sessionOnly, authRotateApiKey());
  // The setup screen has no session, and a backup can take the place of the setup.
  if (backupDir && restorer) api.post('/setup/restore', setupRestore(restorer));
  // The iCal feed has no session. Its token is the credential.
  api.get('/calendar/feed.ics', calendarFeed());
  api.use(requireAuth());
  api.get('/events', eventsGet(events));
  api.get('/images/:size/:file', imageGet(tmdb));
  api.delete('/cache/:kind', cacheDelete(tmdb));
  const searchTargetHandler = searchTarget(tmdb);
  const openTargetHandler = openTarget(tmdb);
  api.get('/discovery', discoveryGet(tmdb));
  api.get('/discovery/filters', discoveryFiltersGet(tmdb));
  api.get('/discovery/providers', discoveryProvidersGet(tmdb));
  api.get('/search', searchGet(tmdb));
  api.get('/search/person/:id', searchPerson(tmdb));
  api.get('/search/:mediaType/:tmdbId', searchTargetHandler, searchTitle(tmdb));
  api.get('/search/:mediaType/:tmdbId/seasons', searchTargetHandler, openTargetHandler, searchSeasons(tmdb));
  api.get('/search/:mediaType/:tmdbId/cast', searchTargetHandler, openTargetHandler, searchCast(tmdb));
  api.get('/search/:mediaType/:tmdbId/ratings', searchTargetHandler, openTargetHandler, searchRatings(tmdb, rottenTomatoes));
  api.get('/search/:mediaType/:tmdbId/recommendations', searchTargetHandler, openTargetHandler, searchRecommendations(tmdb));
  const feedTokenOnly = requireAuth({ allowApiKey: false });
  api.get('/calendar/feed', feedTokenOnly, calendarFeedTokenGet());
  api.post('/calendar/feed', feedTokenOnly, calendarFeedTokenPost());
  api.delete('/calendar/feed', feedTokenOnly, calendarFeedTokenDelete());
  api.get('/calendar', calendarGet());
  if (services) {
    api.post('/library/search/preview', librarySearchPreview(services.finder));
    api.post('/library/search', librarySearchStart(enqueue));
  }
  api.use('/library', libraryToolsRouter({ tmdb, events, enqueue, queue: services?.queue, cancelJob, clients: services?.clients }));
  api.get('/library', libraryGet());
  api.post('/library', libraryAdd({ tmdb, events, enqueue }));
  api.get('/library/:key', titleParam(), libraryTitleGet());
  api.patch('/library/:key', titleParam(), libraryTitleUpdate({ events, enqueue, finder: services?.finder }));
  api.delete('/library/:key', titleParam(), libraryTitleDelete({ events, queue: services?.queue, cancelJob }));
  api.post('/library/:key/refresh', titleParam(), libraryRefresh({ tmdb, enqueue }));
  api.post('/library/:key/rescan', titleParam(), libraryRescan({ enqueue }));
  api.post('/library/:key/subtitles', titleParam(), librarySubtitlesSearch({ enqueue }));
  api.get('/library/:key/episodes', titleParam(), libraryEpisodes());
  api.patch('/library/:key/seasons/:season', titleParam(), librarySeasonUpdate({ events }));
  api.patch('/library/:key/episodes/:season/:number', titleParam(), libraryEpisodeUpdate({ events }));
  api.delete('/library/:key/episodes/:season/:number', titleParam(), libraryEpisodeDiscard({ events, queue: services?.queue, enqueue }));
  api.get('/settings', settingsGet());
  api.get('/settings/languages', settingsLanguagesGet(tmdb));
  api.patch('/settings', settingsPatch());
  api.post('/settings/complete-setup', settingsCompleteSetup());
  api.get('/quality', qualityGet());
  api.post('/quality/profiles', qualityProfileCreate());
  api.put('/quality/order', qualityOrderPut());
  api.put('/quality/profiles/:id', qualityProfileUpdate());
  api.delete('/quality/profiles/:id', qualityProfileDelete());
  api.put('/quality/sizes/:media/:quality', qualitySizesPut());
  api.get('/subtitles', subtitlesGet());
  api.post('/subtitles/profiles', languageProfileCreate());
  api.put('/subtitles/profiles/:id', languageProfileUpdate());
  api.delete('/subtitles/profiles/:id', languageProfileDelete());
  api.get('/subtitles/providers/:id/secrets', subtitleProviderSecretsGet());
  api.put('/subtitles/providers/:id', subtitleProviderUpdate());
  api.delete('/subtitles/providers/:id', subtitleProviderDelete());
  const importStatus = services?.importStatus ?? createImportStatus(events);
  api.post('/import/source/detect', importSourceDetect({ tmdb, configDir }));
  api.post('/import/source/preview', importSourcePreview({ tmdb, configDir }));
  api.post('/import/source', importSourceStart({ tmdb, events, enqueue, status: importStatus, configDir }));
  api.post('/import/folder/preview', importFolderPreview({ configDir }));
  api.post('/import/folder', importFolderStart({ enqueue, status: importStatus, configDir }));
  api.get('/import/runs/:id', importRunGet(importStatus));
  api.post('/rename/examples', renameExamples());
  api.post('/rename/preview', renamePreview());
  api.post('/rename/overview', renameOverview());
  api.post('/rename/apply', renameApply({ enqueue, status: importStatus }));
  api.post('/mapping/proposal', mappingProposal());
  api.post('/mapping/preview', mappingPreview());
  api.post('/mapping/apply', mappingApply({ persist, events, queue: services?.queue, enqueue }));
  api.get('/webhook', webhookGet());
  api.post('/webhook', webhookCreate());
  api.put('/webhook/:id', webhookUpdate());
  api.delete('/webhook/:id', webhookDelete());
  api.post('/webhook/test', webhookTest());
  api.post('/webhook/:id/test', webhookTestSaved());
  api.get('/push', pushGet());
  api.post('/push/subscriptions', pushSubscriptionCreate());
  api.delete('/push/subscriptions', pushSubscriptionDelete());
  api.get('/indexers', indexersGet());
  api.get('/indexers/:id/key', indexerKeyGet());
  api.post('/indexers', indexersCreate({ onChange: () => setupChanged('indexers') }));
  if (indexers) {
    api.post('/indexers/test', indexersTest(indexers));
    api.post('/indexers/:id/test', indexerTestSaved(indexers));
  }
  api.put('/indexers/:id', indexersUpdate({ onChange: () => setupChanged('indexers'), reschedule: services?.finder.rescheduleReleaseDay }));
  api.patch('/indexers/:id', indexersPatch(services?.finder.rescheduleReleaseDay));
  api.delete('/indexers/:id', indexersDelete({ onChange: () => setupChanged('indexers') }));
  api.get('/roots', rootsGet());
  api.get('/roots/browse', rootsBrowse());
  api.post('/roots/check', rootsCheck({ configDir }));
  api.post('/roots', rootsCreate({ configDir }));
  api.patch('/roots/:id', rootsUpdate({ configDir }));
  api.post('/roots/:id/accept-mount', rootsAcceptMount());
  api.delete('/roots/:id', rootsDelete());
  api.post('/migration/test', migrationTest());
  api.post('/migration/backup', migrationBackup());
  api.post('/migration/preview', migrationPreview(tmdb));
  api.post('/migration/import', migrationImport(enqueue));
  api.get('/migration/status', migrationStatus());
  if (backupDir && restorer) {
    api.post('/backups/restore', sessionRequired, backupRestore(restorer));
    api.post('/backups/:name/restore', sessionRequired, backupName, backupRestoreSaved(restorer));
  }
  if (backupDir) {
    api.get('/backups', backupsGet(backupDir));
    api.post('/backups', backupsCreate(backupDir));
    api.get('/backups/:name/download', backupName, backupDownload(backupDir));
    api.delete('/backups/:name', backupName, backupDelete(backupDir));
  }
  const clientCheck = services ? createClientCheck(services.clients) : undefined;
  if (services) {
    const torrent = libraryTorrent(services.queue, services.clients, { tmdb, events, enqueue }, persist);
    api.post('/library/:key/torrent', express.raw({ type: 'application/x-bittorrent', limit: MAX_TORRENT_BYTES, inflate: false }), torrent.upload);
    api.post('/library/:key/torrent/apply', express.json({ limit: '16mb' }), torrent.apply);
    api.get('/library/:key/attach', libraryAttachGet(services.clients));
    api.post('/library/:key/attach', libraryAttachPost(services.queue, services.clients, { tmdb, events, enqueue }, persist, services.ratio));
    api.get('/queue/summary', queueSummaryGet(services.poller));
    api.post('/queue/pause', queuePausePost(services.queue));
    api.get('/queue/jobs', queueJobsGet(services.finder));
    api.post('/queue/jobs/:id/priority', queueJobPriorityPost(persist));
    api.post('/queue/jobs/:id/run', queueJobRunPost(persist));
    api.delete('/queue/jobs/:id', queueJobDelete(services.queue, persist));
    api.get('/queue', queueGet(services.poller, importStatus));
    api.get('/queue/groups/:titleKey', queueGroupGet(services.poller, importStatus, services.clients, persist));
    api.get('/queue/recent', queueRecentGet(services.poller, importStatus));
    api.get('/queue/entries/:id', queueEntryGet(services.poller, importStatus));
    api.post('/queue/search', queueSearchPost(services.finder));
    api.post('/queue/entries/:id/releases/grab', queueEntryReleaseGrabPost(services.queue, services.finder));
    api.post('/queue/actions', queueActionsPost(services.queue, services.finder, services.poller, services.clients, enqueue, services.ratio));
    api.get('/queue/entries/:id/files', queueEntryFilesGet(services.clients));
    if (indexers) {
      api.get('/queue/entries/:id/torrent', queueEntryTorrentGet(indexers, services.clients));
      api.get('/library/:key/files/:fileId/torrent', libraryFileTorrentGet(indexers, services.clients));
      api.get('/queue/entries/:id/releases/torrent', queueEntryReleaseTorrentGet(indexers, services.clients));
      api.post('/queue/entries/:id/releases/map', queueEntryReleaseMapPost(services.finder, indexers, services.clients));
    }
    api.post('/queue/entries/:id/match', queueEntryMatchPost(services.queue, services.finder, services.clients, enqueue));
    const attachCache = createAttachCache();
    api.get('/queue/entries/:id/client', queueEntryClientGet(services.clients, attachCache));
    api.get('/queue/entries/:id/external', queueEntryExternalGet(services.clients));
    api.post('/queue/entries/:id/attach', queueEntryAttachPost(services.queue, services.clients, services.ratio));
    api.get('/clients', clientsGet());
    api.post('/clients', clientsCreate({ onChange: () => setupChanged('clients') }));
    api.post('/clients/test', clientsTest());
    api.post('/clients/:id/test', clientsTestSaved());
    api.put('/clients/:id', clientsUpdate({ onChange: () => setupChanged('clients'), ratio: services.ratio }));
    api.delete('/clients/:id', clientsDelete({ onChange: () => setupChanged('clients'), ratio: services.ratio }));
    const { ratio } = services;
    if (ratio) {
      api.get('/ratio', ratioGet(ratio));
      api.patch('/ratio', ratioPatch(ratio));
      api.post('/ratio/rules', ratioRuleCreate(ratio));
      api.post('/ratio/rules/preview', ratioRulePreview(ratio));
      api.patch('/ratio/rules/:id', ratioRuleUpdate(ratio));
      api.delete('/ratio/rules/:id', ratioRuleDelete(ratio));
      api.patch('/ratio/trackers/:domain', ratioTrackerUpdate(ratio));
      api.post('/ratio/history/move', ratioHistoryMove(ratio));
    }
  }
  // Only the image runs Alpine. A run from the source on another system has no tools to compare.
  const image = services && existsSync('/etc/alpine-release');
  const healthSources = { toolsOutdated: image ? toolsOutdated : undefined, tmdb, heartbeat, backupDir, clientCheck, ffprobe: services ? ffprobeAvailable : undefined, syncInstalled: services ? syncInstalled : undefined };
  api.get('/system/status', systemStatus(healthSources));
  api.get('/system/version', systemVersion());
  if (restorer && reset) api.post('/system/reset', sessionOnly, jsonOnly, systemReset(restorer, reset));
  api.get('/system/update', systemUpdateGet());
  api.post('/system/update', systemUpdatePost({ installUpdate, pauseQueue, resumeQueue, restart }));
  api.get('/alerts', alertsGet(healthSources));
  api.get('/system/setup-checks', systemSetupChecks(clientCheck));
  api.get('/system/logs', systemLogs());
  api.use((_req, res) => void res.status(404).json({ error: 'not_found' }));

  const app = express();
  app.disable('x-powered-by');
  // The page of a development build is on another port, so the browser needs the answer of a preflight before a call with credentials.
  if (devOrigin) {
    // The page can come from any host on the network, so the port of the page is the part that counts.
    const pagePort = new URL(devOrigin).port;
    app.use((req, res, next) => {
      const origin = req.get('origin');
      let page = false;
      try {
        page = origin !== undefined && new URL(origin).port === pagePort;
      } catch {
        // An origin that is not a URL is not the page.
      }
      if (page && origin) {
        res.set('Access-Control-Allow-Origin', origin);
        res.set('Access-Control-Allow-Credentials', 'true');
        res.vary('Origin');
      }
      if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE');
        res.set('Access-Control-Allow-Headers', req.get('access-control-request-headers') ?? 'content-type, x-csrf-token, x-api-key');
        return void res.sendStatus(204);
      }
      next();
    });
  }
  // The requests that one call of the API sends belong to it, so its lines of the log link to them.
  app.use((_req, _res, next) => withOutboundRequests(next));
  // A read of the log would log itself, and the tail of the log page would fill the file. A gallery asks for many images.
  app.use(inbound({
    quiet: [`${urlBase}/api/health`, `${urlBase}/api/system/logs`, `${urlBase}/api/images/`],
    seerrPaths: [`${urlBase}/seerr`, `${urlBase}/api/v1`],
  }));
  // Seerr and other callers use /api/v3 on their own. The answer names the right paths, because the native API would answer 401.
  app.use(`${urlBase}/api/v3`, wrongPath(urlBase));
  // A Seerr client adds /api/v1 to the address. The adapter lives under /seerr.
  app.use(`${urlBase}/api/v1`, seerrWrongPath(urlBase));
  app.use(`${urlBase}/api`, api, onError);

  // The adapters for the indexer manager. They use the API key and the shapes of Sonarr and Radarr.
  app.use(
    `${urlBase}/sonarr/api/v3`,
    adapter('sonarr', {
      urlBase: `${urlBase}/sonarr`,
      restorer,
      onChange: () => setupChanged('indexers'),
      tmdb,
      events,
      enqueue,
      services,
    }),
    onError,
  );
  // Any other path under the adapter name gets a JSON answer. The page fallback below would answer with HTML.
  // Bazarr asks for the version at /api/system/status, without v3.
  app.get(`${urlBase}/sonarr/api/system/status`, adapterAuth(), indexerSystemStatus('sonarr', { urlBase: `${urlBase}/sonarr` }));
  app.use(`${urlBase}/sonarr`, wrongPath(urlBase));

  app.use(
    `${urlBase}/radarr/api/v3`,
    adapter('radarr', {
      urlBase: `${urlBase}/radarr`,
      restorer,
      onChange: () => setupChanged('indexers'),
      tmdb,
      events,
      enqueue,
      services,
    }),
    onError,
  );
  app.get(`${urlBase}/radarr/api/system/status`, adapterAuth(), indexerSystemStatus('radarr', { urlBase: `${urlBase}/radarr` }));
  app.use(`${urlBase}/radarr`, wrongPath(urlBase));

  const seerr = express.Router();
  seerr.use(express.json({ limit: '100kb' }));
  if (restorer) seerr.use(restoreGate(restorer));
  seerr.use(seerrRouter({ tmdb, rottenTomatoes, events, enqueue, services }));
  app.use(`${urlBase}/seerr/api/v1`, seerr, onError);
  app.use(`${urlBase}/seerr`, seerrWrongPath(urlBase));

  // The same answers for the paths without the URL base. A path that the URL base itself starts with is not one of them.
  const clashes = (path: string) => urlBase === path || urlBase.startsWith(`${path}/`);
  if (urlBase) {
    for (const path of ['/sonarr', '/radarr', '/api/v3', '/seerr', '/api/v1']) {
      if (clashes(path)) continue;
      app.use(path, path === '/seerr' || path === '/api/v1' ? seerrWrongPath(urlBase) : wrongPath(urlBase));
    }
  }

  if (webDir) {
    // The page finds the API and its assets through this <base> tag, so one build serves any URL base.
    const indexHtml = readFileSync(join(webDir, 'index.html'), 'utf8').replace('<base href="/" />', `<base href="${urlBase}/" />`);
    app.use(urlBase || '/', express.static(webDir, { index: false }));
    app.use(urlBase || '/', (req, res, next) => {
      if (req.method !== 'GET' || extname(req.path)) return next();
      res.set('Cache-Control', 'no-cache').type('html').send(indexHtml);
    });
  }
  return app;
}

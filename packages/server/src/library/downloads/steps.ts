// The log of an item: one line for each step that the item goes through. A message says what occurred, why, and what
// comes next. This file holds the text of every message.
import type { Problem, WorkPhase } from '@ladarr/shared/queue';
import { db } from '../../core/db.ts';
import { catalog, itemFields, titleFields } from '../../core/log.ts';
import { REJECTION_TEXT } from '../grab/rejections.ts';
import type { ItemFields, JobFailure, Level, Line, QueueEntry, Title } from '../../types.ts';

const line = (level: Level, event: string, message: string, data?: Record<string, unknown>): Line => ({ event, level, message, ...(data ? { data } : {}) });

const send = (item: ItemFields, { level, event, message, data }: Line) => catalog[level](event, message, item, data);

// The wait that the last line of a target says.
const waits = new WeakMap<QueueEntry, string>();

// Writes a line in the log of a target. A wait writes its line when it starts or changes, not at each check.
export function write(entry: QueueEntry, next: Line) {
  if (next.event === 'waiting') {
    if (waits.get(entry) === next.message) return;
    waits.set(entry, next.message);
  } else waits.delete(entry);
  send(itemFields(entry), next);
}

export const writeAll = (entries: Iterable<QueueEntry>, next: Line) => {
  for (const entry of entries) write(entry, next);
};

export const saysWait = (entry: QueueEntry, wait: Line) => waits.get(entry) === wait.message;

export const writeTitle = (title: Title, next: Line) => send(titleFields(title), next);

type Point = { season: number; number: number };

// Writes a line about a file of a title: in each episode that the file holds, or in the title when it holds none. An
// episode can have no queue entry.
export function writeFile(title: Title, episodes: Point[], next: Line) {
  if (!episodes.length) return writeTitle(title, next);
  const pad = (value: number) => String(value).padStart(2, '0');
  for (const { season, number } of episodes) {
    const id = `${title.key}:${season}x${number}`;
    const entry = db.data.queue[id];
    send(entry ? itemFields(entry) : { ...titleFields(title), itemId: id, target: `S${pad(season)}E${pad(number)}` }, next);
  }
}

// --- Words --------------------------------------------------------------------------------

const count = (value: number, word: string) => `${value} ${value === 1 ? word : `${word}s`}`;
const listOf = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const timeOf = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const delayOf = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1_000)} s` : `${Math.round(ms / 60_000)} min`);

const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim();
const sentenceOf = (error: unknown) => {
  const text = textOf(error);
  return /[.!?]$/.test(text) ? text : `${text}.`;
};

// --- The title ----------------------------------------------------------------------------

export const added = (profile: string, source: string | undefined, data: Record<string, unknown>) =>
  line('info', 'added', `Added to the library${source ? ` by ${source}` : ''} with profile ${profile}.`, data);

export const metadataWait = (mediaType: string) =>
  line('info', 'metadata', mediaType === 'movie' ? 'The search waits for the TMDB metadata.' : 'The search waits for the episode list from TMDB.');
export const metadataMissing = (tries: number) => line('error', 'metadata', `The search did not start: the metadata did not load after ${tries} tries.`);
export const movieLoaded = () => line('info', 'metadata', 'TMDB loaded the metadata.');
export const episodesLoaded = (episodes: number, seasons: number) =>
  line('info', 'metadata', `TMDB loaded ${count(episodes, 'episode')} in ${count(seasons, 'season')}.`, { episodes, seasons });
export const metadataChanged = (changes: string[]) => line('info', 'metadata', `TMDB changed the metadata: ${changes.join(', ')}.`, { changes });
export const refreshStopped = (error: unknown, tries: number) => line('warn', 'metadata', `The metadata refresh stopped after ${tries} tries: ${sentenceOf(error)}`);
export const newEpisodes = (value: number) => count(value, 'new episode');
export const removedEpisodes = (value: number) => count(value, 'removed episode');

export const fileMissing = (path: string) => line('warn', 'file_missing', `The file "${path}" is missing from the library folder.`, { path });

// --- The search ---------------------------------------------------------------------------

// The reasons of a search round that do not come from the user.
const TRIGGERS: Record<string, string> = {
  'title added': 'the title was added',
  'search requested by an API caller': 'an API caller asked for it',
  'requested in Seerr': 'Seerr asked for it',
  'movie released': 'the movie was released',
  'episode aired': 'the episode aired',
  'found by RSS': 'RSS found a release',
  'upgrade search': 'the user asked for an upgrade',
  'RSS upgrade': 'RSS found an upgrade',
  'search other seasons': 'the user asked to search other seasons',
  'import ended': 'an import of this title ended',
  'import verification': 'the import verification ended',
  'episode map changed': 'the episode map changed',
  'episode season changed': 'the episode map changed',
  'apply numbering': 'the episode map changed',
};

// Every other reason is an action of the user. A search with no reason is a scheduled one.
export const searchStarted = (reason: string | undefined) =>
  line('info', 'search_started', `Search started: ${reason === undefined ? 'the scheduled time arrived' : (TRIGGERS[reason] ?? 'the user asked for it')}.`);

// Why an indexer gave no answer: its status, or the text of the error.
export const noAnswer = (indexer: string, error: unknown) => {
  const text = textOf(error);
  const status = /status (\d+)/.exec(text);
  return `${indexer} did not answer (${status ? `status ${status[1]}` : text.replace(/\.$/, '')}).`;
};

export function searched({ indexers, scope, releases, accepted, reasons, failures, data }: {
  indexers: string[]; scope: string; releases: number; accepted: number; reasons: { text: string; count: number }[]; failures: string[]; data: Record<string, unknown>;
}) {
  const rejected = reasons.length ? ` Rejected: ${reasons.slice(0, 3).map((reason) => `${reason.count} "${reason.text}"`).join(', ')}` : '';
  const silent = failures.length ? ` ${failures.join(' ')}` : '';
  return line(failures.length ? 'warn' : 'info', 'search', `${listOf(indexers)} returned ${count(releases, 'release')} for ${scope}. Accepted: ${accepted}.${rejected}${silent}`, data);
}

export const releaseRejected = (release: string, indexer: string, code: string, data: Record<string, unknown>) =>
  line('warn', 'release_rejected', `Rejected "${release}" from ${indexer}: ${REJECTION_TEXT[code] ?? 'The release does not pass the checks.'}`, data);

const sizeOf = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`);

export function releaseChosen({ release, indexer, quality, sizeBytes, seeders }: { release: string; indexer: string; quality: string | null; sizeBytes: number; seeders: number | null }, data: Record<string, unknown>) {
  const facts = [quality, sizeBytes > 0 ? sizeOf(sizeBytes) : null, seeders === null ? null : count(seeders, 'seeder')].filter(Boolean);
  return line('info', 'release_chosen', `Selected "${release}" from ${indexer}${facts.length ? ` (${facts.join(', ')})` : ''}.`, data);
}

// How a round that keeps its target waiting ended.
export type SearchEnd = { kind: 'none' | 'rejected' | 'not_due' | 'same' } | { kind: 'failed'; failures: string[] };

export function searchEnded(end: SearchEnd, nextAt: number, data: Record<string, unknown>) {
  const result = end.kind === 'failed' ? `Search ended: ${end.failures.join(' ')}`
    : end.kind === 'none' ? 'Search ended: no indexer returned a release.'
      : end.kind === 'rejected' ? 'Search ended: ladarr accepted no release.'
        : end.kind === 'not_due' ? 'Search ended: no indexer is due now.' : 'Searched again: the result is the same.';
  return line(end.kind === 'failed' ? 'warn' : 'info', 'search_ended', `${result} Next search: ${timeOf(nextAt)}.`, data);
}

export const searchStopped = (error: unknown, tries: number) => line('error', 'search_ended', `Search ended: ${sentenceOf(error)} ladarr tried ${tries} times.`);

const noSearch = (why: string) => line('info', 'search_ended', `No search: ${why}.`);
export const nothingDue = {
  noDate: () => noSearch('the movie has no release date'),
  notReleased: (at: number) => noSearch(`the movie is not released yet. Release date: ${timeOf(at)}`),
  hasFile: () => noSearch('the library already has the movie'),
  noEpisode: () => noSearch('no monitored episode is due'),
};

// --- The download and the import ----------------------------------------------------------

const started = (message: string, data: Record<string, unknown>) => line('info', 'download_started', message, data);

// The client has the torrent: ladarr sent it, or the user did.
export function downloadAccepted(client: string, { complete, external }: { complete: boolean; external: boolean }, data: Record<string, unknown>) {
  if (external) return started(`${client} has the torrent already. It belongs to the user. The download ${complete ? 'is complete' : 'continues'}.`, data);
  return started(`${client} accepted the torrent. The download ${complete ? 'is already complete' : 'started'}.`, data);
}
export const downloadListed = (client: string) => started(`${client} lists the torrent. The download started.`, { client });
export const downloadContinues = (client: string) => started(`${client} has the torrent. The download continues.`, { client });
export const downloadAttached = (name: string, client: string) => started(`ladarr attached the download "${name}" from ${client}.`, { name, client });

export const downloadCompleted = (files: number, data: Record<string, unknown>) =>
  line('info', 'download_completed', `The download is complete. The import of ${count(files, 'file')} started.`, { files, ...data });

export function imported({ path, method, validation, replaced, byHand = false }: { path: string; method: 'hardlink' | 'copy' | null; validation: string; replaced?: string | null; byHand?: boolean }) {
  const facts = [method === 'hardlink' ? 'hard link' : method, `validation: ${validation}`].filter(Boolean);
  const old = !replaced ? '' : replaced === path ? ' Replaced the previous file.' : ` Replaced "${replaced}".`;
  return line('info', 'import_completed', `Imported ${byHand ? 'by hand ' : ''}to "${path}" (${facts.join(', ')}).${old}`, { path, method, validation, ...(replaced ? { replaced } : {}) });
}
export const inLibrary = (path: string) => line('info', 'import_completed', `The file "${path}" is in the library. No download is necessary.`, { path });

// --- Waits and new tries ------------------------------------------------------------------

const waiting = (message: string, level: Level = 'info') => line(level, 'waiting', message);
export const wait = {
  noClient: () => waiting('The send waits: no download client is available.'),
  noSlot: (client: string) => waiting(`The send waits for a free download slot in ${client}.`),
  ratio: (rule: string) => waiting(`The send waits: the ratio rule "${rule}" holds its tracker.`),
  magnet: (step: 'search' | 'send', client: string | undefined) =>
    waiting(client ? `The ${step} waits for ${client} to read the data of the magnet link.` : `The ${step} waits: no download client is available to read the magnet link.`),
  budget: () => waiting('The search waits: it reached the request limit of this run. It continues in the next run.'),
  check: () => waiting('The check waits: no download client is available.'),
  openImport: () => waiting('The import waits: another import of this title is open.'),
  incomplete: (client: string) => waiting(`The import waits: ${client} reports that the download is not complete.`),
  clientLost: (client: string) => waiting(`${client} does not answer. ladarr checks it again.`, 'warn'),
  clientBack: (client: string) => waiting(`${client} answers again. The download continues.`),
};

export type Step = 'search' | 'send' | 'import' | 'retry' | 'grab' | 'local import' | 'metadata refresh';

export const retry = (error: unknown, step: Step, { attempt, maxAttempts, retryInMs }: { attempt: number; maxAttempts: number; retryInMs: number }) =>
  line('warn', 'retry', `${sentenceOf(error)} The ${step} starts again in ${delayOf(retryInMs)} (try ${attempt} of ${maxAttempts}).`, { try: attempt, maxTries: maxAttempts, error: textOf(error) });

// A step that ended its tries with no problem of its own. The user must act.
export const gaveUp = (error: unknown, tries: number) => line('error', 'blocked', `Stopped: ${sentenceOf(error)} ladarr tried ${tries} times.`, { error: textOf(error) });

// The targets that a job still works on. A target that stopped said why in its own line.
const working = (ids: readonly string[]) => ids.flatMap((id) => {
  const entry = db.data.queue[id];
  return entry && !['blocked', 'paused', 'cancelled', 'available'].includes(entry.state.kind) ? [entry] : [];
});

// A try of a job of these targets ended with an error: the log says when the next try starts, or that the tries ended.
export function jobFailed(failure: JobFailure, step: Step, ids: readonly string[]) {
  const { error, attempt, retryInMs } = failure;
  const searching = step === 'search';
  // A target that has its torrent does not wait for the search.
  const entries = working(ids).filter((entry) => !searching || !entry.transferHash);
  writeAll(entries, retryInMs !== null ? retry(error, step, { ...failure, retryInMs }) : searching ? searchStopped(error, attempt) : gaveUp(error, attempt));
}

// --- Blocks -------------------------------------------------------------------------------

// What stops a target, and what the user can do.
const PROBLEMS: Record<string, [string, string]> = {
  all_rejected: ['ladarr accepted no release', 'Select a release, or try again.'],
  no_indexers: ['no indexer is available', 'Add an indexer, then try again.'],
  pack_partial: ['the pack does not hold every episode', 'Search other seasons, or select a release.'],
  numbering_required: ['the release numbers these episodes in a different way', 'Save the episode map.'],
  file_unmapped: ['ladarr cannot match a file to this item', 'Map the file.'],
  coverage_unknown: ['the files do not identify this episode', 'Map the files.'],
  file_unreadable: ['the file is damaged or not a video', 'Select a different release.'],
  file_invalid: ['the file changed or has no video data', 'Map the file.'],
  file_not_found: ['no video file matches this item', 'Map the file.'],
  destination_exists: ['a file with this name is in the library folder, and ladarr did not replace it', 'Replace the file, or rename it.'],
  destination_outside_root: ['the destination is outside the library folder', 'Change the library settings.'],
  disk_full: ['the disk has no room for the file', 'Free some space, then try again.'],
  permission_denied: ['ladarr cannot write in the library folder', 'Correct the permissions, then try again.'],
  copy_incomplete: ['the copy is not complete', 'Try again.'],
  hard_link_unavailable: ['ladarr cannot make a hard link to the file', 'Put the file and the library on the same disk.'],
  import_failed: ['a file error occurred', 'Try again.'],
  path_outside_downloads: ['the files are outside the save folder of the download client', 'Correct the client settings.'],
  download_not_found: ['ladarr cannot read the download folder', 'Make sure that ladarr and the client use the same path.'],
  root_unavailable: ['the library folder is missing, or its disk is not mounted', 'Connect the disk, then try again.'],
  title_unavailable: ['the title is not in the library', 'Add the title again.'],
  torrent_exists: ['the torrent is in the client already, and ladarr did not add it', 'Attach the download.'],
  torrent_in_use: ['a different title uses this torrent', 'Select a different release.'],
  torrent_missing: ['the torrent is not in the client', 'Try again.'],
  client_error: ['the download client reports an error for this torrent', 'Try again.'],
  client_missing: ['no download client is configured', 'Add a download client.'],
  client_unreachable: ['the download client does not answer', 'Try again.'],
  client_rejected: ['the download client rejects the login', 'Correct the client settings.'],
  upload_source_missing: ['the torrent file is missing', 'Upload it again.'],
  invalid_torrent: ['the torrent is not valid', 'Select a different release.'],
  no_download_link: ['the release has no download link', 'Select a different release.'],
  indexer_unavailable: ['the indexer does not answer', 'Try again.'],
  indexer_rejected: ['the indexer rejects the API key', 'Sync the indexers.'],
  grab_failed: ['the release did not reach the client', 'Try again.'],
  too_many_attempts: ['too many releases did not download', 'Select a release, or try again.'],
  job_removed: ['the user removed the job', 'Try again.'],
};
const UNKNOWN: [string, string] = ['an unknown problem occurred', 'Try again.'];

export const problemOf = (code: string) => (PROBLEMS[code] ?? UNKNOWN)[0];

// The findings of the file check that have a code in place of words.
const DETAILS: Record<string, string> = { no_video: 'no video stream', unreadable: 'ffprobe cannot read it', too_short: 'the video is too short' };

// The line of a block. A block of the import names its check, when one found the problem.
export function blocked({ code, detail }: Problem, at: WorkPhase, { check, data }: { check?: string; data?: Record<string, unknown> } = {}) {
  const [problem, action] = PROBLEMS[code] ?? UNKNOWN;
  const message = check || at === 'importing'
    ? `Import stopped${check ? ` at the check "${check}"` : ''}: ${problem}${detail ? ` (${DETAILS[detail] ?? detail})` : ''}.`
    : `Stopped: ${problem}. ${action}`;
  return line('error', 'blocked', message, { code, ...(detail ? { detail } : {}), ...(check ? { check } : {}), ...data });
}

// --- The actions of the user --------------------------------------------------------------

const user = (action: string, data?: Record<string, unknown>) => line('info', 'user_action', `The user ${action}.`, data);
export const byUser = {
  paused: () => user('paused the item'),
  resumed: () => user('resumed the item'),
  retried: () => user('asked for a retry'),
  prioritized: () => user('set the priority'),
  unprioritized: () => user('removed the priority'),
  pausedQueue: () => user('paused the queue'),
  resumedQueue: () => user('resumed the queue'),
  selectedRelease: (release: string) => user(`selected the release "${release}"`, { release }),
  selectedFile: (file: string) => user(`selected the file "${file}"`, { file }),
  attached: (name: string, client: string) => user(`attached the download "${name}" from ${client}`, { name, client }),
  uploaded: (name: string) => user(`uploaded the torrent "${name}"`, { name }),
  removedTorrent: (client: string) => line('info', 'user_action', `The user removed the torrent from ${client}. The data stays on the disk.`, { client }),
  numbered: () => user('applied the new episode numbers'),
  replaced: () => user('asked to replace the library file'),
  discarded: () => user('discarded the episode'),
  deletedFile: (path: string) => user(`deleted the file "${path}" from the library`, { path }),
};

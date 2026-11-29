import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, MOVIE_RELEASE, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);
test.use({ actionTimeout: 15_000 });

const IMPORTED = 'Imported to "Movie Name (2019)/Movie Name (2019).mkv" (hard link, validation: ffprobe).';

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);

  // A movie that is finished.
  expect((await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'all' })).status).toBe(201);
  await expect.poll(() => stack.addRequests().length, { timeout: 30_000 }).toBe(1);
  stack.complete(MOVIE_RELEASE, { [`${MOVIE_RELEASE}.mkv`]: 'video-data' });
  await expect.poll(async () => (await stack.call('GET', '/queue/recent')).body.items.map((item: { id: string }) => item.id), { timeout: 60_000 }).toContain('movie:2');

  // A series that stays in the queue. The paused queue makes its targets and starts no search, so no new line comes.
  expect((await stack.call('POST', '/queue/pause', { paused: true })).status).toBe(200);
  expect((await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'all' })).status).toBe(201);
  await expect.poll(async () => (await stack.call('GET', '/queue')).body.items, { timeout: 30_000 }).toEqual([expect.objectContaining({ kind: 'group', titleKey: 'tv:1', total: 3 })]);
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});

const BASE = Date.now() - 60 * 60_000;
const itemFile = (name: string) => join(stack.folders.config, 'logs', 'items', `${name}.log`);

// A line of the log of the series, some seconds after the start. Without an episode, it is a line of the title.
function line(seconds: number, event: string, level: 'info' | 'warn' | 'error', episode: string | null, message: string) {
  const [season, number] = episode?.split('x') ?? [];
  const item = episode
    ? { itemId: `tv:1:${episode}`, target: `S0${season}E0${number}` }
    : { itemId: 'tv:1', target: 'Series' };
  return `${JSON.stringify({ time: new Date(BASE + seconds * 1_000).toISOString(), level, type: 'catalog', event, ...item, itemType: 'tv', titleKey: 'tv:1', title: 'Show Name', message })}\n`;
}

// Opens the log of the series that has these lines.
async function seriesLog(page: Page, lines: string[]) {
  writeFileSync(itemFile('tv_1'), lines.join(''));
  await page.goto(`${URL_BASE}/activity`);
  await page.getByRole('button', { name: /^Actions for Show Name/ }).click();
  await page.getByRole('menuitem', { name: 'Logs' }).click();
  const dialog = page.getByRole('dialog', { name: /^Logs of Show Name/ });
  await expect(dialog).toBeVisible();
  const rows = dialog.getByRole('listitem');
  return { dialog, rows, row: (message: string) => rows.filter({ hasText: message }) };
}

test('shows the full log of a finished item from the Completed panel', async ({ page }) => {
  await page.goto(`${URL_BASE}/activity`);
  await page.getByRole('button', { name: 'Completed', exact: true }).click();
  const finished = page.getByRole('dialog', { name: 'Completed', exact: true });
  await finished.getByRole('row').filter({ hasText: 'Movie Name (2019)' }).getByRole('button', { name: 'Logs', exact: true }).click();

  const log = page.getByRole('dialog').filter({ hasText: IMPORTED }).last();
  const rows = log.getByRole('listitem');
  await expect(rows.filter({ hasText: IMPORTED })).toBeVisible();
  await expect(rows.filter({ hasText: 'Added to the library with profile 1080p.' })).toBeVisible();
  // A movie has one target, so its rows name none.
  const sent = rows.filter({ hasText: 'qBittorrent accepted the torrent. The download started.' });
  await expect(sent).toHaveCount(1);
  await expect(sent).not.toContainText('Movie');
});

test('names the episodes of each row, and joins the same step of several episodes', async ({ page }) => {
  const added = 'Added to the library with profile 1080p.';
  const search = 'Search started: the user asked for it.';
  const single = 'The download is complete. The import of 1 file started.';
  const noClient = 'The send waits: no download client is available.';
  const accepted = 'qBittorrent accepted the torrent. The download started.';
  const lost = 'qBittorrent does not answer. ladarr checks it again.';
  const same = 'The same text of two events.';
  const { row } = await seriesLog(page, [
    line(0, 'added', 'info', null, added),
    // The lines of other steps come between the lines of one step.
    line(100, 'search_started', 'info', '1x1', search),
    line(101, 'download_completed', 'info', '1x2', single),
    line(102, 'search_started', 'info', '1x2', search),
    line(103, 'search_started', 'info', '1x3', search),
    line(200, 'waiting', 'info', '1x1', noClient),
    line(201, 'waiting', 'info', '1x3', noClient),
    // The third line comes 70 s after the first one, so it starts another row.
    line(400, 'download_started', 'info', '1x1', accepted),
    line(440, 'download_started', 'info', '1x2', accepted),
    line(470, 'download_started', 'info', '1x3', accepted),
    line(600, 'waiting', 'warn', '1x1', lost),
    line(601, 'waiting', 'info', '1x2', lost),
    line(700, 'waiting', 'info', '1x1', same),
    line(701, 'user_action', 'info', '1x2', same),
  ]);

  await expect(row(search)).toHaveCount(1);
  await expect(row(search)).toContainText('S01E01–E03');
  await expect(row(single)).toContainText('S01E02');
  await expect(row(added)).toHaveCount(1);
  await expect(row(added)).not.toContainText(/S\d\dE\d\d/);
  await expect(row(noClient)).toHaveCount(1);
  await expect(row(noClient)).toContainText('S01E01, E03');

  await expect(row(accepted)).toHaveCount(2);
  await expect(row(accepted).filter({ hasText: 'S01E01–E02' })).toHaveCount(1);
  await expect(row(accepted).filter({ hasText: 'S01E03' })).toHaveCount(1);

  // Another level or another event is another row.
  await expect(row(lost)).toHaveCount(2);
  await expect(row(lost).filter({ hasText: 'S01E01' }).getByText('Warning', { exact: true })).toBeVisible();
  await expect(row(lost).filter({ hasText: 'S01E02' }).getByText('Warning', { exact: true })).toHaveCount(0);
  await expect(row(same)).toHaveCount(2);
});

test('marks the warnings and the errors, and joins episodes of two seasons', async ({ page }) => {
  const stopped = 'Stopped: no indexer is available. Add an indexer, then try again.';
  const rejected = 'Rejected "Show.Name.S01E03.1080p.WEB-DL-BAD" from Tracker: The torrent is invalid.';
  const normal = 'Search started: the user asked for it.';
  const { row } = await seriesLog(page, [
    line(100, 'blocked', 'error', '1x2', stopped),
    line(101, 'blocked', 'error', '2x1', stopped),
    line(200, 'release_rejected', 'warn', '1x3', rejected),
    line(300, 'search_started', 'info', '1x1', normal),
  ]);
  const badge = (message: string, name: string) => row(message).getByText(name, { exact: true });

  await expect(row(stopped)).toHaveCount(1);
  await expect(row(stopped)).toContainText('S01E02, S02E01');
  await expect(badge(stopped, 'Error')).toBeVisible();
  await expect(badge(stopped, 'Warning')).toHaveCount(0);
  await expect(badge(rejected, 'Warning')).toBeVisible();
  await expect(badge(rejected, 'Error')).toHaveCount(0);
  await expect(row(normal)).toHaveCount(1);
  await expect(badge(normal, 'Warning')).toHaveCount(0);
  await expect(badge(normal, 'Error')).toHaveCount(0);
});

test('shows readable event names in the filter, and the raw name of an old event', async ({ page }) => {
  const names = {
    added: 'Added', metadata: 'Metadata', search_started: 'Search started', search: 'Search result', release_rejected: 'Release rejected',
    release_chosen: 'Release selected', search_ended: 'Search ended', download_started: 'Download started', download_completed: 'Download complete',
    import_completed: 'Import complete', waiting: 'Waiting', retry: 'Retry', blocked: 'Stopped', user_action: 'User action', file_missing: 'File missing',
    // An event of an older version.
    moved: 'moved',
  };
  const { dialog, rows } = await seriesLog(page, Object.keys(names).map((event, index) => line(index * 100, event, 'info', '1x1', `Line number ${index + 1}.`)));
  await expect(rows).toHaveCount(16);

  await dialog.getByRole('combobox', { name: 'Event', exact: true }).click();
  const option = (name: string) => page.getByRole('option', { name, exact: true });
  for (const name of ['All events', ...Object.values(names)]) await expect(option(name)).toBeVisible();
  await expect(page.getByRole('option')).toHaveCount(17);

  await option('Search result').click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Line number 4.');
});

test('keeps one row for each of two equal lines when new lines arrive', async ({ page }) => {
  const equal = 'TMDB changed the metadata: the title.';
  const twice = line(100, 'metadata', 'info', null, equal);
  const { rows, row } = await seriesLog(page, [twice, twice]);
  await expect(row(equal)).toHaveCount(2);

  // Rows with the same key stay on the page when the list changes.
  appendFileSync(itemFile('tv_1'), line(200, 'added', 'info', null, 'A new line.'));
  await expect(row('A new line.')).toBeVisible();
  await expect(rows).toHaveCount(3);
  await expect(row(equal)).toHaveCount(2);
});

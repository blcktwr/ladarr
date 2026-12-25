import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import type { Data, Title } from '../packages/server/src/types.ts';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

// A file record. Its size tells the files apart in the tab File, and its hash names its torrent.
type Seed = { name: string; size: number; hash?: string; episode?: [season: number, number: number]; missing?: boolean };

const [PACK, SECOND, THIRD] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));

let stack: Stack;
test.beforeEach(async () => {
  stack = await startStack();
});
test.afterEach(() => stack.stop());

// Adds the title, writes its file records while the server is down, and opens its page.
async function open(page: Page, mediaType: 'movie' | 'tv', tmdbId: number, files: Seed[], change?: (title: Title) => void) {
  const series = mediaType === 'tv';
  const key = `${mediaType}:${tmdbId}`;
  const cookie = await stack.createOwner();
  await page.context().addCookies([{ ...cookie, url: URL_BASE }]);
  await configure(stack, { client: false });
  expect((await stack.call('POST', '/library', { mediaType, tmdbId, add: 'paused' })).status).toBe(201);
  if (series) await expect.poll(async () => (await stack.call('GET', `/library/${key}/episodes?season=2`)).body.episodes?.length).toBe(2);
  await stack.server.stop();
  const database = join(stack.folders.config, 'db.json');
  const data: Data = JSON.parse(readFileSync(database, 'utf8'));
  const title = data.titles[key]!;
  change?.(title);
  for (const { name, size, hash, episode, missing = false } of files) {
    const abs = join(series ? stack.folders.tv : stack.folders.movies, name);
    if (!missing) writeFileSync(abs, 'x'.repeat(size));
    data.files[name] = {
      id: name, titleKey: key, path: name, sizeBytes: size, mtimeMs: missing ? 0 : statSync(abs).mtimeMs, addedAt: Date.now(), missing,
      episodes: episode ? [{ season: episode[0], number: episode[1] }] : [],
      download: hash ? { name: 'Original.Release', file: `release/${name}`, hash, clientId: 'retired', external: false } : null,
    };
    if (missing) continue;
    if (episode) title.episodes.find((item) => item.season === episode[0] && item.number === episode[1])!.fileId = name;
    else title.fileId ??= name;
  }
  writeFileSync(database, JSON.stringify(data));
  await stack.server.start();
  await page.goto(`${URL_BASE}/catalog/${mediaType}/${tmdbId}`);
}

// Adds an episode that the fake TMDB does not have, with no file.
const addEpisode = (title: Title, season: number, airDate: string) => title.episodes.push({ ...title.episodes[0]!, season, number: 1, airDate, fileId: null });

const detailButtons = (scope: Page | Locator) => scope.getByRole('button', { name: /^Show details of / });
const detailButton = (scope: Page | Locator, name: string) => scope.getByRole('button', { name: `Show details of ${name}`, exact: true });
const seasonRegion = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const episodeRow = (season: Locator, name: string) => season.getByRole('table', { name: 'Episodes' }).getByRole('row').filter({ hasText: name });

// Opens the table of episodes of a season, and returns the season.
async function expand(page: Page, name: string) {
  await page.getByRole('button', { name: `Show episodes of ${name}`, exact: true }).click();
  const season = seasonRegion(page, name);
  await expect(season.getByRole('table', { name: 'Episodes' }).getByRole('row').nth(1)).toContainText(/\d{2}\/\d{2}\/\d{4}/);
  return season;
}

async function openDetails(page: Page, button: Locator, name: string) {
  await button.click();
  const dialog = page.getByRole('dialog', { name: `Downloaded file ${name}`, exact: true });
  await expect(dialog.getByRole('tab')).toHaveText(['File', 'Torrent', 'Subtitles']);
  return dialog;
}

// The tabs File and Torrent show this file.
async function expectShown(dialog: Locator, file: Seed) {
  await dialog.getByRole('tab', { name: 'File', exact: true }).click();
  await expect(dialog.getByRole('tabpanel', { name: 'File' }).getByText(`${file.size} B`, { exact: true })).toBeVisible();
  await dialog.getByRole('tab', { name: 'Torrent', exact: true }).click();
  const panel = dialog.getByRole('tabpanel', { name: 'Torrent' });
  await expect(panel.getByText(file.hash ? `release/${file.name}` : 'No torrent for this file.', { exact: true })).toBeVisible();
}

async function close(dialog: Locator) {
  await dialog.getByText('Close', { exact: true }).click();
  await expect(dialog).toBeHidden();
}

// A dialog that covers one file has no file picker.
async function expectOneFile(dialog: Locator, file: Seed) {
  await expectShown(dialog, file);
  await expect(dialog.getByRole('combobox', { name: 'File', exact: true })).toHaveCount(0);
  await close(dialog);
}

// A dialog that covers several files lists them in its picker, and the tabs follow the choice.
async function expectFiles(page: Page, dialog: Locator, options: string[], chosen: Seed) {
  await dialog.getByRole('combobox', { name: 'File', exact: true }).click();
  await expect(page.getByRole('option')).toHaveText(options);
  await page.getByRole('option', { name: options.at(-1)!, exact: true }).click();
  await expectShown(dialog, chosen);
  await close(dialog);
}

test('a movie has one badge for each file, and the dialog of a badge covers only that file', async ({ page }) => {
  const files: Seed[] = [
    { name: 'Movie.One.1080p.WEB-DL.mkv', size: 5, hash: PACK },
    { name: 'Movie.Two.1080p.WEB-DL.mkv', size: 7, hash: PACK },
  ];
  // A file with no known resolution and a missing file give no badge.
  await open(page, 'movie', 2, [...files, { name: 'Movie.Three.mkv', size: 8 }, { name: 'Movie.Gone.2160p.WEB-DL.mkv', size: 9, hash: PACK, missing: true }]);

  const web = detailButton(page, 'WEB-DL 1080p');
  await expect(web).toHaveCount(2);
  await expect(detailButtons(page)).toHaveCount(2);
  for (const file of files) {
    const badge = web.filter({ hasText: `(${file.size} B)` });
    await expect(badge).toHaveText(`WEB-DL 1080p (${file.size} B)`);
    await expectOneFile(await openDetails(page, badge, '1080p'), file);
  }
});

test('a series that is whole in one torrent has one badge for each quality, and no button on a season or an episode', async ({ page }) => {
  const files: Seed[] = [
    { name: 'Two.Seasons.S01E01.1080p.WEB-DL.mkv', size: 1, hash: PACK, episode: [1, 1] },
    { name: 'Two.Seasons.S01E02.1080p.WEB-DL.mkv', size: 2, hash: PACK, episode: [1, 2] },
    { name: 'Two.Seasons.S02E03.1080p.WEB-DL.mkv', size: 3, hash: PACK, episode: [2, 3] },
    { name: 'Two.Seasons.S02E04.2160p.BluRay.mkv', size: 4, hash: PACK, episode: [2, 4] },
  ];
  // Specials and a season that has not aired need no file.
  await open(page, 'tv', 3, files, (title) => {
    addEpisode(title, 0, '2021-03-01');
    addEpisode(title, 3, '2099-01-01');
  });

  await expect(detailButtons(page)).toHaveText(['BluRay 2160p (4 B)', 'WEB-DL 1080p (6 B)']);
  for (const name of ['Season 1', 'Season 2']) {
    const season = await expand(page, name);
    await expect(season.getByRole('table')).toContainText('Available');
  }
  // The badges of the header are the only detail buttons.
  await expect(detailButtons(page)).toHaveCount(2);

  await expectOneFile(await openDetails(page, detailButton(page, 'BluRay 2160p'), '2160p'), files[3]!);
  const dialog = await openDetails(page, detailButton(page, 'WEB-DL 1080p'), '1080p');
  await expectFiles(page, dialog, ['S01E01', 'S01E02', 'S02E03'], files[2]!);
});

test('a season that is whole in one torrent has one button, and its episodes have none', async ({ page }) => {
  const files: Seed[] = [
    { name: 'Two.Seasons.S00E01.1080p.WEB-DL.mkv', size: 9, hash: SECOND, episode: [0, 1] },
    { name: 'Two.Seasons.S01E01.1080p.WEB-DL.mkv', size: 1, hash: PACK, episode: [1, 1] },
    { name: 'Two.Seasons.S01E02.1080p.WEB-DL.mkv', size: 2, hash: PACK, episode: [1, 2] },
    { name: 'Two.Seasons.S02E03.1080p.WEB-DL.mkv', size: 3, hash: SECOND, episode: [2, 3] },
    { name: 'Two.Seasons.S02E04.1080p.WEB-DL.mkv', size: 4, hash: THIRD, episode: [2, 4] },
  ];
  await open(page, 'tv', 3, files, (title) => addEpisode(title, 0, '2021-03-01'));

  // With the seasons closed, only the whole seasons have a button, and the header has no badge.
  const specialsButton = detailButton(seasonRegion(page, 'Specials'), 'Specials');
  const seasonButton = detailButton(seasonRegion(page, 'Season 1'), 'Season 1');
  await expect(specialsButton).toBeVisible();
  await expect(seasonButton).toBeVisible();
  await expect(detailButtons(page)).toHaveCount(2);

  const first = await expand(page, 'Season 1');
  await expect(detailButtons(first)).toHaveCount(1);
  const second = await expand(page, 'Season 2');
  await expect(detailButton(episodeRow(second, 'Season two episode 1'), 'S02E03')).toBeVisible();
  await expect(detailButton(episodeRow(second, 'Season two episode 2'), 'S02E04')).toBeVisible();
  await expect(detailButtons(second)).toHaveCount(2);

  await expectFiles(page, await openDetails(page, seasonButton, 'Season 1'), ['S01E01', 'S01E02'], files[2]!);
  await expectOneFile(await openDetails(page, specialsButton, 'Specials'), files[0]!);
  await expectOneFile(await openDetails(page, detailButton(second, 'S02E03'), 'S02E03'), files[3]!);
});

test('a season that lacks a file of an episode gives the buttons to its episodes', async ({ page }) => {
  const files: Seed[] = [
    { name: 'Two.Seasons.S01E01.1080p.WEB-DL.mkv', size: 1, hash: PACK, episode: [1, 1] },
    { name: 'Two.Seasons.S02E03.1080p.WEB-DL.mkv', size: 3, hash: PACK, episode: [2, 3] },
  ];
  // The torrent of season 1 lacks an episode. The episode of season 2 with no file has not aired.
  await open(page, 'tv', 3, files, (title) => {
    title.episodes.find((episode) => episode.season === 2 && episode.number === 4)!.airDate = '2099-01-01';
  });

  const first = await expand(page, 'Season 1');
  const second = await expand(page, 'Season 2');
  await expect(detailButton(episodeRow(first, 'Season one episode 1'), 'S01E01')).toBeVisible();
  await expect(detailButton(episodeRow(second, 'Season two episode 1'), 'S02E03')).toBeVisible();
  // No header badge, no season button, and no button for an episode with no file.
  await expect(detailButtons(page)).toHaveCount(2);

  await expectOneFile(await openDetails(page, detailButton(first, 'S01E01'), 'S01E01'), files[0]!);
});

test('files with no torrent, or from different torrents, give the buttons to the episodes', async ({ page }) => {
  const files: Seed[] = [
    { name: 'Two.Seasons.S01E01.1080p.WEB-DL.mkv', size: 1, episode: [1, 1] },
    { name: 'Two.Seasons.S01E02.1080p.WEB-DL.mkv', size: 2, episode: [1, 2] },
    { name: 'Two.Seasons.S02E03.1080p.WEB-DL.mkv', size: 3, hash: SECOND, episode: [2, 3] },
    { name: 'Two.Seasons.S02E03.720p.WEB-DL.mkv', size: 5, episode: [2, 3] },
    { name: 'Two.Seasons.S02E04.1080p.WEB-DL.mkv', size: 4, hash: THIRD, episode: [2, 4] },
  ];
  await open(page, 'tv', 3, files);

  const first = await expand(page, 'Season 1');
  const second = await expand(page, 'Season 2');
  await expect(detailButton(episodeRow(first, 'Season one episode 1'), 'S01E01')).toBeVisible();
  await expect(detailButton(episodeRow(first, 'Season one episode 2'), 'S01E02')).toBeVisible();
  await expect(detailButton(episodeRow(second, 'Season two episode 1'), 'S02E03')).toBeVisible();
  await expect(detailButton(episodeRow(second, 'Season two episode 2'), 'S02E04')).toBeVisible();
  // No header badge and no season button: a file with no torrent is not part of a common torrent.
  await expect(detailButtons(page)).toHaveCount(4);

  await expectOneFile(await openDetails(page, detailButton(first, 'S01E01'), 'S01E01'), files[0]!);
  await expectOneFile(await openDetails(page, detailButton(second, 'S02E04'), 'S02E04'), files[4]!);
  // An episode with two files has the picker, with those files only.
  const dialog = await openDetails(page, detailButton(second, 'S02E03'), 'S02E03');
  await dialog.getByRole('combobox', { name: 'File', exact: true }).click();
  await expect(page.getByRole('option')).toHaveCount(2);
});

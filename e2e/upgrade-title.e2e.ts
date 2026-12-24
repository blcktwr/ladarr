import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { Data } from '../packages/server/src/types.ts';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;

test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
  // The backup keeps the problem alerts away, so the only alerts are those of the page.
  for (const [path, body] of [['/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' }], ['/library', { mediaType: 'tv', tmdbId: 1, add: 'paused' }], ['/backups', {}]] as const) {
    const res = await stack.call('POST', path, body);
    if (res.status >= 300) throw new Error(`POST ${path} answered ${res.status}: ${JSON.stringify(res.body)}`);
  }
  // The movie gets a library file, and it is not paused. The series has no file.
  await stack.server.stop();
  const database = join(stack.folders.config, 'db.json');
  const data: Data = JSON.parse(readFileSync(database, 'utf8'));
  const path = 'Movie Name (2019)/Movie Name (2019).mkv';
  mkdirSync(join(stack.folders.movies, 'Movie Name (2019)'), { recursive: true });
  writeFileSync(join(stack.folders.movies, path), 'video');
  const { size, mtimeMs } = statSync(join(stack.folders.movies, path));
  data.files.movie = { id: 'movie', titleKey: 'movie:2', path, sizeBytes: size, mtimeMs, addedAt: Date.now(), missing: false, episodes: [], source: 'webdl', resolution: 1080, download: null };
  Object.assign(data.titles['movie:2']!, { paused: false, folder: 'Movie Name (2019)', fileId: 'movie' });
  writeFileSync(database, JSON.stringify(data));
  await stack.server.start();
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});

async function openMenu(page: Page, path: string) {
  await page.goto(`${URL_BASE}/catalog/${path}`);
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  return page.getByRole('menu').getByRole('menuitem', { name: 'Upgrade', exact: true });
}

test('Upgrade is disabled for a title with no file', async ({ page }) => {
  await expect(await openMenu(page, 'tv/1')).toBeDisabled();
});

test('with no upgrade setting on, Upgrade shows an alert whose action opens the Upgrades section', async ({ page }) => {
  const upgrade = await openMenu(page, 'movie/2');
  await expect(upgrade).toBeEnabled();
  const preview = page.waitForRequest((request) => request.url().endsWith('/api/library/search/preview'));
  await upgrade.click();
  expect((await preview).postDataJSON()).toEqual({ kind: 'upgrades', keys: ['movie:2'] });
  await expect(page.getByRole('dialog', { name: 'Search for upgrades' })).toHaveCount(0);

  const notices = page.getByRole('region', { name: 'Notifications' });
  await expect(notices.getByText('Upgrades are not set up.')).toBeVisible();
  await notices.getByText('Open settings', { exact: true }).click();
  await expect(page).toHaveURL(/\/settings#upgrades$/);
  await expect(page.getByRole('region', { name: 'Upgrades' })).toBeInViewport();
});

test('with an upgrade setting on, Upgrade starts the search and shows the notice', async ({ page }) => {
  expect((await stack.call('PATCH', '/settings', { autoUpgrade: { audio: true } })).status).toBe(200);
  const upgrade = await openMenu(page, 'movie/2');
  const search = page.waitForResponse((response) => response.url().endsWith('/api/library/search') && response.request().method() === 'POST');
  await upgrade.click();
  expect((await search).status()).toBe(202);
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Added to the queue')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { hashOf, makeTorrent } from '../packages/server/tests/helpers/test-pipeline.ts';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE } from './stack.ts';

test.use({ actionTimeout: 15_000 });

async function openUpload(page: Page) {
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Upload torrent', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Upload torrent' });
  await expect(dialog.getByLabel('Torrent file', { exact: true })).toBeVisible();
  return dialog;
}

const input = (buffer: Buffer) => ({ name: 'chosen.torrent', mimeType: 'application/x-bittorrent', buffer });
const magnetOf = (name: string, hash: string) => `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`;

async function expectError(dialog: Locator, field: Locator, message: string) {
  await expect(dialog.getByText(message, { exact: true })).toBeVisible();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(message);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
}

test('reviews folder mapping before download and keeps the accepted file and original torrent across a restart', async ({ page, context }) => {
  test.setTimeout(150_000);
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    const client = (await stack.call('GET', '/clients')).body.clients[0];
    expect((await stack.call('PUT', `/clients/${client.id}`, { ...client, auth: { type: 'password', username: 'admin' }, maxDownloads: 1 })).status).toBe(200);
    await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' });
    await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'future' });
    await expect.poll(async () => (await stack.call('GET', '/library/tv:1/episodes?season=1')).body.episodes?.length).toBe(3);

    await page.goto(`${URL_BASE}/catalog/movie/2`);
    const submissions: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/torrent')) submissions.push(r.url()); });
    const movieDialog = await openUpload(page);
    await expect(movieDialog.getByRole('combobox', { name: 'Mapping method' })).toHaveCount(0);
    await movieDialog.getByRole('button', { name: 'Cancel' }).click();
    expect(submissions).toHaveLength(0);
    const movie = 'Movie upload';
    const movieFile = ['Feature.mkv'];
    const movieHash = hashOf(movie, movieFile);
    await openUpload(page);
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      movieDialog.getByLabel('Torrent file', { exact: true }).click(),
    ]);
    await chooser.setFiles(input(makeTorrent(movie, movieFile)));
    expect(submissions).toHaveLength(0);
    await movieDialog.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect.poll(() => stack.qbit.torrents.has(movieHash)).toBe(true);
    expect(submissions).toHaveLength(1);

    const pack = 'Release folders';
    const paths = ['Season 1/1.mkv', 'Season 2/1.mkv'];
    const bytes = makeTorrent(pack, paths, 'Keep the complete torrent file across the restart.');
    const hash = hashOf(pack, paths);
    await page.goto(`${URL_BASE}/catalog/tv/1`);
    const dialog = page.getByRole('dialog', { name: 'Upload torrent' });
    const chooseFolders = async () => {
      await openUpload(page);
      const before = submissions.length;
      const method = dialog.getByRole('combobox', { name: 'Mapping method' });
      await expect(method).toContainText('Default');
      await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
      await method.click();
      await page.getByRole('option', { name: 'Numeric bulk mapping by folder' }).click();
      expect(submissions).toHaveLength(before);
      const transfer = await page.evaluateHandle((data) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(data)], 'chosen.torrent'));
        return transfer;
      }, [...bytes]);
      const field = dialog.getByLabel('Torrent file', { exact: true });
      await field.dispatchEvent('dragover', { dataTransfer: transfer });
      await field.dispatchEvent('drop', { dataTransfer: transfer });
      await transfer.dispose();
      await expect(dialog.getByRole('combobox', { name: /Season 2\/1\.mkv/ })).toHaveValue(/S01E02.*Episode 2/i);
      await expect(dialog.getByText('chosen.torrent', { exact: true })).toBeVisible();
    };
    await chooseFolders();
    await dialog.getByRole('combobox', { name: 'Mapping method' }).click();
    await page.getByRole('option', { name: 'Default', exact: true }).click();
    await expect(dialog.getByRole('combobox', { name: /Season 2\/1\.mkv/ })).toHaveValue('Unassigned');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(stack.qbit.torrents.size).toBe(1);
    expect((await stack.call('GET', '/queue/entries/tv:1:1x1')).status).toBe(404);

    await chooseFolders();
    await dialog.getByRole('combobox', { name: /Season 2\/1\.mkv/ }).click();
    await page.getByRole('option', { name: /S01E02.*Episode 2/i }).click();
    await page.getByRole('option', { name: /S01E03.*Episode 3/i }).click();
    await page.keyboard.press('Escape');
    const apply = dialog.getByRole('button', { name: 'Import', exact: true });
    await page.route('**/api/library/tv:1/torrent/apply', (route) => route.fulfill({ status: 502, json: { error: 'client_unreachable' } }), { times: 1 });
    await apply.click();
    await expectError(dialog, dialog.getByLabel('Torrent file', { exact: true }), 'The download client does not answer.');
    await apply.click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await stack.call('GET', '/queue/entries/tv:1:1x3')).body.entry?.phase).toBe('waiting_slot');
    expect(stack.qbit.torrents.has(hash)).toBe(false);
    await stack.restart();
    stack.complete(movie, { 'Feature.mkv': 'M'.repeat(1000) }, movieHash);
    await expect.poll(() => stack.qbit.torrents.has(hash), { timeout: 40_000 }).toBe(true);
    expect(stack.qbit.receivedTorrents.filter((file) => file.equals(bytes))).toHaveLength(1);
    stack.complete(pack, { [paths[0]!]: 'A'.repeat(1000), [paths[1]!]: 'C'.repeat(1000) }, hash);
    const libraryFiles = async () => (await stack.call('GET', '/library/tv:1/files')).body.files as { path: string; episodes: { number: number }[] }[];
    await expect.poll(async () => (await libraryFiles()).length, { timeout: 40_000 }).toBe(2);
    const files = await libraryFiles();
    expect(files.flatMap((f) => f.episodes.map((e) => e.number)).sort()).toEqual([1, 3]);
    expect(readFileSync(join(stack.folders.tv, files.find((f) => f.episodes[0]?.number === 3)!.path), 'utf8')).toBe('C'.repeat(1000));
    expect(stack.tracker.state.searches).toEqual([]);
    expect(stack.tracker.state.downloads).toEqual([]);
  } finally {
    await stack.stop();
  }
});

test('imports a movie from a magnet link', async ({ page, context }) => {
  test.setTimeout(120_000);
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' });
    const name = 'Movie magnet';
    const files = ['Feature.mkv'];
    const hash = hashOf(name, files);
    stack.qbit.metadata.set(hash, files.map((file) => `${name}/${file}`));

    await page.goto(`${URL_BASE}/catalog/movie/2`);
    const dialog = await openUpload(page);
    const link = dialog.getByRole('textbox', { name: 'Magnet link' });
    const magnet = dialog.getByRole('button', { name: 'Magnet', exact: true });
    const continueButton = dialog.getByRole('button', { name: 'Continue', exact: true });
    await expect(link).toHaveCount(0);
    const [magnetBox, continueBox] = [await magnet.boundingBox(), await continueButton.boundingBox()];
    expect(Math.abs(magnetBox!.y + magnetBox!.height / 2 - (continueBox!.y + continueBox!.height / 2))).toBeLessThan(2);

    await magnet.click();
    await expect(link).toBeVisible();
    await expect(dialog.getByLabel('Torrent file', { exact: true })).toHaveCount(0);
    await expect(magnet).toHaveCount(0);
    await expect(continueButton).toBeDisabled();

    await link.fill('not a magnet link');
    await continueButton.click();
    await expectError(dialog, link, 'Paste a valid magnet link.');

    await link.fill(magnetOf('Unknown magnet', hashOf('Unknown magnet', files)));
    await continueButton.click();
    await expectError(dialog, link, 'The download client cannot read the magnet link.');

    await link.fill(magnetOf(name, hash));
    await continueButton.click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => stack.qbit.torrents.has(hash)).toBe(true);
    expect(stack.qbit.receivedTorrents).toEqual([]);
  } finally {
    await stack.stop();
  }
});

test('imports the chosen file of a movie magnet with several videos', async ({ page, context }) => {
  test.setTimeout(120_000);
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' });
    const name = 'Two films';
    const files = [{ file: 'One.mkv', length: 2048 }, { file: 'notes.nfo', length: 100 }, { file: 'sample.mkv', length: 1024 }, { file: 'Two.mkv', length: 3072 }];
    const hash = hashOf(name, files.map(({ file }) => file));
    stack.qbit.metadata.set(hash, files.map(({ file, length }) => ({ path: `${name}/${file}`, length })));

    await page.goto(`${URL_BASE}/catalog/movie/2`);
    const dialog = await openUpload(page);
    await dialog.getByRole('button', { name: 'Magnet', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Magnet link' }).fill(magnetOf(name, hash));
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();

    const choose = page.getByRole('dialog', { name: 'Choose the file' });
    await expect(choose).toBeVisible();
    await expect(choose.getByRole('textbox', { name: 'Magnet link' })).toHaveCount(0);
    await expect(choose.getByLabel('Torrent file', { exact: true })).toHaveCount(0);
    await expect(choose.getByRole('button', { name: 'Magnet', exact: true })).toHaveCount(0);
    const importButton = choose.getByRole('button', { name: 'Import', exact: true });
    const tree = choose.getByRole('region', { name: 'Files in the torrent', exact: true });
    const one = tree.getByRole('treeitem', { name: 'One.mkv 2.0 KiB', exact: true });
    const two = tree.getByRole('treeitem', { name: 'Two.mkv 3.0 KiB', exact: true });
    await expect(one).toBeVisible();
    await expect(tree.getByRole('treeitem')).toHaveCount(4);
    for (const disabled of [tree.getByRole('treeitem', { name: 'notes.nfo 100 B', exact: true }), tree.getByRole('treeitem', { name: 'sample.mkv 1.0 KiB', exact: true })]) {
      await expect(disabled).toHaveAttribute('aria-disabled', 'true');
    }
    for (const video of [one, two]) await expect(video).not.toHaveAttribute('aria-disabled', 'true');
    await expect(tree.getByRole('treeitem', { selected: true })).toHaveCount(0);
    await expect(choose.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
    await expect(importButton).toBeDisabled();
    expect(stack.qbit.torrents.has(hash)).toBe(false);

    await one.click();
    await expect(one).toHaveAttribute('aria-selected', 'true');
    await expect(importButton).toBeEnabled();
    await two.click();
    await expect(two).toHaveAttribute('aria-selected', 'true');
    await expect(one).toHaveAttribute('aria-selected', 'false');
    const [apply] = await Promise.all([
      page.waitForRequest('**/api/library/movie:2/torrent/apply'),
      importButton.click(),
    ]);
    expect(apply.postDataJSON().files).toEqual([{ path: `${name}/Two.mkv`, episodes: [] }]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => stack.qbit.torrents.has(hash)).toBe(true);
    expect(stack.qbit.receivedTorrents).toEqual([]);
  } finally {
    await stack.stop();
  }
});

test('goes back to the torrent file when the import of the chosen file fails', async ({ page, context }) => {
  test.setTimeout(120_000);
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' });

    await page.goto(`${URL_BASE}/catalog/movie/2`);
    const dialog = await openUpload(page);
    const field = dialog.getByLabel('Torrent file', { exact: true });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), field.click()]);
    await chooser.setFiles(input(makeTorrent('Two films', ['One.mkv', 'Two.mkv'])));
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();

    const choose = page.getByRole('dialog', { name: 'Choose the file' });
    const tree = choose.getByRole('region', { name: 'Files in the torrent', exact: true });
    await expect(tree).toBeVisible();
    await expect(choose.getByLabel('Torrent file', { exact: true })).toHaveCount(0);
    await expect(choose.getByRole('button', { name: 'Magnet', exact: true })).toHaveCount(0);
    await tree.getByRole('treeitem', { name: /^Two\.mkv/ }).click();
    stack.qbit.control.down = true;
    await choose.getByRole('button', { name: 'Import', exact: true }).click();

    await expectError(dialog, field, 'The download client does not answer.');
    await expect(dialog.getByText('chosen.torrent', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Files in the torrent', exact: true })).toHaveCount(0);
  } finally {
    await stack.stop();
  }
});

test('maps the episodes of a series magnet before it imports', async ({ page, context }) => {
  test.setTimeout(120_000);
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'future' });
    await expect.poll(async () => (await stack.call('GET', '/library/tv:1/episodes?season=1')).body.episodes?.length).toBe(3);
    const pack = 'Magnet folders';
    const paths = ['Season 1/1.mkv', 'Season 2/1.mkv'];
    const hash = hashOf(pack, paths);
    stack.qbit.metadata.set(hash, paths.map((path) => `${pack}/${path}`));

    await page.goto(`${URL_BASE}/catalog/tv/1`);
    const dialog = await openUpload(page);
    await dialog.getByRole('button', { name: 'Magnet', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Magnet link' }).fill(magnetOf(pack, hash));
    const second = dialog.getByRole('combobox', { name: /Season 2\/1\.mkv/ });
    await expect(second).toHaveValue('Unassigned');
    const method = dialog.getByRole('combobox', { name: 'Mapping method' });
    await method.click();
    await page.getByRole('option', { name: 'Numeric bulk mapping by folder' }).click();
    await expect(second).toHaveValue(/S01E02.*Episode 2/i);

    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => ['waiting_slot', 'downloading'].includes((await stack.call('GET', '/queue/entries/tv:1:1x2')).body.entry?.phase)).toBe(true);
    expect(stack.qbit.receivedTorrents).toEqual([]);
  } finally {
    await stack.stop();
  }
});

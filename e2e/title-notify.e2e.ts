import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
  // A paused title has no search of its own, so nothing downloads while the tests run.
  for (const [mediaType, tmdbId] of [['movie', 2], ['tv', 1]] as const) {
    const added = await stack.call('POST', '/library', { mediaType, tmdbId, add: 'paused' });
    if (added.status >= 300) throw new Error(`POST /library answered ${added.status}: ${JSON.stringify(added.body)}`);
  }
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});

const bell = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Notify', exact: true });
const saved = async (key: string) => (await stack.call('GET', `/library/${key}`)).body.title.notify;

// The add of a series turns its bell on, and the add of a movie does not.
for (const [name, path, key, added] of [['movie', 'catalog/movie/2', 'movie:2', false], ['series', 'catalog/tv/1', 'tv:1', true]] as const) {
  test(`the bell of a library ${name} stays after a reload`, async ({ page }) => {
    await page.goto(`${URL_BASE}/${path}`);
    await expect(bell(page)).toHaveAttribute('aria-pressed', String(added));
    for (const notify of [!added, added]) {
      await bell(page).click();
      await expect(bell(page)).toHaveAttribute('aria-pressed', String(notify));
      await expect.poll(() => saved(key)).toBe(notify);
      await page.reload();
      await expect(bell(page)).toHaveAttribute('aria-pressed', String(notify));
    }
  });
}

test('a bell that the server does not save shows the failure message, and does not change', async ({ page }) => {
  await page.route(/\/api\/library\/movie(:|%3A)2$/i, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, json: { error: 'internal' } }) : route.fallback()));
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'false');
  await bell(page).click();
  await expect(page.getByText('The request did not complete. Try again.').first()).toBeVisible();
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'false');
});

test('only a title of the library has a bell, and the episodes have no notice column', async ({ page }) => {
  await page.goto(`${URL_BASE}/catalog/tv/1`);
  await page.getByRole('button', { name: 'Show episodes of Season 1', exact: true }).click();
  const table = page.getByRole('region', { name: 'Season 1', exact: true }).getByRole('table', { name: 'Episodes' });
  await expect(table.getByRole('columnheader')).toHaveText(['#', 'Title', 'Air date', 'Status']);
  await expect(table.getByRole('checkbox')).toHaveCount(0);
  await expect(bell(page)).toBeVisible();

  await page.goto(`${URL_BASE}/catalog/tv/3`);
  await expect(page.getByRole('main').getByRole('button', { name: 'Add', exact: true })).toBeVisible();
  await expect(bell(page)).toHaveCount(0);
});

test('the settings have the browser notifications and the new webhook event', async ({ page }) => {
  await page.goto(`${URL_BASE}/settings`);
  // No test subscribes, because a subscription goes to a real push service.
  const section = page.getByRole('region', { name: 'Send notification when...', exact: true });
  const checkbox = (name: string) => section.getByRole('checkbox', { name, exact: true });
  const all = checkbox('Notify this browser');
  await expect(all).toBeVisible();
  await expect(all).not.toBeChecked();
  // The checkbox of all the types has a name, and no text on the page.
  await expect(section.getByText('Notify this browser')).toHaveCount(0);
  await expect(section.getByRole('checkbox')).toHaveCount(10);
  for (const name of ['A title is stuck', 'Completed', 'Title with bell downloaded', 'A title is upgraded', 'A torrent is deleted and needs a replacement', 'Ratio hold', 'Ratio release', 'Ratio error', 'Freeleech end']) {
    await expect(section.getByText(name, { exact: true })).toBeVisible();
    await expect(checkbox(name)).not.toBeChecked();
  }
  // It is at the top right corner of the section, above the types.
  const [area, corner, first] = await Promise.all([section, all, checkbox('A title is stuck')].map(async (item) => (await item.boundingBox())!));
  expect(Math.abs(area!.x + area!.width - (corner!.x + corner!.width)), 'gap at the right').toBeLessThan(1);
  expect(corner!.y + corner!.height).toBeLessThanOrEqual(first!.y);

  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Add webhook' }).click();
  await page.getByRole('dialog', { name: 'Add a webhook' }).getByRole('combobox', { name: 'Event' }).click();
  for (const name of ['Title with bell downloaded', 'Upgraded', 'Torrent deleted']) {
    await expect(page.getByRole('option', { name, exact: true })).toBeVisible();
  }
});

test('the server gives the service worker, the manifest, and the icons', async ({ page }) => {
  const get = async (path: string) => {
    const res = await fetch(`${URL_BASE}/${path}`);
    expect(res.status, path).toBe(200);
    return res;
  };
  const worker = await get('sw.js');
  expect(worker.headers.get('content-type')).toContain('javascript');
  expect(await worker.text()).toContain('notificationclick');

  // A path with no file answers with the page, so each check reads the content.
  const manifest = await get('manifest.webmanifest');
  expect(manifest.headers.get('content-type')).toContain('json');
  expect(await manifest.json()).toMatchObject({ display: 'standalone', start_url: './', scope: './' });

  for (const [path, size] of [['apple-touch-icon.png', 180], ['icon-512.png', 512]] as const) {
    const icon = await get(path);
    expect(icon.headers.get('content-type'), path).toBe('image/png');
    // The width and the height are in the first chunk of a PNG file.
    const bytes = Buffer.from(await icon.arrayBuffer());
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], path).toEqual([size, size]);
  }

  // The links are relative, so they work under a URL base.
  await page.goto(`${URL_BASE}/settings`);
  for (const [rel, path] of [['manifest', 'manifest.webmanifest'], ['apple-touch-icon', 'apple-touch-icon.png']] as const) {
    const link = page.locator(`link[rel="${rel}"]`);
    await expect(link).toHaveAttribute('href', /^(?!\/|https?:)/);
    expect(await link.evaluate((element: HTMLLinkElement) => element.href), rel).toBe(`${URL_BASE}/${path}`);
  }
});

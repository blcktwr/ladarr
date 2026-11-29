import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack, { client: false });
  const added = await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' });
  if (added.status !== 201) throw new Error(`POST /library answered ${added.status}: ${JSON.stringify(added.body)}`);
});
test.afterAll(() => stack.stop());
test.beforeEach(({ context }) => context.addCookies([{ ...cookie, url: URL_BASE }]));

const requestsOf = (path: string) => stack.tmdb.requests.filter((request) => request === path).length;

// Reads one image and one answer of TMDB, and returns the requests that reached TMDB until now. The read does not
// use the browser, because the browser keeps its own copy of an image.
async function read() {
  const image = await fetch(`${URL_BASE}/api/images/w92/movie-poster.svg`, { headers: { cookie: `${cookie.name}=${cookie.value}` } });
  expect(image.status).toBe(200);
  expect((await stack.call('GET', '/search/movie/2/cast')).status).toBe(200);
  return { images: requestsOf('/t/p/w92/movie-poster.svg'), data: requestsOf('/movie/2/credits') };
}

const cacheSection = (page: Page) => page.getByRole('region', { name: 'Cache', exact: true });
const cacheRow = (page: Page, name: string) => cacheSection(page).getByRole('listitem').filter({ hasText: name });
const clearButton = (page: Page, name: string) => cacheRow(page, name).getByRole('button', { name: 'Clear', exact: true });
const failure = (page: Page) => page.getByRole('region', { name: 'Notifications' }).getByText('The request did not complete.');

// The image loads, and its address is on the local server.
async function expectLocalImage(page: Page, file: string) {
  const image = page.getByRole('main').locator(`img[src$="/${file}"]`).first();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
  const src = await image.evaluate((node: HTMLImageElement) => node.src);
  expect(src.startsWith(`${URL_BASE}/api/images/`), src).toBe(true);
}

test('the pages load their images from the local server', async ({ page }) => {
  for (const path of ['/catalog', '/discovery']) {
    await page.goto(`${URL_BASE}${path}`);
    await expectLocalImage(page, 'movie-poster.svg');
  }
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  await expectLocalImage(page, 'movie-poster.svg');
  await expectLocalImage(page, 'movie-backdrop.svg');
  // The server read the image from the image host.
  expect(stack.tmdb.requests).toContain('/t/p/w1280/movie-backdrop.svg');
});

test('General shows the Cache section, and each button clears its cache', async ({ page }) => {
  const first = await read();
  expect(await read()).toEqual(first);

  await page.goto(`${URL_BASE}/settings`);
  await expect(cacheSection(page).getByRole('listitem')).toHaveText([/Images/, /Movies \/ TVs/]);

  const clear = async (row: string, kind: 'images' | 'data') => {
    const button = clearButton(page, row);
    const [response] = await Promise.all([
      page.waitForResponse((reply) => reply.request().method() === 'DELETE' && new URL(reply.url()).pathname === `/api/cache/${kind}`),
      button.click(),
    ]);
    expect(response.status()).toBe(200);
    await expect(button).toBeEnabled();
  };

  await clear('Images', 'images');
  expect(await read()).toEqual({ images: first.images + 1, data: first.data });
  await clear('Movies / TVs', 'data');
  expect(await read()).toEqual({ images: first.images + 1, data: first.data + 1 });
});

test('shows the pending state of a clear, and an alert when the request does not complete', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/cache/images', async (route) => {
    await held;
    await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
  });
  await page.goto(`${URL_BASE}/settings`);
  const button = clearButton(page, 'Images');

  await button.click();
  await expect(button).toHaveAttribute('aria-busy', 'true');
  release();
  await expect(failure(page)).toBeVisible();
  await expect(button).toBeEnabled();
});

test('each checkbox turns its cache off at once, and the choice stays after a reload', async ({ page }) => {
  const saved = async () => (await stack.call('GET', '/settings')).body.settings.cache;
  const before = await saved();
  const box = (name: string) => cacheSection(page).getByRole('checkbox', { name, exact: true });
  // Clicks one checkbox, waits for the server to save it, and reloads the page.
  const toggle = async (name: string, images: boolean, data: boolean) => {
    await box(name).click();
    await expect.poll(saved).toEqual({ images, data });
    await page.reload();
    await expect(box('Images')).toBeChecked({ checked: images });
    await expect(box('Movies / TVs')).toBeChecked({ checked: data });
  };

  await page.goto(`${URL_BASE}/settings`);
  await expect(box('Images')).toBeChecked();
  await expect(box('Movies / TVs')).toBeChecked();
  // Both caches hold an answer now.
  const start = await read();
  try {
    await toggle('Images', false, true);
    await read();
    expect(await read()).toEqual({ images: start.images + 2, data: start.data });
    await toggle('Images', true, true);

    await toggle('Movies / TVs', true, false);
    await read();
    // The images that were saved before are still there.
    expect(await read()).toEqual({ images: start.images + 2, data: start.data + 2 });
    await toggle('Movies / TVs', true, true);
    expect(await read()).toEqual({ images: start.images + 2, data: start.data + 2 });
  } finally {
    await stack.call('PATCH', '/settings', { cache: before });
  }
});

test('shows an alert when the save of a checkbox does not complete', async ({ page }) => {
  await page.route('**/api/settings', (route) =>
    route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : route.continue(),
  );
  await page.goto(`${URL_BASE}/settings`);
  const images = cacheSection(page).getByRole('checkbox', { name: 'Images', exact: true });
  await expect(images).toBeChecked();
  await images.click();
  await expect(failure(page)).toBeVisible();
});

test('shows the size of each cache, and updates it after a clear', async ({ page }) => {
  // A size as the page writes it. It does not match the end of a larger number.
  const shows = (size: string) => new RegExp(`(?<![\\d.])${size.replace('.', '\\.')}`);
  // The test caches are small, so each size is in KiB.
  const kib = (bytes: number) => {
    expect(bytes).toBeGreaterThanOrEqual(1024);
    expect(bytes).toBeLessThan(1024 * 1024);
    return shows(`${(bytes / 1024).toFixed(1)} KiB`);
  };
  // The caches hold one read only.
  for (const kind of ['images', 'data']) expect((await stack.call('DELETE', `/cache/${kind}`)).status).toBe(200);
  await read();
  await page.goto(`${URL_BASE}/settings`);
  const { body: sizes } = await stack.call('GET', '/cache');
  await expect(cacheRow(page, 'Images')).toContainText(kib(sizes.images));
  await expect(cacheRow(page, 'Movies / TVs')).toContainText(kib(sizes.data));

  await clearButton(page, 'Images').click();
  await expect(cacheRow(page, 'Images')).toContainText(shows('0 B'));
  await expect(cacheRow(page, 'Movies / TVs')).toContainText(kib(sizes.data));
  await clearButton(page, 'Movies / TVs').click();
  await expect(cacheRow(page, 'Movies / TVs')).toContainText(shows('0 B'));
});

test('shows an unknown size when the size request does not complete', async ({ page }) => {
  await page.route('**/api/cache', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await page.goto(`${URL_BASE}/settings`);
  for (const name of ['Images', 'Movies / TVs']) await expect(cacheRow(page, name)).toContainText('unknown');
});

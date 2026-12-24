import type { DiscoveryPage } from '@ladarr/shared/types';
import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack, { client: false });
});
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});
test.afterAll(() => stack.stop());

// A page of this size puts the end of the list far below the screen, so the list stays idle until the test scrolls.
const PAGE_SIZE = 48;
const numbers = (after: number, count = PAGE_SIZE) => Array.from({ length: count }, (_, index) => after + index + 1);

// A page of the library is a page of Discovery with one row of titles that are in the library.
const catalogPage = (page: number): DiscoveryPage => ({
  page,
  totalPages: 4,
  rows: [{ id: 'titles', results: numbers((page - 1) * PAGE_SIZE).map((tmdbId) => ({ mediaType: 'movie', tmdbId, title: `Title ${tmdbId}`, year: 2019, overview: '', posterPath: null, originalLanguage: 'en', libraryKey: `movie:${tmdbId}`, seriesType: null, queueStatus: null, availability: 'missing', counts: null })) }],
});

const discoveryPage = (page: number, count = PAGE_SIZE): DiscoveryPage => ({
  page,
  totalPages: 5,
  rows: [{ id: 'movies', results: numbers(page * PAGE_SIZE, count).map((tmdbId) => ({ mediaType: 'movie', tmdbId, title: `Title ${tmdbId}`, year: 2019, overview: '', posterPath: null, originalLanguage: 'en' })) }],
});

// Holds each request for a page of a list. The result waits for the next request, and the test answers it.
async function holdPages(page: Page, path: string) {
  const held: Route[] = [];
  await page.route((url) => url.pathname === path, (route) => void held.push(route));
  return async () => {
    await expect.poll(() => held.length, `A request for ${path}`).toBeGreaterThan(0);
    return held.shift()!;
  };
}

const spinnerOf = (page: Page) => page.getByRole('status', { name: 'Loading', exact: true });

// The list gets its first page and has more pages. The second page arrives, and the request for the third one fails.
async function checkNextPages(page: Page, next: () => Promise<Route>, secondPage: object) {
  const spinner = spinnerOf(page);
  const posters = page.getByRole('main').getByRole('figure');
  const scrollToEnd = () => page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(posters).toHaveCount(PAGE_SIZE);
  await expect(spinner, 'The idle list has no spinner').toHaveCount(0);

  await scrollToEnd();
  const second = await next();
  await expect(spinner, 'A spinner shows while the next page loads').toBeVisible();
  const poster = (await posters.last().boundingBox())!;
  const box = (await spinner.boundingBox())!;
  // The spinner turns, so its box changes size around the same center. offsetHeight is its height with no turn.
  const height = await spinner.evaluate((element: HTMLElement) => element.offsetHeight);
  const width = await page.evaluate(() => document.documentElement.clientWidth);
  expect.soft(box.y + (box.height - height) / 2, 'The spinner is below the last thumbnail').toBeGreaterThanOrEqual(poster.y + poster.height);
  expect.soft(Math.abs(box.x + box.width / 2 - width / 2), 'The spinner is at the center of the page').toBeLessThanOrEqual(1);
  await second.fulfill({ json: secondPage });
  await expect(posters).toHaveCount(2 * PAGE_SIZE);
  await expect(spinner, 'The spinner goes when the page arrives').toHaveCount(0);

  await scrollToEnd();
  const third = await next();
  await expect(spinner).toBeVisible();
  await third.fulfill({ status: 500, json: {} });
  await expect(spinner, 'The spinner goes when the request fails').toHaveCount(0);
  await expect(posters).toHaveCount(2 * PAGE_SIZE);
}

test('the catalog shows a spinner under the list while its next page loads', async ({ page }) => {
  const next = await holdPages(page, '/api/discovery');
  await page.goto(`${URL_BASE}/catalog`);
  const first = await next();
  await expect(spinnerOf(page), 'The first load has one spinner').toHaveCount(1);
  await first.fulfill({ json: catalogPage(1) });
  await checkNextPages(page, next, catalogPage(2));
});

test('Discovery shows a spinner under the list while its next page loads', async ({ page }) => {
  const next = await holdPages(page, '/api/discovery');
  await page.goto(`${URL_BASE}/discovery`);
  const first = await next();
  await expect(spinnerOf(page), 'The first load has one spinner').toHaveCount(1);
  // A first page with no title keeps the first load on while the second page loads.
  await first.fulfill({ json: discoveryPage(1, 0) });
  const second = await next();
  await expect(spinnerOf(page), 'The first load has one spinner when it takes two pages').toHaveCount(1);
  await second.fulfill({ json: discoveryPage(2) });
  await checkNextPages(page, next, discoveryPage(3));
});

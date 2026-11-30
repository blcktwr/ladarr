import { writeFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

// One server for all checks. The series and the movie are in the library. There is no backup, so its alert shows.
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

let stack: Stack;
let cookie: { name: string; value: string };
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
  expect((await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'all' })).status).toBe(201);
  expect((await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'all' })).status).toBe(201);
});
test.afterAll(() => stack.stop());
test.beforeEach(({ context }) => context.addCookies([{ ...cookie, url: URL_BASE }]));
test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  writeFileSync(info.outputPath('server.log'), stack.logs());
  await info.attach('server-log', { path: info.outputPath('server.log') });
});

// --- Pages -------------------------------------------------------------------------------------

const main = (page: Page) => page.getByRole('main');
// A modal dialog hides the rest of the page from the accessibility tree, so the tab bar is found also when it is hidden.
const tabBar = (page: Page) => page.getByRole('navigation', { name: 'Sections', includeHidden: true });
const tab = (page: Page, name: string) => tabBar(page).getByRole('link', { name, exact: true, includeHidden: true });
const searchbox = (page: Page) => page.getByRole('searchbox', { name: 'Search', exact: true });
// A poster that loads is a skeleton, and it does not count.
const posters = (page: Page) => main(page).locator('figure:not([aria-busy])');
// The controls at the top of the discovery page.
const typeMenu = (page: Page) => main(page).getByRole('tablist', { name: 'Type', exact: true });
const sortBy = (page: Page) => main(page).getByRole('combobox', { name: 'Sort by', exact: true });
const filters = (page: Page) => main(page).getByRole('button', { name: 'Filters', exact: true });

async function openCatalog(page: Page) {
  await page.goto(`${URL_BASE}/catalog`);
  await expect(main(page).getByRole('link', { name: /^Show Name Series(?: |$)/ })).toBeVisible();
  await expect(main(page).getByRole('link', { name: /^Movie Name Movies(?: |$)/ })).toBeVisible();
}

async function openDiscovery(page: Page) {
  await page.goto(`${URL_BASE}/discovery`);
  // The third title is on the second page of the list, which loads when the end of the first page shows.
  await expect.poll(() => posters(page).count()).toBeGreaterThanOrEqual(3);
}

// Sorted by rating, the list has four titles, which fill a row on a phone.
async function openFullRow(page: Page) {
  await page.goto(`${URL_BASE}/discovery?sort=rating.desc`);
  await expect.poll(() => posters(page).count()).toBeGreaterThanOrEqual(4);
}

// The title page of the movie. The poster of its header is the first poster of the page, before the cast and the recommendations.
const titleHeading = (page: Page) => main(page).getByRole('heading', { name: 'Movie Name (2019)', exact: true });
const headerPoster = (page: Page) => posters(page).first();
async function openTitle(page: Page) {
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  await expect(titleHeading(page)).toBeVisible();
}

// The general settings are taller than the window.
async function openSettings(page: Page) {
  await page.goto(`${URL_BASE}/settings`);
  await expect(page.getByRole('button', { name: 'Rotate key' })).toBeEnabled();
}

// --- Measures ----------------------------------------------------------------------------------

type Box = { top: number; bottom: number; left: number; right: number; width: number };
const box = (locator: Locator): Promise<Box> => locator.evaluate((el) => el.getBoundingClientRect().toJSON());

// The window without its scroll bars.
const view = (page: Page) => page.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }));

const near = (actual: number, expected: number, what: string, tolerance = 1) =>
  expect(Math.abs(actual - expected), `${what}: ${actual}, expected ${expected} ±${tolerance}`).toBeLessThanOrEqual(tolerance);

// On a phone, a row has room for four posters, so a poster is about (the width of the content - 3 gaps) / 4.
async function smallInRow(figures: Locator, count: number) {
  const boxes = await Promise.all(Array.from({ length: count }, (_, i) => box(figures.nth(i))));
  for (const [i, poster] of boxes.entries()) {
    expect(poster.width, `width of poster ${i + 1}`).toBeGreaterThanOrEqual(70);
    expect(poster.width, `width of poster ${i + 1}`).toBeLessThanOrEqual(86);
    near(poster.top, boxes[0]!.top, `top of poster ${i + 1}`);
  }
}

async function scrollToEnd(page: Page) {
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  expect(await page.evaluate(() => window.scrollY), 'the page is taller than the window').toBeGreaterThan(0);
}

// An alert slides in. A check must not read its place in the middle of the slide. Animations that never end (a spinner) are not awaited.
const settle = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => {})),
    ),
  );

// --- Tests: phone ------------------------------------------------------------------------------

test.describe('phone', () => {
  test.use({ viewport: PHONE });

  test('the section menu is a tab bar fixed to the bottom of the screen', async ({ page }) => {
    await openSettings(page);
    const { width, height } = await view(page);
    for (const when of ['at the top of the page', 'at the end of the page']) {
      if (when === 'at the end of the page') await scrollToEnd(page);
      const bar = await box(tabBar(page));
      near(bar.bottom, height, `bottom of the tab bar ${when}`);
      near(bar.left, 0, `left edge of the tab bar ${when}`);
      near(bar.right, width, `right edge of the tab bar ${when}`);
    }
  });

  test('every tab fits in the tab bar, with the same width and no scroll', async ({ page }) => {
    await openCatalog(page);
    const { width, height } = await view(page);
    const bar = await box(tabBar(page));
    const widths: number[] = [];
    for (const name of ['Discovery', 'Catalog', 'Settings']) {
      const link = await box(tab(page, name));
      widths.push(link.width);
      expect(link.left, `left edge of ${name}`).toBeGreaterThanOrEqual(Math.max(0, bar.left));
      expect(link.right, `right edge of ${name}`).toBeLessThanOrEqual(Math.min(width, bar.right));
      expect(link.top, `top edge of ${name}`).toBeGreaterThanOrEqual(Math.max(0, bar.top));
      expect(link.bottom, `bottom edge of ${name}`).toBeLessThanOrEqual(Math.min(height, bar.bottom));
    }
    expect(Math.max(...widths) - Math.min(...widths), `widths of the tabs: ${widths.join(', ')}`).toBeLessThanOrEqual(1);
    // The tab bar and each box in it that can scroll sideways.
    const overflow = await tabBar(page).evaluate((nav) =>
      [nav, ...nav.querySelectorAll('*')].filter((el) => el === nav || /(auto|scroll)/.test(getComputedStyle(el).overflowX)).map((el) => el.scrollWidth - el.clientWidth),
    );
    expect(Math.max(...overflow), 'width that the tab bar scrolls').toBeLessThanOrEqual(0);
  });

  test.describe('touch', () => {
    test.use({ hasTouch: true });

    test('a tap on a tab opens its section and marks the tab as current', async ({ page }) => {
      await page.goto(`${URL_BASE}/discovery`);
      await expect(tab(page, 'Discovery')).toHaveAttribute('aria-current', 'page');
      await tab(page, 'Settings').tap();
      await expect(page).toHaveURL(/\/settings$/);
      await expect(tab(page, 'Settings')).toHaveAttribute('aria-current', 'page');
      await expect(tab(page, 'Discovery')).not.toHaveAttribute('aria-current');
      await tab(page, 'Catalog').tap();
      await expect(page).toHaveURL(/\/catalog$/);
      await expect(tab(page, 'Catalog')).toHaveAttribute('aria-current', 'page');
      await expect(tab(page, 'Settings')).not.toHaveAttribute('aria-current');
    });
  });

  test('the search is the first row of the header, above the queue status', async ({ page }) => {
    await openCatalog(page);
    const search = await box(searchbox(page));
    const queue = await box(page.locator('a[href$="/activity"]'));
    expect(search.top, 'top of the search').toBeLessThan(40);
    expect(search.bottom, 'bottom of the search').toBeLessThanOrEqual(queue.top);
    expect(search.width, 'width of the search').toBeGreaterThanOrEqual(340);
  });

  test('discovery shows four small posters in a row', async ({ page }) => {
    await openFullRow(page);
    await smallInRow(posters(page), 4);
  });

  test('the catalog shows the series and the movie in one row', async ({ page }) => {
    await openCatalog(page);
    await expect(posters(page)).toHaveCount(2);
    near((await box(posters(page).nth(1))).top, (await box(posters(page).nth(0))).top, 'top of poster 2');
  });

  test('the catalog shows small posters', async ({ page }) => {
    await openCatalog(page);
    await expect(posters(page)).toHaveCount(2);
    await smallInRow(posters(page), 2);
  });

  test('the cast of a title shows small posters in one row', async ({ page }) => {
    await page.goto(`${URL_BASE}/catalog/movie/2`);
    const cast = main(page).getByRole('region', { name: 'Cast', exact: true }).locator('figure:not([aria-busy])');
    await expect(cast).toHaveCount(2);
    await smallInRow(cast, 2);
  });

  test('the header of a title shows a miniature poster beside the title', async ({ page }) => {
    await openTitle(page);
    const [poster, heading] = await Promise.all([box(headerPoster(page)), box(titleHeading(page))]);
    near(poster.width, 80, 'width of the poster');
    expect(heading.left, 'left edge of the title').toBeGreaterThanOrEqual(poster.right);
    expect(heading.top, 'top of the title').toBeLessThan(poster.bottom);
  });

  test('the overview of a title is under the poster, at the full width of the header', async ({ page }) => {
    await openTitle(page);
    const [poster, overview] = await Promise.all([box(headerPoster(page)), box(main(page).getByText('A movie for the end-to-end tests.', { exact: true }))]);
    near(overview.left, poster.left, 'left edge of the overview', 2);
    expect(overview.top, 'top of the overview').toBeGreaterThanOrEqual(poster.bottom - 2);
  });

  test('the header of a title is 24px from the edge of the screen', async ({ page }) => {
    await openTitle(page);
    near((await box(headerPoster(page))).left, 24, 'left edge of the poster', 2);
    near((await box(main(page).getByRole('button', { name: 'Back', exact: true }))).left, 24, 'left edge of the back button', 2);
  });

  test('the three scores of a title are on one row', async ({ page }) => {
    await openTitle(page);
    const scores = [
      main(page).getByRole('link', { name: 'TMDB', exact: true }),
      main(page).getByRole('img', { name: 'Rotten Tomatoes critics', exact: true }),
      main(page).getByRole('img', { name: 'Rotten Tomatoes audience', exact: true }),
    ].map((logo) => logo.locator('..'));
    // The Rotten Tomatoes scores show after their own request.
    await expect(scores[2]!).toBeVisible();
    const [tmdb, critics, audience] = (await Promise.all(scores.map(box))).map((b) => (b.top + b.bottom) / 2);
    near(critics!, tmdb!, 'middle of the critics score, against TMDB', 2);
    near(audience!, tmdb!, 'middle of the audience score, against TMDB', 2);
  });

  test('the type ribbon keeps its share of the poster', async ({ page }) => {
    const measure = async () => {
      const poster = posters(page).filter({ hasText: 'Movie Name' });
      const [figure, ribbon] = await Promise.all([box(poster), box(poster.getByText('Movies', { exact: true }))]);
      return { width: figure.width, share: ribbon.width / figure.width };
    };
    await page.setViewportSize(DESKTOP);
    await openCatalog(page);
    const desktop = await measure();
    await page.setViewportSize(PHONE);
    await openCatalog(page);
    const phone = await measure();
    // With a poster of the same width, the check says nothing.
    expect(phone.width, 'width of the poster on a phone').toBeLessThan(desktop.width);
    near(phone.share * 100, desktop.share * 100, 'width of the ribbon text in % of the poster', 2);
  });

  test('the alerts show above the tab bar', async ({ page }) => {
    await openCatalog(page);
    const notices = page.getByRole('region', { name: 'Notifications' });
    await expect(notices.getByText('There is no recent backup.')).toBeVisible();
    await settle(page);
    const alert = await box(notices.locator('[role="alertdialog"]').filter({ hasText: 'There is no recent backup.' }));
    expect(alert.bottom, 'bottom of the alert').toBeLessThanOrEqual((await box(tabBar(page))).top);
  });

  test('the end of the page shows above the tab bar', async ({ page }) => {
    await openSettings(page);
    await scrollToEnd(page);
    // The lowest box in the page that has a size.
    const last = await main(page).evaluate((el) =>
      Math.max(...[...el.querySelectorAll('*')].map((node) => node.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => r.bottom)),
    );
    expect(last, 'bottom of the last content').toBeLessThanOrEqual((await box(tabBar(page))).top);
  });

  test('an open dialog covers the tab bar', async ({ page }) => {
    await openSettings(page);
    await page.getByRole('tab', { name: 'Connections' }).click();
    await page.getByRole('button', { name: 'Add indexer' }).click();
    await expect(page.getByRole('dialog', { name: 'Add an indexer' })).toBeVisible();
    // Without the tab bar on the screen, the check says nothing.
    near((await box(tabBar(page))).bottom, (await view(page)).height, 'bottom of the tab bar');
    const reachable = await tabBar(page).evaluate((nav) =>
      [...nav.querySelectorAll('a')]
        .filter((link) => {
          const r = link.getBoundingClientRect();
          return nav.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        })
        .map((link) => link.textContent),
    );
    expect(reachable, 'tabs that are on top of the dialog').toEqual([]);
  });

  test('the sort of discovery is a square button without the text of its value', async ({ page }) => {
    await openDiscovery(page);
    const sort = await box(sortBy(page));
    expect(sort.width, 'width of the sort button').toBeLessThanOrEqual(48);
    near(sort.width, sort.bottom - sort.top, 'width of the sort button, against its height', 2);
    // A text for a screen reader only (1px or less) does not show.
    const shown = await main(page)
      .getByText('Popularity (desc)', { exact: true })
      .evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility() && node.getBoundingClientRect().width > 1 && node.getBoundingClientRect().height > 1).length);
    expect(shown, 'texts of the sort value on the screen').toBe(0);
  });

  test('the type menu, the sort and the filters of discovery are on one row', async ({ page }) => {
    await openDiscovery(page);
    const [type, sort, filter] = await Promise.all([box(typeMenu(page)), box(sortBy(page)), box(filters(page))]);
    const middle = (b: Box) => (b.top + b.bottom) / 2;
    near(middle(sort), middle(type), 'middle of the sort button, against the type menu', 2);
    near(middle(filter), middle(type), 'middle of the filters button, against the type menu', 2);
  });

  test('the filters button of discovery is at the right edge of the posters', async ({ page }) => {
    await openFullRow(page);
    // The right edge of the last column of posters.
    const edge = await posters(page).evaluateAll((figures) => Math.max(...figures.map((figure) => figure.getBoundingClientRect().right)));
    near((await box(filters(page))).right, edge, 'right edge of the filters button', 2);
  });

  test('the title of discovery starts at the left edge of the posters', async ({ page }) => {
    await openDiscovery(page);
    const title = await box(main(page).getByRole('heading', { name: 'Discovery', exact: true, level: 1 }));
    near(title.left, (await box(posters(page).first())).left, 'left edge of the title', 2);
  });

  test('a choice in the sort of discovery goes to the address and closes the list', async ({ page }) => {
    await openDiscovery(page);
    await sortBy(page).click();
    await page.getByRole('option', { name: 'TMDB rating (desc)', exact: true }).click();
    await expect(page).toHaveURL(/[?&]sort=rating\.desc(&|$)/);
    await expect(page.getByRole('listbox')).toBeHidden();
  });
});

// --- Tests: desktop ----------------------------------------------------------------------------

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP });

  test('the section menu stays in the header at the top of the page', async ({ page }) => {
    await openCatalog(page);
    const bar = await box(tabBar(page));
    expect(bar.top, 'top of the section menu').toBeLessThan(100);
    expect(bar.top, 'top of the section menu').toBeLessThan((await box(searchbox(page))).top);
    expect(bar.bottom, 'bottom of the section menu').toBeLessThan((await view(page)).height / 2);
  });

  test('the posters keep their full width', async ({ page }) => {
    for (const open of [openCatalog, openDiscovery]) {
      await open(page);
      const widths = await posters(page).evaluateAll((figures) => figures.map((figure) => figure.getBoundingClientRect().width));
      expect(widths.length).toBeGreaterThan(0);
      expect(widths, `widths of the posters on ${page.url()}`).toEqual(widths.map(() => 160));
    }
  });

  test('the header of a title keeps its large poster beside the title', async ({ page }) => {
    await openTitle(page);
    const [poster, heading] = await Promise.all([box(headerPoster(page)), box(titleHeading(page))]);
    near(poster.width, 224, 'width of the poster');
    expect(heading.left, 'left edge of the title').toBeGreaterThanOrEqual(poster.right);
  });

  test('the sort of discovery shows its value in a wide field', async ({ page }) => {
    await openDiscovery(page);
    await expect(sortBy(page).getByText('Popularity (desc)', { exact: true })).toBeVisible();
    expect((await box(sortBy(page))).width, 'width of the sort field').toBeGreaterThan(150);
  });
});

import { writeFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

// One server for all checks. The series and the movie are in the library, and the foreign movie (6) is not. There is no backup, so its alert shows.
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

// The title page of a movie that is not in the library. The fake TMDB gives it no cast and no recommendations.
async function openNewTitle(page: Page) {
  await page.goto(`${URL_BASE}/catalog/movie/6`);
  await expect(main(page).getByRole('heading', { name: 'Foreign Movie (2019)', exact: true })).toBeVisible();
}
const headerButton = (page: Page, name: string) => main(page).getByRole('button', { name, exact: true });
// The three scores of a title: TMDB, and the critics and the audience of Rotten Tomatoes.
const scoreItems = (page: Page) =>
  [
    main(page).getByRole('link', { name: 'TMDB', exact: true }),
    main(page).getByRole('img', { name: 'Rotten Tomatoes critics', exact: true }),
    main(page).getByRole('img', { name: 'Rotten Tomatoes audience', exact: true }),
  ].map((logo) => logo.locator('..'));

// The general settings are taller than the window.
async function openSettings(page: Page) {
  await page.goto(`${URL_BASE}/settings`);
  await expect(page.getByRole('button', { name: 'Rotate key' })).toBeEnabled();
}
// The menu of the sections. On a phone it is in a drawer that the menu button opens.
const settingsMenu = (scope: Page | Locator) => scope.getByRole('tablist', { name: 'Settings', exact: true });
const signOut = (scope: Page | Locator) => scope.getByRole('button', { name: 'Sign out', exact: true });
const menuButton = (page: Page) => page.getByRole('button', { name: 'Settings menu', exact: true });
const settingsDrawer = (page: Page) => page.getByRole('dialog', { name: 'Settings menu', exact: true });
// The title of the page names the section.
const sectionTitle = (page: Page, name: string) => page.getByRole('heading', { name, exact: true, level: 1 });
// Opens the drawer of the settings menu on a phone.
async function openMenu(page: Page) {
  await openSettings(page);
  await expect(menuButton(page)).toBeVisible();
  await menuButton(page).click();
  await expect(settingsDrawer(page)).toBeVisible();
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

// On a phone, the top row of the header has only Back at the left and More actions at the right, with a margin of 24px.
// The buttons of the title are in a row under the scores, and that row spans the width of the content.
async function expectButtonsUnderScores(page: Page, buttons: Locator[]) {
  const { width } = await view(page);
  const [back, more] = await Promise.all([box(headerButton(page, 'Back')), box(headerButton(page, 'More actions'))]);
  near(back.left, 24, 'left edge of the back button', 2);
  near(more.right, width - 24, 'right edge of the more actions button', 2);
  near((more.top + more.bottom) / 2, (back.top + back.bottom) / 2, 'middle of the more actions button, against the back button', 2);
  const scores = scoreItems(page);
  // The Rotten Tomatoes scores show after their own request.
  await expect(scores[2]!).toBeVisible();
  const scoresBottom = Math.max(...(await Promise.all(scores.map(box))).map((b) => b.bottom));
  const boxes = await Promise.all(buttons.map(box));
  for (const [i, b] of boxes.entries()) {
    expect(b.top, `top of button ${i + 1}, against the bottom of the scores`).toBeGreaterThanOrEqual(scoresBottom - 1);
    expect(b.top, `top of button ${i + 1}, against the bottom of the top row`).toBeGreaterThanOrEqual(Math.max(back.bottom, more.bottom) - 1);
  }
  near(Math.min(...boxes.map((b) => b.left)), 24, 'left edge of the buttons', 2);
  near(Math.max(...boxes.map((b) => b.right)), width - 24, 'right edge of the buttons', 2);
  return boxes;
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

  test('the queue status is the first row of the header, above the search', async ({ page }) => {
    await openCatalog(page);
    const search = await box(searchbox(page));
    const queue = await box(page.locator('a[href$="/activity"]'));
    expect(queue.top, 'top of the queue status').toBeLessThan(40);
    expect(queue.bottom, 'bottom of the queue status').toBeLessThanOrEqual(search.top);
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
    const scores = scoreItems(page);
    // The Rotten Tomatoes scores show after their own request.
    await expect(scores[2]!).toBeVisible();
    const [tmdb, critics, audience] = (await Promise.all(scores.map(box))).map((b) => (b.top + b.bottom) / 2);
    near(critics!, tmdb!, 'middle of the critics score, against TMDB', 2);
    near(audience!, tmdb!, 'middle of the audience score, against TMDB', 2);
  });

  test('the Add of a title that is not in the library is under the scores, as wide as the content', async ({ page }) => {
    await openNewTitle(page);
    const add = headerButton(page, 'Add');
    await expect(add).toBeVisible();
    await expectButtonsUnderScores(page, [add]);
  });

  test('the buttons of a title in the library are under the scores, up to the right edge of the content', async ({ page }) => {
    await openTitle(page);
    const [notify, remove] = [headerButton(page, 'Notify'), headerButton(page, 'Delete')];
    await expect(notify).toBeVisible();
    await expect(remove).toBeVisible();
    // The Search shows only for a title that is not searched, so its place is not fixed.
    const search = headerButton(page, 'Search');
    const [, deleted] = await expectButtonsUnderScores(page, [notify, remove, ...((await search.count()) ? [search] : [])]);
    // The title has a cast, and the cast is under the header.
    const cast = await box(main(page).getByRole('region', { name: 'Cast', exact: true }));
    expect(deleted!.bottom, 'bottom of the Delete button, against the top of the cast').toBeLessThanOrEqual(cast.top);
  });

  test('the rating of a season with a long name stays clear of the buttons', async ({ page }) => {
    await page.goto(`${URL_BASE}/catalog/tv/9`);
    const season = main(page).getByRole('region', { name: 'Season 1', exact: true });
    const rating = season.getByText('8.0', { exact: true });
    await expect(rating).toBeVisible();
    const [score, add, pane] = await Promise.all([box(rating), box(season.getByRole('button', { name: 'Add Season 1', exact: true })), box(season)]);
    expect(score.right, 'right edge of the rating, against the left edge of the buttons').toBeLessThanOrEqual(add.left);
    expect(score.right, 'right edge of the rating, against the right edge of the container').toBeLessThanOrEqual(pane.right);
  });

  test('a season has no chevron, and a click on its container opens the episodes', async ({ page }) => {
    await page.goto(`${URL_BASE}/catalog/tv/9`);
    const season = main(page).getByRole('region', { name: 'Season 1', exact: true });
    await expect(season.getByRole('button', { name: 'Add Season 1', exact: true })).toBeVisible();
    await expect(season.getByRole('button', { name: 'Show episodes of Season 1', exact: true })).toBeHidden();
    await expect(season.getByRole('table')).toBeHidden();
    await season.getByText('Awakening & The Daoyuan Class').click();
    await expect(season.getByRole('table')).toBeVisible();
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
    // On a phone the tabs are in the drawer, and a click on a tab closes it.
    await openMenu(page);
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

  test('the title of the catalog starts at the left edge of the posters', async ({ page }) => {
    await openCatalog(page);
    const title = await box(main(page).getByRole('heading', { name: 'Catalog', exact: true, level: 1 }));
    near(title.left, (await box(posters(page).first())).left, 'left edge of the title', 2);
  });

  test('the people of a search fill one row of the grid, as many as it has columns', async ({ page }) => {
    // The fake TMDB has one person, so this test puts more of them in the answer.
    const names = Array.from({ length: 20 }, (_, index) => `Person ${40 - index}`);
    await page.route(/\/api\/discovery\?/, async (route) => {
      const response = await route.fetch();
      const people = names.map((name, index) => ({ id: 100 + index, name, profilePath: null }));
      await route.fulfill({ response, json: { ...(await response.json()), people } });
    });
    await page.goto(`${URL_BASE}/discovery?q=o`);
    await expect(main(page).getByRole('link', { name: names[0], exact: true })).toBeVisible();
    // The people on the screen: the ones that show at the left, the center, or the right of their box.
    const seen = () =>
      main(page).evaluate((root) =>
        [...root.querySelectorAll('a[href^="/catalog/person/"]')].flatMap((link) => {
          const { x, y, width, height, right } = link.getBoundingClientRect();
          const shows =
            link.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            [x + 2, x + width / 2, right - 2].some((point) => document.elementsFromPoint(point, y + height / 2).includes(link));
          return shows ? [{ x, y, width, right }] : [];
        }),
      );

    // The grid has columns of 4.5rem or more, so four fit in the 342px of the column.
    await expect.poll(async () => (await seen()).length, 'people on the screen').toBe(4);
    const row = await seen();
    const left = (await box(main(page).getByRole('heading', { name: 'Discovery', exact: true, level: 1 }))).left;
    const end = (await view(page)).width - left;
    for (const [i, person] of row.entries()) {
      near(person.y, row[0]!.y, `top of person ${i + 1}`);
      expect(person.width, `width of person ${i + 1}`).toBeGreaterThanOrEqual(70);
      expect(person.width, `width of person ${i + 1}`).toBeLessThanOrEqual(90);
    }
    near(row[0]!.x, left, 'left edge of the first person', 2);
    expect(row.at(-1)!.right, 'right edge of the last person').toBeLessThanOrEqual(end + 1);
  });

  test('a choice in the sort of discovery goes to the address and closes the list', async ({ page }) => {
    await openDiscovery(page);
    await sortBy(page).click();
    await page.getByRole('option', { name: 'TMDB rating (desc)', exact: true }).click();
    await expect(page).toHaveURL(/[?&]sort=rating\.desc(&|$)/);
    await expect(page.getByRole('listbox')).toBeHidden();
  });

  test('the settings menu is not on the page, and a button before the title in its row opens it', async ({ page }) => {
    await openSettings(page);
    await expect(settingsMenu(page)).toBeHidden();
    await expect(signOut(page)).toBeHidden();
    await expect(menuButton(page)).toBeVisible();
    const [button, title] = await Promise.all([box(menuButton(page)), box(sectionTitle(page, 'General'))]);
    near((button.top + button.bottom) / 2, (title.top + title.bottom) / 2, 'middle of the menu button, against the title', 4);
    expect(button.right, 'right edge of the menu button, against the left edge of the title').toBeLessThanOrEqual(title.left);
    // The page has a margin of 20px on a phone.
    near(button.left, 20, 'left edge of the menu button', 4);
  });

  test('the settings menu opens as a drawer at the left edge of the window', async ({ page }) => {
    await openMenu(page);
    const drawer = settingsDrawer(page);
    await settle(page);
    const edge = await box(drawer);
    near(edge.left, 0, 'left edge of the drawer', 2);
    // The veil shows at the right of the drawer.
    expect(edge.right, 'right edge of the drawer').toBeLessThan((await view(page)).width);
    await expect(settingsMenu(drawer)).toBeVisible();
    await expect(settingsMenu(drawer).getByRole('tab')).toHaveCount(6);
    for (const name of ['General', 'Media', 'Connections', 'Telemetry', 'Backups', 'Help']) {
      await expect(settingsMenu(drawer).getByRole('tab', { name, exact: true }), `tab ${name}`).toBeVisible();
    }
    await expect(signOut(drawer)).toBeVisible();
  });

  test('the options are part of the drawer, not a box inside it', async ({ page }) => {
    await openMenu(page);
    const drawer = settingsDrawer(page);
    await settle(page);
    const list = settingsMenu(drawer);
    const look = await list.evaluate((el) => {
      const { boxShadow, backgroundColor, backgroundImage } = getComputedStyle(el);
      return { boxShadow, backgroundColor, backgroundImage };
    });
    expect(look, 'look of the list of options').toEqual({ boxShadow: 'none', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' });
    const [panel, tab] = await Promise.all([box(drawer), box(list.getByRole('tab').first())]);
    expect(tab.left, 'left edge of the first option, against the drawer').toBeGreaterThanOrEqual(panel.left);
    expect(tab.right, 'right edge of the first option, against the drawer').toBeLessThanOrEqual(panel.right);
    expect(tab.width, 'width of the first option, against the width of the drawer').toBeGreaterThanOrEqual(panel.width - 40);
  });

  test('a tab of the drawer opens its section and closes the drawer', async ({ page }) => {
    await openMenu(page);
    await settingsMenu(settingsDrawer(page)).getByRole('tab', { name: 'Media', exact: true }).click();
    await expect(settingsDrawer(page)).toBeHidden();
    await expect(page).toHaveURL(/\/settings#media$/);
    await expect(sectionTitle(page, 'Media')).toBeVisible();
  });

  test('Esc closes the drawer of the settings menu', async ({ page }) => {
    await openMenu(page);
    await page.keyboard.press('Escape');
    await expect(settingsDrawer(page)).toBeHidden();
    await expect(menuButton(page)).toBeVisible();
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

  test('the chevron of a season is at the left of the poster and takes no room of a button', async ({ page }) => {
    await page.goto(`${URL_BASE}/catalog/tv/9`);
    const season = main(page).getByRole('region', { name: 'Season 1', exact: true });
    const chevron = season.getByRole('button', { name: 'Show episodes of Season 1', exact: true });
    await expect(chevron).toBeVisible();
    const [arrow, poster, add] = await Promise.all([box(chevron), box(season.locator('figure')), box(season.getByRole('button', { name: 'Add Season 1', exact: true }))]);
    expect(arrow.right, 'right edge of the chevron, against the left edge of the poster').toBeLessThanOrEqual(poster.left);
    expect(arrow.right, 'right edge of the chevron, against the left edge of the add button').toBeLessThanOrEqual(add.left);
    expect(arrow.width, 'width of the chevron, less than a button').toBeLessThan(40);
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

  test('the Add of a title that is not in the library stays in the row of Back, left of More actions', async ({ page }) => {
    await openNewTitle(page);
    await expect(headerButton(page, 'Add')).toBeVisible();
    const [add, back, more, tmdb] = await Promise.all([box(headerButton(page, 'Add')), box(headerButton(page, 'Back')), box(headerButton(page, 'More actions')), box(scoreItems(page)[0]!)]);
    const middle = (b: Box) => (b.top + b.bottom) / 2;
    near(middle(add), middle(back), 'middle of the Add button, against the back button', 2);
    expect(add.left, 'left edge of the Add button, against the back button').toBeGreaterThanOrEqual(back.right);
    expect(add.right, 'right edge of the Add button, against the more actions button').toBeLessThanOrEqual(more.left);
    expect(add.left, 'left edge of the Add button, against the middle of the window').toBeGreaterThan(DESKTOP.width / 2);
    expect(add.bottom, 'bottom of the Add button, against the top of the scores').toBeLessThanOrEqual(tmdb.top);
  });

  test('the settings menu keeps its slab on the page', async ({ page }) => {
    await openSettings(page);
    expect(await settingsMenu(page).evaluate((el) => getComputedStyle(el).boxShadow), 'shadow of the list of options').not.toBe('none');
  });

  test('the settings menu stays on the page, and a tab changes the title', async ({ page }) => {
    await openSettings(page);
    await expect(settingsMenu(page)).toBeVisible();
    await expect(signOut(page)).toBeVisible();
    await expect(menuButton(page)).toBeHidden();
    await settingsMenu(page).getByRole('tab', { name: 'Media', exact: true }).click();
    await expect(sectionTitle(page, 'Media')).toBeVisible();
    await expect(sectionTitle(page, 'General')).toBeHidden();
  });
});

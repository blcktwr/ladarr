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
// Each test starts with an empty catalog, no banned language, and the app in English.
test.afterEach(async () => {
  // The list of the catalog leaves the banned titles out, so the ban goes first.
  await stack.call('PATCH', '/settings', { language: 'en', bannedLanguages: [] });
  for (const { key } of (await stack.call('GET', '/library')).body.items) await stack.call('DELETE', `/library/${key}`);
});
test.afterAll(() => stack.stop());

// The fake movie 6 is in Japanese, it is from Spain, and it has French audio too.
const MOVIE = { name: 'movie', mediaType: 'movie', tmdbId: 6, heading: 'Foreign Movie (2019)', date: { en: 'June 1, 2019', es: '1 de junio de 2019' }, language: { code: 'ja', en: 'Japanese', es: 'japonés' }, facts: '16 | 100 min | Action' };
const SERIES = { name: 'series', mediaType: 'tv', tmdbId: 1, heading: 'Show Name (2020)', date: { en: 'January 1, 2020', es: '1 de enero de 2020' }, language: { code: 'en', en: 'English', es: 'inglés' }, facts: null };

// Adds the title with no search, and waits for the facts that the queue job brings.
async function add(mediaType: string, tmdbId: number) {
  expect((await stack.call('POST', '/library', { mediaType, tmdbId, add: 'paused' })).status).toBe(201);
  await expect.poll(async () => (await stack.call('GET', `/library/${mediaType}:${tmdbId}`)).body.title.metaLoadedAt).not.toBeNull();
}

async function ban(bannedLanguages: string[]) {
  expect((await stack.call('PATCH', '/settings', { bannedLanguages })).status).toBe(200);
}

// The saved list, sorted, because its order has no meaning.
const saved = async () => ((await stack.call('GET', '/settings')).body.settings.bannedLanguages as string[]).toSorted();

// Opens the page of a title. Delete (in the catalog) or Add (not in it) shows that the page has its title.
async function open(page: Page, mediaType: string, tmdbId: number, inCatalog: boolean) {
  await page.goto(`${URL_BASE}/catalog/${mediaType}/${tmdbId}`);
  await expect(page.getByRole('main').getByRole('button', { name: inCatalog ? 'Delete' : 'Add', exact: true }).first()).toBeVisible();
}

const button = (page: Page, name: string) => page.getByRole('main').getByRole('button', { name, exact: true });
// The badges of the languages, in any state and in either language of the app.
const badges = (page: Page) => page.getByRole('main').getByRole('button', { name: /^(Ban|Banear|Remove:|Quitar:)( |$)/ });
const banDialog = (page: Page, title: string) => page.getByRole('dialog', { name: title, exact: true });

// The text color of the danger tone of nebula, as the browser computes it.
const dangerColor = (page: Page) =>
  page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('span'));
    probe.style.color = 'var(--color-error)';
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  });

// The badge of the audio has its icon in each state, and the icon of the ban only when the language is banned.
const icon = (page: Page, label: string, name: 'volume-2' | 'ban') => button(page, label).locator(`svg.lucide-${name}`);

async function expectNotBanned(page: Page, label: string, text: string) {
  await expect(button(page, label)).toHaveText(text);
  await expect(button(page, label)).not.toHaveCSS('color', await dangerColor(page));
  await expect(icon(page, label, 'volume-2')).toBeVisible();
  await expect(icon(page, label, 'ban')).toHaveCount(0);
  await expect(badges(page)).toHaveCount(1);
}

async function expectBanned(page: Page, label: string, text: string) {
  await expect(button(page, label)).toHaveText(text);
  await expect(button(page, label)).toHaveCSS('color', await dangerColor(page));
  await expect(icon(page, label, 'volume-2')).toBeVisible();
  await expect(icon(page, label, 'ban')).toBeVisible();
  await expect(badges(page)).toHaveCount(1);
}

// The badge is on the line directly below the title, at the right of the facts if the title has them, and it keeps the size of a badge.
async function expectPlace(page: Page, heading: string, facts: string | null, label: string) {
  const main = page.getByRole('main');
  const badge = button(page, label);
  // The first element of the line is the badge itself when there are no facts.
  const items = [main.getByRole('heading', { level: 1, name: heading, exact: true }), facts ? main.getByText(facts, { exact: true }) : badge, badge];
  for (const item of items) await expect(item).toBeVisible();
  await expect.poll(async () => {
    const [above, start, box] = await Promise.all(items.map(async (item) => (await item.boundingBox())!));
    const gap = start!.y - (above!.y + above!.height);
    const space = box!.x - (start!.x + start!.width);
    return {
      sameColumn: Math.abs(start!.x - above!.x) <= 1,
      // Another line between the two needs more room than this.
      directlyBelow: gap >= -1 && gap <= 16,
      sameLine: Math.abs(box!.y + box!.height / 2 - (start!.y + start!.height / 2)) <= 2,
      atRight: !facts || (space >= 0 && space <= 16),
      height: Math.round(box!.height),
      narrow: box!.width < 200,
    };
  }).toEqual({ sameColumn: true, directlyBelow: true, sameLine: true, atRight: true, height: 24, narrow: true });
}

for (const { name, mediaType, tmdbId, heading, date, language, facts } of [MOVIE, SERIES]) {
  test(`shows the original language on the facts line of a ${name}, in the language of the app`, async ({ page }) => {
    // The page shows no other language and no country.
    const expectPage = async (label: string, text: string, day: string) => {
      await expectNotBanned(page, label, text);
      await expectPlace(page, heading, facts, label);
      if (facts) await expect(page.getByRole('main').getByText(facts, { exact: true })).toBeVisible();
      await expect(page.getByRole('main').getByText(day, { exact: true })).toBeVisible();
      await expect(page.getByText(/French|francés|Spain|España/)).toHaveCount(0);
    };

    await open(page, mediaType, tmdbId, false);
    await expectPage(`Ban ${language.en}`, language.en, date.en);

    await add(mediaType, tmdbId);
    await open(page, mediaType, tmdbId, true);
    await expectPage(`Ban ${language.en}`, language.en, date.en);

    // The browser stays in English, so the name follows the language of the app.
    expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
    await page.reload();
    await expectPage(`Banear ${language.es}`, language.es, date.es);
  });
}

for (const { name, mediaType, tmdbId, heading, language } of [MOVIE, SERIES]) {
  for (const inCatalog of [false, true]) {
    test(`bans and removes the ban on the page of a ${name} ${inCatalog ? 'in' : 'not in'} the catalog, and keeps the title`, async ({ page }) => {
      const main = page.getByRole('main');
      const banName = `Ban ${language.en}`;
      const removeName = `Remove: ${language.en}`;
      const dialog = banDialog(page, `${banName}?`);
      const expectTitle = async () => {
        await expect(main.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
        await expect(button(page, inCatalog ? 'Delete' : 'Add').first()).toBeVisible();
        await expect(main.getByText('No title matches.')).toHaveCount(0);
      };
      // The other banned language stays through each save.
      await ban(['hi']);
      if (inCatalog) await add(mediaType, tmdbId);
      let saves = 0;
      page.on('request', (request) => {
        if (request.method() === 'PATCH' && request.url() === `${URL_BASE}/api/settings`) saves++;
      });
      await open(page, mediaType, tmdbId, inCatalog);

      await button(page, banName).click();
      await expect(dialog.getByText('Content in these languages does not show.', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Ban', exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expectNotBanned(page, banName, language.en);
      expect(saves).toBe(0);
      expect(await saved()).toEqual(['hi']);

      await button(page, banName).click();
      await dialog.getByRole('button', { name: 'Ban', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expectBanned(page, removeName, language.en);
      await expect.poll(saved).toEqual(['hi', language.code].sort());
      // The preview of a banned title answers 404 from now on.
      expect((await stack.call('GET', `/search/${mediaType}/${tmdbId}`)).status).toBe(404);
      // A late read must not take the title away.
      await page.waitForTimeout(1000);
      await expectTitle();
      await expectBanned(page, removeName, language.en);

      // The ban goes with one click, with no modal.
      await button(page, removeName).click();
      await expect.poll(saved).toEqual(['hi']);
      await expectNotBanned(page, banName, language.en);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.waitForTimeout(1000);
      await expectTitle();
      await expectNotBanned(page, banName, language.en);
    });
  }
}

test('has no page for a banned title until the ban goes', async ({ page }) => {
  const main = page.getByRole('main');
  await add('movie', 6);
  await ban(['en', 'hi', 'ja']);

  // The movie is in the catalog and the series is not.
  for (const path of ['movie/6', 'tv/1']) {
    await page.goto(`${URL_BASE}/catalog/${path}`);
    await expect(main.getByText('No title matches.', { exact: true })).toBeVisible();
    await expect(badges(page)).toHaveCount(0);
  }
  await page.goto(`${URL_BASE}/catalog`);
  await expect(main.getByText('Your catalog is empty. Search for a title to add it.', { exact: true })).toBeVisible();

  await ban(['hi']);
  await open(page, 'movie', 6, true);
  await expectNotBanned(page, 'Ban Japanese', 'Japanese');
  await expectPlace(page, MOVIE.heading, MOVIE.facts, 'Ban Japanese');
});

test('bans and removes the ban in Spanish', async ({ page }) => {
  expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
  await page.goto(`${URL_BASE}/catalog/movie/6`);
  await button(page, 'Banear japonés').click();
  const dialog = banDialog(page, '¿Banear japonés?');
  await expect(dialog.getByText('No aparecerá contenido en estos idiomas.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancelar', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Banear', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expectBanned(page, 'Quitar: japonés', 'japonés');
  await expect.poll(saved).toEqual(['ja']);

  await button(page, 'Quitar: japonés').click();
  await expect.poll(saved).toEqual([]);
  await expectNotBanned(page, 'Banear japonés', 'japonés');
});

test('shows an alert and keeps the badge when the save does not complete', async ({ page }) => {
  const failure = page.getByRole('region', { name: 'Notifications' }).getByText('The request did not complete.');
  await ban(['hi']);
  const refuseSave = (route: Route) =>
    route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : route.continue();
  await page.route(`${URL_BASE}/api/settings`, refuseSave);
  await open(page, 'movie', 6, false);
  await button(page, 'Ban Japanese').click();
  await banDialog(page, 'Ban Japanese?').getByRole('button', { name: 'Ban', exact: true }).click();
  // No alert shows under a modal, so a visible alert also means that the modal is closed.
  await expect(failure).toBeVisible();
  await expectNotBanned(page, 'Ban Japanese', 'Japanese');
  expect(await saved()).toEqual(['hi']);

  // The removal of a ban fails the same way. A banned title has no page, so the ban starts on the open page. The new
  // load removes the first alert.
  await page.unroute(`${URL_BASE}/api/settings`);
  await add('movie', 6);
  await open(page, 'movie', 6, true);
  await expect(failure).toHaveCount(0);
  await button(page, 'Ban Japanese').click();
  await banDialog(page, 'Ban Japanese?').getByRole('button', { name: 'Ban', exact: true }).click();
  await expectBanned(page, 'Remove: Japanese', 'Japanese');
  await page.route(`${URL_BASE}/api/settings`, refuseSave);
  await button(page, 'Remove: Japanese').click();
  await expect(failure).toBeVisible();
  await expectBanned(page, 'Remove: Japanese', 'Japanese');
  expect(await saved()).toEqual(['hi', 'ja']);

  // The badge still works after the failure.
  await page.unroute(`${URL_BASE}/api/settings`);
  await button(page, 'Remove: Japanese').click();
  await expect.poll(saved).toEqual(['hi']);
  await expectNotBanned(page, 'Ban Japanese', 'Japanese');
});

test('shows in Settings the list that the page of a title changes', async ({ page }) => {
  const card = page.getByRole('region', { name: 'Banned languages / countries', exact: true });
  const row = (name: string) => card.getByRole('table', { name: 'Banned languages / countries', exact: true }).getByRole('row').filter({ hasText: name });
  // The links of the app open Settings and come back with no new load, so the app keeps the list that it read.
  const openSettings = async () => {
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Media', exact: true }).click();
  };
  const back = async () => {
    await page.goBack();
    await expect(page).toHaveURL(`${URL_BASE}/catalog/movie/6`);
  };
  const banHere = async (list: string[]) => {
    await button(page, 'Ban Japanese').click();
    await banDialog(page, 'Ban Japanese?').getByRole('button', { name: 'Ban', exact: true }).click();
    await expect.poll(saved).toEqual(list);
  };
  await ban(['hi']);
  await add('movie', 6);
  await open(page, 'movie', 6, true);
  await banHere(['hi', 'ja']);

  await openSettings();
  await expect(row('Hindi')).toBeVisible();
  await expect(row('Japanese')).toBeVisible();
  // The page of a banned title does not open, so the card removes the ban of this title before the way back.
  await card.getByRole('button', { name: 'Remove: Japanese', exact: true }).click();
  await expect(row('Japanese')).toHaveCount(0);
  await back();
  await expectNotBanned(page, 'Ban Japanese', 'Japanese');

  await openSettings();
  await card.getByRole('button', { name: 'Remove: Hindi', exact: true }).click();
  await expect(row('Hindi')).toHaveCount(0);
  await back();
  // The save of the title page must not bring back the language that the card removed.
  await banHere(['ja']);
  await expectBanned(page, 'Remove: Japanese', 'Japanese');
  await button(page, 'Remove: Japanese').click();
  await expect.poll(saved).toEqual([]);
});

test('the release date has the type of the facts line', async ({ page }) => {
  await open(page, MOVIE.mediaType, MOVIE.tmdbId, false);
  const main = page.getByRole('main');
  const facts = main.getByText(MOVIE.facts, { exact: true });
  const day = main.getByText(MOVIE.date.en, { exact: true });
  await expect(facts).toBeVisible();
  for (const property of ['font-family', 'font-size', 'font-weight', 'line-height', 'color']) {
    await expect(day).toHaveCSS(property, await facts.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property));
  }
});

for (const { name, mediaType, date } of [
  { name: 'movie', mediaType: 'movie', date: 'June 1, 2019' },
  { name: 'series', mediaType: 'tv', date: 'January 1, 2021' },
]) {
  test(`shows no badge for a ${name} with no original language`, async ({ page }) => {
    const line = page.getByRole('main').getByText(date, { exact: true });
    // The row of the scores holds the logos of Rotten Tomatoes. No score matches these titles.
    const expectNoBadge = async () => {
      await expect(line).toBeVisible();
      const row = page.getByRole('main').getByRole('img', { name: 'Rotten Tomatoes critics', exact: true }).locator('xpath=../..');
      await expect(row.getByRole('img', { name: /^Rotten Tomatoes / })).toHaveCount(2);
      await expect(row.getByText('--', { exact: true })).toHaveCount(2);
      await expect(badges(page)).toHaveCount(0);
    };
    await open(page, mediaType, 7, false);
    await expectNoBadge();
    await add(mediaType, 7);
    await open(page, mediaType, 7, true);
    await expectNoBadge();
  });
}

test('shows no badge on the page of a person', async ({ page }) => {
  const main = page.getByRole('main');
  // A person is never banned. Every title of this one is in the banned language, so the page lists none.
  await ban(['en']);
  await page.goto(`${URL_BASE}/catalog/person/11`);
  await expect(main.getByRole('heading', { name: 'Actor One', exact: true })).toBeVisible();
  await expect(main.getByText('No movies or series.', { exact: true })).toBeVisible();
  await expect(main.getByRole('link', { name: /Show Name|Movie Name/ })).toHaveCount(0);
  await expect(badges(page)).toHaveCount(0);
  await expect(main.getByText('English', { exact: true })).toHaveCount(0);
});

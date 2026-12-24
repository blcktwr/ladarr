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
  // The library has a series, a movie, and a second series, in this order of addition. The order of popularity is the
  // first series, the second series, and the movie. A paused title has no search of its own, so nothing downloads while
  // the tests run.
  for (const [mediaType, tmdbId] of [['tv', 1], ['movie', 2], ['tv', 3]] as const) {
    const added = await stack.call('POST', '/library', { mediaType, tmdbId, add: 'paused' });
    if (added.status >= 300) throw new Error(`POST /library answered ${added.status}: ${JSON.stringify(added.body)}`);
  }
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});

const main = (page: Page) => page.getByRole('main');
const sections = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const tab = (page: Page) => sections(page).getByRole('link', { name: 'Discovery', exact: true });
const source = (page: Page, name: string) => main(page).getByRole('tablist', { name: 'Source', exact: true }).getByRole('tab', { name, exact: true });
const posters = (page: Page) => main(page).getByRole('link');

const inCatalog = (url: URL) => url.pathname === '/discovery' && url.search === '?catalog';

async function expectCatalog(page: Page) {
  await expect(page).toHaveURL(inCatalog);
  await expect(source(page, 'My catalog')).toHaveAttribute('aria-selected', 'true');
  await expect(source(page, 'Discovery')).toHaveAttribute('aria-selected', 'false');
}

test('the navbar has one tab, and the first page of the app shows My catalog', async ({ page }) => {
  await page.goto(URL_BASE);
  await expect(sections(page).getByRole('link')).toHaveText(['Discovery', 'Settings']);
  await expect(tab(page)).toHaveAttribute('href', '/discovery?catalog');
  await expect(tab(page)).toHaveAttribute('aria-current', 'page');
  await expect(sections(page).getByRole('link', { name: 'Catalog', exact: true })).toHaveCount(0);
  await expectCatalog(page);
  await expect(main(page).getByRole('tablist', { name: 'Source', exact: true }).getByRole('tab')).toHaveText(['Discovery', 'My catalog']);

  // The address /catalog opens the same page.
  await page.goto(`${URL_BASE}/catalog`);
  await expectCatalog(page);
});

test('a click on the tab opens My catalog from any page', async ({ page }) => {
  for (const path of ['/settings', '/activity', '/catalog/movie/2', '/discovery']) {
    await page.goto(`${URL_BASE}${path}`);
    await tab(page).click();
    await expectCatalog(page);
  }
});

test('a click on the tab opens My catalog after the person selects Discovery in the menu', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery?catalog`);
  await source(page, 'Discovery').click();
  await expect(page).toHaveURL((url) => url.pathname === '/discovery' && !url.searchParams.has('catalog'));
  await expect(source(page, 'Discovery')).toHaveAttribute('aria-selected', 'true');
  await tab(page).click();
  await expectCatalog(page);
});

test('the source menu changes the list and keeps q, type, and the filters', async ({ page }) => {
  // The parameters of the last request of the lists.
  const requests: URLSearchParams[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/discovery') requests.push(url.searchParams);
  });
  const last = () => {
    const params = requests.at(-1);
    return params && { library: params.get('library'), type: params.get('type'), from: params.get('from'), q: params.get('q') };
  };
  const address = (library: boolean, q: string | null) => (url: URL) =>
    url.pathname === '/discovery' && url.searchParams.has('catalog') === library && url.searchParams.get('q') === q && url.searchParams.get('type') === 'tv' && url.searchParams.get('from') === '2020-01-01';

  // My catalog has the two series, the most popular first. The list of TMDB has only one of them.
  await page.goto(`${URL_BASE}/discovery?catalog&type=tv&from=2020-01-01`);
  await expect(posters(page)).toHaveText([/Show Name/, /Two Seasons/]);

  await source(page, 'Discovery').click();
  await expect(page).toHaveURL(address(false, null));
  await expect(posters(page)).toHaveText([/Show Name/]);
  await expect.poll(last).toEqual({ library: null, type: 'tv', from: '2020-01-01', q: null });

  await source(page, 'My catalog').click();
  await expect(page).toHaveURL(address(true, null));
  await expect(posters(page)).toHaveText([/Show Name/, /Two Seasons/]);

  // The search of the navbar stays in My catalog.
  const search = page.getByRole('searchbox', { name: 'Search', exact: true });
  await search.fill('Name');
  await expect(page).toHaveURL(address(true, 'Name'));
  await expect(posters(page)).toHaveText([/Show Name/]);
  await expect.poll(last).toEqual({ library: '1', type: 'tv', from: '2020-01-01', q: 'Name' });

  await source(page, 'Discovery').click();
  await expect(page).toHaveURL(address(false, 'Name'));
  await expect(search).toHaveValue('Name');
  await expect(posters(page)).toHaveText([/Show Name/]);
  await expect.poll(last).toEqual({ library: null, type: 'tv', from: '2020-01-01', q: 'Name' });
});

test('the source menu keeps its choice and the filters after a reload', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery?catalog&type=tv`);
  await expect(posters(page)).toHaveText([/Show Name/, /Two Seasons/]);
  await page.reload();
  await expect(source(page, 'My catalog')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL((url) => url.searchParams.has('catalog') && !url.search.includes('catalog=') && url.searchParams.get('type') === 'tv');
  await expect(posters(page)).toHaveText([/Show Name/, /Two Seasons/]);

  await source(page, 'Discovery').click();
  await expect(posters(page)).toHaveText([/Show Name/]);
  await page.reload();
  await expect(source(page, 'Discovery')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL((url) => url.pathname === '/discovery' && !url.searchParams.has('catalog') && url.searchParams.get('type') === 'tv');
  await expect(posters(page)).toHaveText([/Show Name/]);
});

test('My catalog has the filters and the sorts of Discovery, and the sorts by Available', async ({ page }) => {
  const sort = main(page).getByRole('combobox', { name: 'Sort by', exact: true });
  const filters = page.getByRole('button', { name: 'Filters' });
  const close = page.getByRole('button', { name: 'Close' });
  const shared = ['Popularity', 'Release date', 'TMDB rating'];

  async function check(options: string[]) {
    await expect(sort).toContainText('Popularity');
    await sort.click();
    await expect(page.getByRole('option')).toHaveText(options);
    await page.keyboard.press('Escape');
    await filters.click();
    await expect(page.getByLabel('From', { exact: true })).toBeVisible();
    await expect(page.getByLabel('To', { exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Genre' })).toBeVisible();
    await expect(page.getByRole('slider', { name: 'Minimum TMDB rating', exact: true })).toBeAttached();
    await expect(page.getByRole('slider', { name: 'Maximum TMDB rating', exact: true })).toBeAttached();
    await expect(page.getByRole('combobox', { name: 'Country' })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'Search services' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Netflix' })).toBeVisible();
    await close.click();
  }

  await page.goto(`${URL_BASE}/discovery?catalog`);
  await expect(posters(page)).toHaveText([/Show Name/, /Two Seasons/, /Movie Name/]);
  await check([...shared, 'Available']);

  await source(page, 'Discovery').click();
  await check(shared);
});

test('the arrow button changes the direction of the sort, and the dropdown keeps it', async ({ page }) => {
  const sort = main(page).getByRole('combobox', { name: 'Sort by', exact: true });
  const ascending = main(page).getByRole('button', { name: 'Ascending', exact: true });
  const descending = main(page).getByRole('button', { name: 'Descending', exact: true });
  const sorted = (value: string | null) => expect(page).toHaveURL((url) => url.searchParams.get('sort') === value);
  await page.goto(`${URL_BASE}/discovery?catalog`);

  await descending.click();
  await sorted('popularity.asc');
  await expect(posters(page)).toHaveText([/Movie Name/, /Two Seasons/, /Show Name/]);

  await sort.click();
  await page.getByRole('option', { name: 'Release date', exact: true }).click();
  await sorted('release.asc');

  await ascending.click();
  await sorted('release.desc');
  await expect(sort).toContainText('Release date');

  await sort.click();
  await page.getByRole('option', { name: 'Popularity', exact: true }).click();
  await sorted(null);
});

test('the country and the streaming services filter My catalog, and the source menu keeps them and the sort', async ({ page }) => {
  // The parameters of the last request of the lists.
  const requests: URLSearchParams[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/discovery') requests.push(url.searchParams);
  });
  const last = () => {
    const params = requests.at(-1);
    return params && { library: params.get('library'), country: params.get('country'), region: params.get('region'), providers: params.get('providers'), sort: params.get('sort') };
  };
  const filters = page.getByRole('button', { name: 'Filters' });
  const close = page.getByRole('button', { name: 'Close' });
  const netflix = page.getByRole('button', { name: 'Netflix' });
  const kept = (url: URL) => url.searchParams.get('region') === 'ES' && url.searchParams.get('providers') === '8' && url.searchParams.get('sort') === 'popularity.asc';
  const request = { country: 'ES', region: 'ES', providers: '8', sort: 'popularity.asc' };

  await page.goto(`${URL_BASE}/discovery?catalog&sort=popularity.asc`);
  await expect(posters(page)).toHaveText([/Movie Name/, /Two Seasons/, /Show Name/]);

  // With every country, the services are the ones of the United States.
  await filters.click();
  await netflix.click();
  await close.click();
  await expect(posters(page)).toHaveText([/Show Name/]);

  // A new country starts with no service.
  await filters.click();
  await page.getByRole('combobox', { name: 'Country' }).click();
  await page.getByRole('option', { name: 'Spain', exact: true }).click();
  await netflix.click();
  await expect(netflix).toHaveAttribute('aria-pressed', 'true');
  await close.click();
  await expect(posters(page)).toHaveText([/Movie Name/]);
  await expect.poll(last).toEqual({ library: '1', ...request });

  await source(page, 'Discovery').click();
  await expect(page).toHaveURL((url) => !url.searchParams.has('catalog') && kept(url));
  await expect.poll(last).toEqual({ library: null, ...request });

  await source(page, 'My catalog').click();
  await expect(page).toHaveURL((url) => url.searchParams.has('catalog') && !url.search.includes('catalog=') && kept(url));
  await expect(posters(page)).toHaveText([/Movie Name/]);
});

test('a switch to Discovery drops a sort by Available and keeps the filters', async ({ page }) => {
  const sort = main(page).getByRole('combobox', { name: 'Sort by', exact: true });
  await page.goto(`${URL_BASE}/discovery?catalog&type=tv&region=US`);
  await sort.click();
  await page.getByRole('option', { name: 'Available', exact: true }).click();
  await main(page).getByRole('button', { name: 'Descending', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('sort') === 'available.asc');

  await source(page, 'Discovery').click();
  await expect(page).toHaveURL((url) => !url.searchParams.has('catalog') && !url.searchParams.has('sort') && url.searchParams.get('type') === 'tv' && url.searchParams.get('region') === 'US');
  await expect(sort).toContainText('Popularity');
  await expect(main(page).getByRole('button', { name: 'Descending', exact: true })).toBeVisible();
});

test('a service that no title of My catalog has shows that no titles match', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery?catalog&region=ES&providers=9`);
  await expect(main(page).getByText('No titles match.', { exact: true })).toBeVisible();
  await expect(main(page).getByRole('tablist', { name: 'Type', exact: true })).toBeVisible();
});

test('My catalog has the actions of the selected titles, and both sources have Import and Add manually', async ({ page }) => {
  const more = main(page).getByRole('button', { name: 'More actions', exact: true });
  const search = main(page).getByRole('button', { name: 'Search', exact: true });
  const remove = main(page).getByRole('button', { name: 'Delete', exact: true });

  await page.goto(`${URL_BASE}/discovery?catalog`);
  await expect(posters(page)).toHaveCount(3);
  await expect(search).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await main(page).getByRole('checkbox', { name: 'Show Name', exact: true }).click();
  await expect(search).toBeVisible();
  await expect(remove).toBeVisible();

  // The title is paused, so the search has nothing to start.
  await search.click();
  const found = page.getByRole('dialog', { name: 'Search the selected titles' });
  await expect(found).toContainText('Nothing to search');
  await found.getByText('Close', { exact: true }).click();
  await expect(found).toHaveCount(0);

  await remove.click();
  const alert = page.getByRole('alertdialog', { name: 'Delete 1 title?' });
  await expect(alert).toBeVisible();
  await alert.getByRole('button', { name: 'Cancel' }).click();
  await expect(alert).toHaveCount(0);

  await more.click();
  await page.getByRole('menuitem', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Import from Sonarr or Radarr' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await more.click();
  await page.getByRole('menuitem', { name: 'Add manually', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Add manually' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // A search in Discovery lets the person select a result, and the actions of the selection are not there.
  await page.goto(`${URL_BASE}/discovery?q=Name`);
  await main(page).getByRole('checkbox', { name: 'Movie Name', exact: true }).click();
  await expect(main(page).getByRole('checkbox', { name: 'Movie Name', exact: true })).toBeChecked();
  await expect(search).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await more.click();
  await page.getByRole('menuitem', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Import from Sonarr or Radarr' })).toBeVisible();
});

test('a poster of the library has no Add button', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery?catalog`);
  await expect(posters(page)).toHaveCount(3);
  await expect(main(page).getByRole('button', { name: 'Add', exact: true })).toHaveCount(0);

  // A title that is not in the library has it.
  await page.goto(`${URL_BASE}/discovery?sort=rating.desc`);
  await expect(main(page).getByRole('link', { name: /Bench Movie Bravo/ }).getByRole('button', { name: 'Add', exact: true })).toHaveCount(1);
});

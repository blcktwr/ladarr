import type { Page } from '@playwright/test';
import type { QueueEntryView } from '../packages/shared/src/types.ts';
import { hashOf } from '../packages/server/tests/helpers/test-pipeline.ts';
import { expect, test } from './fixtures.ts';
import { configure, MOVIE_RELEASE, SERIES_PACK, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(180_000);
test.use({ actionTimeout: 15_000 });

// Each file has its own size, which is not the size of its release.
const movie = { label: 'Movie Name (2019)', release: MOVIE_RELEASE, file: `${MOVIE_RELEASE}.mkv`, sizeBytes: 1536, size: '1.5 KiB', path: '/catalog/movie/2', heading: 'Movie Name (2019)' };
const episodes = [1, 2, 3].map((number) => ({ label: `Show Name S01E0${number}`, release: SERIES_PACK, file: `Show.Name.S01E0${number}.mkv`, sizeBytes: (number + 1) * 1024, size: `${number + 1}.0 KiB`, path: '/catalog/tv/1', heading: 'Show Name (2020)' }));
const items = [movie, ...episodes];
// One item of each media type.
const targets = [movie, episodes[1]!];

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;

// Downloads and imports a movie and a season pack, so the panel has finished items.
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
  const manifest = episodes.map(({ file }) => file);
  stack.tracker.state.items.find(({ title }) => title === SERIES_PACK)!.files = manifest;
  for (const [mediaType, tmdbId] of [['movie', 2], ['tv', 1]] as const) {
    const added = await stack.call('POST', '/library', { mediaType, tmdbId, add: 'all' });
    expect(added.status).toBe(201);
  }
  await expect.poll(() => stack.qbit.torrents.size, { timeout: 60_000 }).toBe(2);
  const content = (list: typeof items) => Object.fromEntries(list.map(({ file, sizeBytes }) => [file, 'x'.repeat(sizeBytes)]));
  stack.complete(MOVIE_RELEASE, content([movie]));
  stack.complete(SERIES_PACK, content(episodes), hashOf(SERIES_PACK, manifest));
  // The setup is complete when the server lists each item with its torrent and its file.
  await expect
    .poll(
      async () =>
        ((await stack.call('GET', '/queue/recent')).body.items as QueueEntryView[])
          .map(({ label, release, file }) => ({ label, release: release?.title, sizeBytes: file?.sizeBytes }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      { timeout: 75_000 },
    )
    .toEqual(items.map(({ label, release, sizeBytes }) => ({ label, release, sizeBytes })));
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});

async function openPanel(page: Page) {
  await page.goto(`${URL_BASE}/activity`);
  await page.getByRole('button', { name: 'Completed', exact: true }).click();
}

const itemOf = (page: Page, label: string) => page.getByRole('dialog', { name: 'Completed' }).locator('tr, li').filter({ hasText: label });

async function expectTitlePage(page: Page, { path, heading }: (typeof items)[number]) {
  await expect(page).toHaveURL(`${URL_BASE}${path}`);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
  // No detail and no JSON view opens over the page.
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test('each finished item shows the name of its torrent and the size of its file', async ({ page }) => {
  await openPanel(page);
  for (const { label, release, size } of items) {
    const item = itemOf(page, label);
    await expect(item).toBeVisible();
    await expect(item.getByText(release)).toBeVisible();
    await expect(item.getByText(size)).toBeVisible();
  }
});

test('a click on a finished item opens the page of its title', async ({ page }) => {
  for (const target of targets) {
    // A click on the name of the title and a click on the name of the torrent are both clicks on the item.
    for (const text of [target.label, target.release]) {
      await openPanel(page);
      await itemOf(page, target.label).getByText(text).click();
      await expectTitlePage(page, target);
    }
  }
});

test('a finished item is a link that works from the keyboard', async ({ page }) => {
  for (const target of targets) {
    await openPanel(page);
    const link = itemOf(page, target.label).getByRole('link');
    await expect(link).toBeVisible();
    for (let press = 0; press < 20 && !(await link.evaluate((element) => element === document.activeElement)); press++) await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');
    await expectTitlePage(page, target);
  }
});

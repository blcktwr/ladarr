import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
});
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});
test.afterAll(() => stack.stop());

type Score = [value: string, icon: string];
type Title = { heading: string; date: string; rating: string | null; imdbId: string | null; critics: Score; audience: Score };

const MOVIE: Title = { heading: 'Movie Name (2019)', date: 'June 1, 2019', rating: '7.5', imdbId: 'tt0000002', critics: ['91%', 'tomatometer-certified'], audience: ['85%', 'popcornmeter-positive'] };
const PAGES: [string, Title][] = [
  ['movie/2', MOVIE],
  ['tv/1', { heading: 'Show Name (2020)', date: 'January 1, 2020', rating: '8.1', imdbId: 'tt0000001', critics: ['72%', 'tomatometer-positive'], audience: ['55%', 'popcornmeter-negative'] }],
  ['tv/3', { heading: 'Two Seasons (2021)', date: 'January 1, 2021', rating: null, imdbId: null, critics: ['40%', 'tomatometer-negative'], audience: ['90%', 'popcornmeter-certified'] }],
  // No hit matches this movie.
  ['movie/6', { heading: 'Foreign Movie (2019)', date: 'June 1, 2019', rating: null, imdbId: null, critics: ['--', 'tomatometer-empty'], audience: ['--', 'popcornmeter-empty'] }],
];

const logo = (page: Page, name: string) => page.getByRole('main').getByRole('img', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('main').getByRole('link', { name, exact: true });
const rottenLogos = (page: Page) => page.getByRole('main').getByRole('img', { name: /^Rotten Tomatoes / });

// The build can put a small icon in its address, with other quotes and spaces.
const plain = (svg: string) => svg.replace(/[\s"']/g, '');

async function expectValue(score: Locator, value: string) {
  await expect(score).toHaveText(value);
  const text = score.locator(':scope > strong');
  await expect(text).toHaveText(value);
  await expect(text).toHaveCSS('font-size', '18px');
  await expect(text).toHaveCSS('font-weight', '700');
}

// A Score with no link holds its icon and its value. The result is the address of the icon.
async function expectScore(page: Page, name: string, [value, icon]: Score) {
  const image = logo(page, name);
  await expectValue(image.locator('..'), value);
  await expect(image).toHaveCSS('width', '40px');
  await expect(image).toHaveCSS('height', '40px');
  const src = await image.evaluate((element: HTMLImageElement) => element.src);
  const file = readFileSync(new URL(`../packages/webapp/src/assets/${icon}.svg`, import.meta.url), 'utf8');
  expect(plain(await (await fetch(src)).text()) === plain(file), `${name} shows ${icon}.svg`).toBe(true);
  return src;
}

// The title row holds the title, and then the IMDb logo if the title has an IMDb ID. It holds nothing else.
async function expectTitleRow(page: Page, { heading, imdbId }: Title) {
  const title = page.getByRole('main').getByRole('heading', { level: 1, name: heading, exact: true });
  const rest = title.locator('xpath=following-sibling::*');
  const image = logo(page, 'IMDb');
  await expect(title).toBeVisible();
  await expect(rest).toHaveCount(imdbId ? 1 : 0);
  await expect(image).toHaveCount(imdbId ? 1 : 0);
  if (!imdbId) return;
  await expect(link(page, 'IMDb')).toHaveAttribute('href', `https://www.imdb.com/title/${imdbId}/`);
  await expect(rest.getByRole('img', { name: 'IMDb', exact: true })).toHaveCount(1);
  await expect(rest).toHaveText('');
  await expect(rest.locator('strong')).toHaveCount(0);
  await expect(image).toHaveCSS('height', '28px');
  await expect.poll(async () => {
    const [left, right] = await Promise.all([title, image].map(async (item) => (await item.boundingBox())!));
    return {
      after: right!.x >= left!.x + left!.width,
      sameRow: right!.y < left!.y + left!.height && right!.y + right!.height > left!.y,
    };
  }).toEqual({ after: true, sameRow: true });
}

// The TMDB logo is in a link, and the link is in its Score. With no rating, the logo is alone.
async function expectTmdb(page: Page, path: string, rating: string | null) {
  await expect(link(page, 'TMDB')).toHaveAttribute('href', `https://www.themoviedb.org/${path}`);
  await expect(logo(page, 'TMDB')).toHaveCSS('height', '28px');
  const score = link(page, 'TMDB').locator('..');
  if (rating) return expectValue(score, rating);
  await expect(score).toHaveText('');
  await expect(score.locator('strong')).toHaveCount(0);
}

// The release date is the first line of the texts of the title, directly above the title and in its column.
async function expectDateAboveTitle(page: Page, { date, heading }: Title) {
  const items = [
    // An episode can have the same date, so the first match is the one of the header.
    page.getByRole('main').getByText(date, { exact: true }).first(),
    page.getByRole('main').getByRole('heading', { level: 1, name: heading, exact: true }),
  ];
  await expect.poll(async () => {
    const [line, title] = await Promise.all(items.map(async (item) => (await item.boundingBox())!));
    const gap = title!.y - (line!.y + line!.height);
    return { sameColumn: Math.abs(title!.x - line!.x) <= 1, directlyAbove: gap >= -1 && gap <= 16 };
  }).toEqual({ sameColumn: true, directlyAbove: true });
}

// One row holds TMDB, the critics, and the audience, in this order and 24 px apart, in the column of the title.
async function expectScoresRow(page: Page, heading: string) {
  const items = [
    page.getByRole('main').getByRole('heading', { level: 1, name: heading, exact: true }),
    link(page, 'TMDB').locator('..'),
    logo(page, 'Rotten Tomatoes critics').locator('..'),
    logo(page, 'Rotten Tomatoes audience').locator('..'),
  ];
  await expect.poll(async () => {
    const [title, tmdb, critics, audience] = await Promise.all(items.map(async (item) => (await item.boundingBox())!));
    return {
      sameColumn: Math.abs(tmdb!.x - title!.x) <= 1,
      oneRow: Math.abs(audience!.y - critics!.y) <= 1 && tmdb!.y < critics!.y + critics!.height && tmdb!.y + tmdb!.height > critics!.y,
      gaps: [critics!.x - (tmdb!.x + tmdb!.width), audience!.x - (critics!.x + critics!.width)].map(Math.round),
    };
  }).toEqual({ sameColumn: true, oneRow: true, gaps: [24, 24] });
}

async function expectTitle(page: Page, path: string, title: Title) {
  await expectTitleRow(page, title);
  const shown = {
    critics: await expectScore(page, 'Rotten Tomatoes critics', title.critics),
    audience: await expectScore(page, 'Rotten Tomatoes audience', title.audience),
  };
  await expectTmdb(page, path, title.rating);
  await expectDateAboveTitle(page, title);
  await expectScoresRow(page, title.heading);
  return shown;
}

test('a title page shows the Rotten Tomatoes scores with their icons', async ({ page }) => {
  const shown = [];
  for (const [path, title] of PAGES) {
    await page.goto(`${URL_BASE}/catalog/${path}`);
    shown.push(await expectTitle(page, path, title));
  }
  expect(new Set(shown.map(({ critics }) => critics)).size).toBe(4);
  expect(new Set(shown.map(({ audience }) => audience)).size).toBe(4);

  // The movie keeps its scores when the user adds it.
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  await page.getByRole('button', { name: 'Add', exact: true }).and(page.locator('button:not(a button)')).click();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  await expectTitle(page, 'movie/2', MOVIE);
});

test('the TMDB score and the empty Rotten Tomatoes scores show while the scores load', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${URL_BASE}/api/search/tv/1/ratings`, async (route) => {
    await held;
    await route.continue();
  });
  const critics = logo(page, 'Rotten Tomatoes critics').locator('..');
  try {
    await page.goto(`${URL_BASE}/catalog/tv/1`);
    await expectTmdb(page, 'tv/1', '8.1');
    await expect(rottenLogos(page)).toHaveCount(2);
    await expectValue(critics, '--');
    await expectValue(logo(page, 'Rotten Tomatoes audience').locator('..'), '--');
  } finally {
    release();
  }
  await expectValue(critics, '72%');
});

// A reply of 100% is the widest value.
const WIDEST = { ratings: { title: 'Movie Name', year: 2019, url: 'https://www.rottentomatoes.com/m/movie_name', criticsRating: 'Certified Fresh', criticsScore: 100, audienceRating: 'Upright', audienceScore: 100 } };

for (const [screen, viewport] of [['a wide screen', { width: 1280, height: 720 }], ['a phone', { width: 390, height: 844 }]] as const) {
  for (const [scores, reply] of [['the scores', undefined], ['scores of 100%', WIDEST]] as const) {
    test(`on ${screen}, ${scores} of Rotten Tomatoes arrive and nothing moves`, async ({ page }) => {
      await page.setViewportSize(viewport);
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(`${URL_BASE}/api/search/movie/2/ratings`, async (route) => {
        await held;
        await (reply ? route.fulfill({ json: reply }) : route.continue());
      });
      const critics = logo(page, 'Rotten Tomatoes critics').locator('..');
      // The title, the row of the scores, and each score.
      const items = [
        page.getByRole('main').getByRole('heading', { level: 1, name: MOVIE.heading, exact: true }),
        link(page, 'TMDB').locator('../..'),
        link(page, 'TMDB').locator('..'),
        critics,
        logo(page, 'Rotten Tomatoes audience').locator('..'),
      ];
      const boxes = () => Promise.all(items.map((item) => item.boundingBox()));
      let before: Awaited<ReturnType<typeof boxes>>;
      try {
        await page.goto(`${URL_BASE}/catalog/movie/2`);
        await expectTmdb(page, 'movie/2', MOVIE.rating);
        await expect(rottenLogos(page)).toHaveCount(2);
        await expectValue(critics, '--');
        before = await boxes();
      } finally {
        release();
      }
      await expectValue(critics, reply ? '100%' : MOVIE.critics[0]);
      expect(await boxes()).toEqual(before);
    });
  }
}

test('the page of a person has no logo of a title', async ({ page }) => {
  const main = page.getByRole('main');
  await page.goto(`${URL_BASE}/catalog/person/11`);
  // The credits show that the page has its person.
  await expect(main.getByRole('link', { name: /Show Name/ })).toBeVisible();
  await expect(main.getByRole('img', { name: /^(IMDb|TMDB|Rotten Tomatoes)/ })).toHaveCount(0);
});

import type { Locator } from '@playwright/test';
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
test.afterAll(() => stack.stop());

// The languages of India, sorted by code.
const INDIA = ['as', 'bn', 'gu', 'hi', 'kn', 'ks', 'ml', 'mr', 'ne', 'or', 'pa', 'sa', 'sd', 'ta', 'te', 'ur'];
// The fake TMDB names only Hindi, so the other languages of India show their codes.
const INDIA_NAMES = INDIA.map((code) => (code === 'hi' ? 'Hindi' : code));

// The movie and the series of the fake TMDB are in English.
test('a banned language hides its movies and series from discovery until it is removed', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const main = page.getByRole('main');
  const movie = main.getByRole('link', { name: /Movie Name/ });
  const series = main.getByRole('link', { name: /Show Name/ });
  const banned = page.getByRole('region', { name: 'Banned languages / countries', exact: true });
  const description = banned.getByText('Content in these languages or countries does not show.', { exact: true });
  const add = banned.getByRole('button', { name: 'Add', exact: true });
  const row = banned.getByRole('table', { name: 'Banned languages / countries', exact: true }).getByRole('row').filter({ hasText: 'English' });
  const dialog = page.getByRole('dialog', { name: 'Select language', exact: true });
  const language = dialog.getByRole('combobox', { name: 'Language', exact: true });
  const apply = dialog.getByRole('button', { name: 'Apply', exact: true });
  const option = (name: string) => page.getByRole('option', { name, exact: true });
  const saved = async () => (await stack.call('GET', '/settings')).body.settings.bannedLanguages;

  await page.goto(`${URL_BASE}/discovery`);
  await expect(movie).toBeVisible();
  await expect(series).toBeVisible();

  await page.goto(`${URL_BASE}/settings#media`);
  await expect(description).toBeVisible();
  const heading = banned.getByRole('heading', { name: 'Banned languages / countries', exact: true });
  await expect.poll(async () => {
    const [title, text, button] = await Promise.all([heading, description, add].map(async (item) => (await item.boundingBox())!));
    const gap = text.y - (title.y + title.height);
    return {
      sameColumn: Math.abs(text.x - title.x) <= 1,
      directlyUnder: gap >= -1 && gap <= 8,
      addAtRight: button.x >= Math.max(title.x + title.width, text.x + text.width) && button.y < text.y + text.height,
    };
  }).toEqual({ sameColumn: true, directlyUnder: true, addAtRight: true });
  await add.click();
  // A title for screen readers only is 1 pixel high.
  await expect.poll(async () => (await dialog.getByRole('heading', { name: 'Select language', exact: true }).boundingBox())?.height).toBeGreaterThan(1);
  await expect(apply).toBeDisabled();
  await language.click();
  await option('English').click();
  await apply.click();
  await expect(dialog).toBeHidden();
  await expect(row).toBeVisible();
  await expect(description).toBeVisible();
  await expect.poll(saved).toEqual(['en']);

  await page.goto(`${URL_BASE}/discovery`);
  await expect(main.getByText('No titles.', { exact: true })).toBeVisible();
  await expect(movie).toHaveCount(0);
  await expect(series).toHaveCount(0);

  await page.goto(`${URL_BASE}/settings#media`);
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();

  // A language that is banned already is not offered.
  await add.click();
  await language.click();
  await expect(option('Spanish')).toBeVisible();
  await expect(option('English')).toHaveCount(0);

  // The reload closes the modal.
  await page.reload();
  await banned.getByRole('button', { name: 'Remove: English', exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect.poll(saved).toEqual([]);
  // The empty list has no text of its own.
  await expect(banned).toHaveText(/^Banned languages \/ countries\s*Content in these languages or countries does not show\.\s*Add$/);

  await page.goto(`${URL_BASE}/discovery`);
  await expect(series).toBeVisible();
  await expect(movie).toBeVisible();
});

test('a country bans its languages, which show below it until they are removed', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const banned = page.getByRole('region', { name: 'Banned languages / countries', exact: true });
  const table = banned.getByRole('table', { name: 'Banned languages / countries', exact: true });
  const add = banned.getByRole('button', { name: 'Add', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Select language', exact: true });
  const country = dialog.getByRole('combobox', { name: 'Country', exact: true });
  const language = dialog.getByRole('combobox', { name: 'Language', exact: true });
  const apply = dialog.getByRole('button', { name: 'Apply', exact: true });
  // A button of any row, also of a row below a country.
  const button = (name: string) => table.getByRole('button', { name, exact: true });
  // The table of the languages below a country.
  const below = (name: string) => table.getByRole('table', { name, exact: true });
  const removes = (name: string) => below(name).getByRole('button', { name: /^Remove: / });
  const remove = (name: string, item: string) => below(name).getByRole('button', { name: `Remove: ${item}`, exact: true });
  // The saved lists, sorted, because their order and a repeated language have no meaning.
  const saved = async () => {
    const { bannedLanguages, languageCountries } = (await stack.call('GET', '/settings')).body.settings;
    return { languages: [...new Set<string>(bannedLanguages)].sort(), countries: (languageCountries as string[] | undefined)?.toSorted() };
  };
  const select = async (box: Locator, name: string) => {
    await box.click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  const ban = async (box: Locator, name: string) => {
    await add.click();
    await select(box, name);
    await apply.click();
    await expect(dialog).toBeHidden();
  };

  await page.goto(`${URL_BASE}/settings#media`);
  // A selection of a language clears the country.
  await add.click();
  await select(country, '🇮🇳 India');
  await expect(country).toHaveValue('🇮🇳 India');
  await select(language, 'Spanish');
  await expect(language).toHaveValue('Spanish');
  await expect(country).toHaveValue('');

  // India saves its 16 codes and adds one closed row.
  await select(country, '🇮🇳 India');
  await apply.click();
  await expect(dialog).toBeHidden();
  await expect.poll(saved).toEqual({ languages: INDIA, countries: ['IN'] });
  await expect(button('🇮🇳 India')).toHaveAttribute('aria-expanded', 'false');
  // The row of the column labels, and the row of India.
  await expect(table.getByRole('row')).toHaveCount(2);

  // The open row shows the 16 languages.
  await button('🇮🇳 India').click();
  await expect(button('🇮🇳 India')).toHaveAttribute('aria-expanded', 'true');
  await expect(removes('India')).toHaveCount(16);
  for (const name of INDIA_NAMES) {
    await expect(below('India').getByText(name, { exact: true })).toBeVisible();
    await expect(remove('India', name)).toBeVisible();
  }

  // A removal of one language below India keeps the row.
  await remove('India', 'Hindi').click();
  await expect.poll(saved).toEqual({ languages: INDIA.filter((code) => code !== 'hi'), countries: ['IN'] });
  await expect(removes('India')).toHaveCount(15);
  await expect(remove('India', 'Hindi')).toHaveCount(0);
  await expect(button('🇮🇳 India')).toBeVisible();

  // A language of India that you add again shows below India, with no row of its own.
  await ban(language, 'Hindi');
  await expect(remove('India', 'Hindi')).toBeVisible();
  await expect(button('Remove: Hindi')).toHaveCount(1);
  await expect.poll(saved).toEqual({ languages: INDIA, countries: ['IN'] });

  // After you add Sri Lanka, a removal of India keeps ta and si.
  await ban(country, '🇱🇰 Sri Lanka');
  await expect(button('🇱🇰 Sri Lanka')).toBeVisible();
  await button('Remove: India').click();
  await expect.poll(saved).toEqual({ languages: ['si', 'ta'], countries: ['LK'] });
  await expect(button('🇮🇳 India')).toHaveCount(0);
  await button('🇱🇰 Sri Lanka').click();
  await expect(removes('Sri Lanka')).toHaveCount(2);
  for (const code of ['si', 'ta']) await expect(remove('Sri Lanka', code)).toBeVisible();

  // A removal of the language of Bangladesh also removes Bangladesh.
  await ban(country, '🇧🇩 Bangladesh');
  await button('🇧🇩 Bangladesh').click();
  await expect.poll(saved).toEqual({ languages: ['bn', 'si', 'ta'], countries: ['BD', 'LK'] });
  await remove('Bangladesh', 'bn').click();
  await expect.poll(saved).toEqual({ languages: ['si', 'ta'], countries: ['LK'] });
  await expect(button('🇧🇩 Bangladesh')).toHaveCount(0);
  await expect(button('🇱🇰 Sri Lanka')).toBeVisible();
});

test('the table of the banned languages has a header for screen readers only', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  expect((await stack.call('PATCH', '/settings', { bannedLanguages: ['en'] })).status).toBe(200);
  const table = page.getByRole('region', { name: /^Banned languages/ }).getByRole('table', { name: /^Banned languages/ });

  await page.goto(`${URL_BASE}/settings#media`);
  await expect(table.getByRole('row').filter({ hasText: 'English' })).toBeVisible();
  // A header for screen readers only is 1 pixel high.
  expect((await table.locator('thead').first().boundingBox())!.height, 'height of the table header').toBeLessThanOrEqual(1);
  await expect(table.getByRole('columnheader', { name: 'Name', exact: true }).first()).toBeAttached();
});

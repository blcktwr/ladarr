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

// The movie and the series of the fake TMDB are in English.
test('a banned language hides its movies and series from discovery until it is removed', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const main = page.getByRole('main');
  const movie = main.getByRole('link', { name: /Movie Name/ });
  const series = main.getByRole('link', { name: /Show Name/ });
  const banned = page.getByRole('region', { name: 'Banned languages', exact: true });
  const description = banned.getByText('Content in these languages does not show.', { exact: true });
  const add = banned.getByRole('button', { name: 'Add', exact: true });
  const row = banned.getByRole('listitem').filter({ hasText: 'English' });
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
  const heading = banned.getByRole('heading', { name: 'Banned languages', exact: true });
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
  await expect(banned).toHaveText(/^Banned languages\s*Content in these languages does not show\.\s*Add$/);

  await page.goto(`${URL_BASE}/discovery`);
  await expect(series).toBeVisible();
  await expect(movie).toBeVisible();
});

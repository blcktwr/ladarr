import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;

test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack, { client: false });
});
test.afterAll(() => stack.stop());

const OPTIONS = [
  ['Better resolution or source', 'For example, 1080p to 2160p.'],
  ['New audio language', 'The new release adds an audio language.'],
  ['REPACK or PROPER', 'A corrected version of the release.'],
  ['HDR or Dolby Vision', 'The new release adds HDR.'],
  ['More audio channels', 'For example, stereo to 5.1.'],
  ['Season pack', 'A season pack replaces single episodes.'],
] as const;
const saved = async () => (await stack.call('GET', '/settings')).body.settings.autoUpgrade;

test('Settings, Media has the upgrade switches below the qualities, and keeps their values', async ({ page }) => {
  await page.context().addCookies([{ ...cookie, url: URL_BASE }]);
  await page.goto(`${URL_BASE}/settings#media`);
  const section = page.getByRole('region', { name: 'Upgrades' });
  await expect(section).toBeVisible();

  // The section comes immediately after the one of the qualities.
  const headings = await page.getByRole('heading', { level: 2 }).allTextContents();
  expect(headings[headings.indexOf('Qualities') + 1]).toBe('Upgrades');
  const qualities = (await page.getByRole('region', { name: 'Qualities' }).boundingBox())!;
  expect((await section.boundingBox())!.y).toBeGreaterThanOrEqual(qualities.y + qualities.height);

  const switches = section.getByRole('switch');
  await expect(switches).toHaveCount(OPTIONS.length);
  for (const [index, [name, sentence]] of OPTIONS.entries()) {
    await expect(switches.nth(index)).toHaveAccessibleName(name);
    await expect(switches.nth(index)).toHaveAccessibleDescription(sentence);
    await expect(switches.nth(index)).not.toBeChecked();
  }
  // Two columns, filled row by row: each switch on the left of its name and sentence.
  const places = await Promise.all(OPTIONS.map(async (_, index) => (await switches.nth(index).boundingBox())!));
  const xs = places.map(({ x }) => Math.round(x));
  const ys = places.map(({ y }) => Math.round(y));
  expect(xs).toEqual([xs[0], xs[1], xs[0], xs[1], xs[0], xs[1]]);
  expect(ys).toEqual([ys[0], ys[0], ys[2], ys[2], ys[4], ys[4]]);
  expect(xs[0]).toBeLessThan(xs[1]!);
  expect(ys[0]).toBeLessThan(ys[2]!);
  expect(ys[2]).toBeLessThan(ys[4]!);
  for (const [index, [name, sentence]] of OPTIONS.entries()) {
    const title = (await section.getByText(name, { exact: true }).boundingBox())!;
    const text = (await section.getByText(sentence, { exact: true }).boundingBox())!;
    const { x, y, width, height } = places[index]!;
    expect(Math.min(title.x, text.x)).toBeGreaterThanOrEqual(x + width);
    expect(y + height / 2).toBeGreaterThan(title.y);
    expect(y + height / 2).toBeLessThan(text.y + text.height);
  }

  const audio = section.getByRole('switch', { name: 'New audio language' });
  await audio.click();
  await expect.poll(saved).toEqual({ quality: false, audio: true, repack: false, hdr: false, channels: false, pack: false });
  await page.reload();
  await expect(audio).toBeChecked();
  await expect(section.getByRole('switch', { name: 'Season pack' })).not.toBeChecked();

  await audio.click();
  await expect.poll(saved).toEqual({ quality: false, audio: false, repack: false, hdr: false, channels: false, pack: false });
});

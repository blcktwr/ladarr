import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { hashOf } from '../packages/server/tests/helpers/test-pipeline.ts';
import { osHash } from '../packages/server/tests/helpers/test-subtitles.ts';
import { ACCOUNT, SPANISH, startFakeOpenSubtitles } from './fake-opensubtitles.ts';
import { expect, test } from './fixtures.ts';
import { addFromSearch } from './flow-helpers.ts';
import { configure, MOVIE_RELEASE, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(180_000);

// The hash needs a video of 128 KiB or more.
const VIDEO = 'video-data '.repeat(20_000);

let stack: Stack;
let subtitles: Awaited<ReturnType<typeof startFakeOpenSubtitles>>;
let cookie: { name: string; value: string };
test.beforeAll(async () => {
  subtitles = await startFakeOpenSubtitles({ release: MOVIE_RELEASE, hash: osHash(Buffer.from(VIDEO)) });
  stack = await startStack({ LADARR_OPENSUBTITLES_URL: subtitles.url });
  cookie = await stack.createOwner();
  await configure(stack);
});
test.afterAll(async () => {
  await stack?.stop();
  subtitles?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  writeFileSync(info.outputPath('server.log'), `${stack.logs()}\n${subtitles.requests.join('\n')}`);
  await info.attach('server-log', { path: info.outputPath('server.log') });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await stack.call(method, path, body);
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return res.body;
}

test('a language profile gets the subtitle of a new download, and the title page shows it', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const saved = async () => (await stack.call('GET', '/settings')).body.settings.subtitles;

  // The profile, as the default for movies.
  await page.goto(`${URL_BASE}/settings#subtitles`);
  const noProfile = page.getByText('No language profile is set.');
  const noProvider = page.getByText('No provider is set.');
  await expect(noProfile).toBeVisible();
  await expect(noProvider).toBeVisible();
  await page.getByRole('button', { name: 'Add profile' }).click();
  const profile = page.getByRole('dialog', { name: 'Add a language profile' });
  await profile.getByLabel(/^Name/).fill('Spanish and English');
  for (const language of ['Spanish', 'English']) {
    await profile.getByRole('combobox', { name: 'Languages', exact: true }).click();
    await page.getByRole('option', { name: language, exact: true }).click();
    await expect(profile.getByRole('button', { name: `Delete ${language}` })).toBeVisible();
  }
  // The list stays open after a selection. While it is open, a role query does not find the rest of the dialog.
  await page.keyboard.press('Escape');
  await profile.getByRole('checkbox', { name: 'Default for movies' }).check();
  await profile.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(profile).toBeHidden();
  const profiles = page.getByRole('table', { name: 'Language profiles' });
  // The name cell has the name and at most one badge. The next cell has the flag and the name of each language.
  const nameCell = profiles.getByRole('cell').first();
  await expect(nameCell).toHaveText('Spanish and EnglishMovies');
  await expect(profiles.getByRole('cell').nth(1)).toHaveText('🇪🇸 Spanish, 🇺🇸 English');
  await expect(noProfile).toHaveCount(0);

  // The edit modal shows the current defaults. A checked box sets the default, and an unchecked box clears it.
  const edit = page.getByRole('dialog', { name: 'Edit profile' });
  const movies = edit.getByRole('checkbox', { name: 'Default for movies' });
  const series = edit.getByRole('checkbox', { name: 'Default for series' });
  const openEdit = async (name: string) => {
    await profiles.getByRole('button', { name: `Actions for ${name}` }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Edit', 'Delete']);
    await page.getByRole('menuitem', { name: 'Edit' }).click();
  };
  const save = async () => {
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit).toBeHidden();
  };
  const movieId = (await saved()).defaultProfiles.movie;
  let was = { movie: true, tv: false };
  // Series only, both, neither, and movies only. The next steps start from the last one.
  for (const [movie, tv, badge] of [[false, true, 'Series'], [true, true, 'Default'], [false, false, ''], [true, false, 'Movies']] as const) {
    await openEdit('Spanish and English');
    await expect(movies).toBeChecked({ checked: was.movie });
    await expect(series).toBeChecked({ checked: was.tv });
    await movies.setChecked(movie);
    await series.setChecked(tv);
    await save();
    await expect(nameCell).toHaveText(`Spanish and English${badge}`);
    expect((await saved()).defaultProfiles).toEqual({ movie: movie ? movieId : null, tv: tv ? movieId : null });
    was = { movie, tv };
  }

  // A box that the person did not change does not touch the default of another profile.
  const other = (await stack.call('POST', '/subtitles/profiles', { name: 'French', languages: ['fr'] })).body.profile.id;
  await page.reload();
  await openEdit('French');
  await expect(movies).not.toBeChecked();
  await expect(series).not.toBeChecked();
  await save();
  expect((await saved()).defaultProfiles).toEqual({ movie: movieId, tv: null });
  await stack.call('DELETE', `/subtitles/profiles/${other}`);

  // Each sync tool shows its own parameters. A checkbox saves at once, and a number saves on Enter or when it loses focus.
  const choose = async (name: string) => {
    await page.getByRole('combobox', { name: 'Sync tool' }).click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  const number = (name: string) => page.getByRole('spinbutton', { name });
  const toggle = (name: string) => page.getByRole('checkbox', { name });
  // Each option says what it does. An error adds to the description, so this runs before a wrong number.
  const described = async (...options: Locator[]) => {
    for (const option of [toggle('Encode subtitles to UTF-8'), ...options]) await expect(option).toHaveAccessibleDescription(/\S/);
  };
  await expect(number('Split penalty')).toHaveValue('7');
  await expect(toggle('Fix the frame rate')).toBeChecked();
  await described(number('Split penalty'), toggle('Shift only, no splits'), toggle('Fix the frame rate'));
  await number('Split penalty').fill('1001');
  await number('Split penalty').press('Enter');
  await expect(page.getByText('Enter a number from 0 to 1000.')).toBeVisible();
  expect((await saved()).alass.splitPenalty).toBe(7);
  await number('Split penalty').fill('10');
  await number('Split penalty').press('Enter');
  await expect.poll(async () => (await saved()).alass.splitPenalty).toBe(10);
  await toggle('Shift only, no splits').click();
  await expect.poll(async () => (await saved()).alass.noSplit).toBe(true);

  await choose('ffsubsync');
  await expect(number('Maximum offset')).toHaveValue('60');
  await expect(number('Split penalty')).toHaveCount(0);
  await expect(toggle('Shift only, no splits')).toHaveCount(0);
  await described(number('Maximum offset'), toggle('Fix the frame rate'), toggle('Golden-section search'));
  await number('Maximum offset').fill('0');
  await number('Maximum offset').blur();
  await expect(page.getByText('Enter a number greater than 0.')).toBeVisible();
  await toggle('Golden-section search').click();
  await expect.poll(async () => (await saved()).ffsubsync).toEqual({ maxOffsetSeconds: 60, fixFramerate: true, gss: true });

  await choose('lapse');
  await expect(number('Minimum confidence')).toHaveValue('8');
  await described(number('Minimum confidence'), number('Minimum shift'), toggle('Snap to scene cuts'));
  await number('Minimum shift').fill('-1');
  await number('Minimum shift').blur();
  await expect(page.getByText('Enter a number of 0 or more.')).toBeVisible();
  await number('Minimum shift').fill('200');
  await number('Minimum shift').blur();
  await expect.poll(async () => (await saved()).lapse.minShiftMs).toBe(200);
  await toggle('Snap to scene cuts').click();
  await expect.poll(async () => (await saved()).lapse.snap).toBe(true);

  // A hash match needs no sync, and the test must not use the sync tools of this computer.
  await choose('None');
  await expect(page.getByRole('spinbutton')).toHaveCount(0);
  await expect.poll(saved).toEqual({
    sync: 'none',
    utf8: true,
    defaultProfiles: { movie: expect.any(String), tv: null },
    alass: { splitPenalty: 10, noSplit: true, fixFramerate: true },
    ffsubsync: { maxOffsetSeconds: 60, fixFramerate: true, gss: true },
    lapse: { confidence: 8, minShiftMs: 200, snap: true },
  });

  // The provider.
  await page.getByRole('button', { name: 'Add provider' }).click();
  const provider = page.getByRole('dialog', { name: 'Add a provider' });
  await provider.getByRole('combobox', { name: 'Provider', exact: true }).click();
  await page.getByRole('option', { name: 'OpenSubtitles.com', exact: true }).click();
  await provider.getByLabel(/^API key/).fill(ACCOUNT.apiKey);
  await provider.getByLabel(/^Username/).fill(ACCOUNT.username);
  await provider.getByLabel(/^Password/).fill(ACCOUNT.password);
  await provider.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(provider).toBeHidden();
  await expect(page.getByRole('table', { name: 'Providers' }).getByRole('cell', { name: 'OpenSubtitles.com', exact: true })).toBeVisible();
  await expect(noProvider).toHaveCount(0);

  // The movie downloads, and its subtitle comes right after the import.
  await page.goto(URL_BASE);
  await addFromSearch(page, 'Movie Name', 'Movie Name (2019)');
  const hash = hashOf(MOVIE_RELEASE);
  await expect.poll(() => stack.qbit.torrents.has(hash), { timeout: 30_000 }).toBe(true);
  stack.complete(MOVIE_RELEASE, { [`${MOVIE_RELEASE}.mkv`]: VIDEO });
  const file = join(stack.folders.movies, 'Movie Name (2019)', 'Movie Name (2019).es.srt');
  // The poll reads the client every 10 seconds.
  await expect.poll(() => existsSync(file), { timeout: 90_000 }).toBe(true);
  await expect.poll(() => readFileSync(file, 'utf8')).toBe(SPANISH);

  // The title page. The language profile is in the menu More actions, and it is not in the header.
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  // The badge names the subtitles that the title has, so the missing English one does not show.
  const badge = page.getByText('Spanish', { exact: true });
  await expect(badge).toBeVisible();
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem').last()).toHaveText('Subtitles');
  await menu.getByRole('menuitem', { name: 'Subtitles', exact: true }).click();
  const profileDialog = page.getByRole('dialog', { name: 'Subtitles', exact: true });
  const choice = profileDialog.getByRole('combobox', { name: 'Language profile' });
  await expect(choice).toContainText('Default');

  // An error shows in an alert in the dialog, and the choice stays.
  const titleUrl = (url: URL) => url.pathname === '/api/library/movie:2';
  await page.route(titleUrl, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'failed' }) }) : route.fallback()));
  await choice.click();
  await page.getByRole('option', { name: 'Spanish and English', exact: true }).click();
  await expect(profileDialog.getByRole('alert')).toBeVisible();
  await expect(choice).toContainText('Default');
  await page.unroute(titleUrl);

  // A change saves the profile with PATCH, and Default saves null. The title loads again after each one.
  const [{ id }] = (await stack.call('GET', '/subtitles')).body.profiles;
  const changes: [string, string | null][] = [['Spanish and English', id], ['Default', null]];
  for (const [name, languageProfile] of changes) {
    const sent = page.waitForRequest((request) => request.method() === 'PATCH' && titleUrl(new URL(request.url())));
    await choice.click();
    await page.getByRole('option', { name, exact: true }).click();
    expect((await sent).postDataJSON()).toEqual({ languageProfile });
    await expect(choice).toContainText(name);
    await expect.poll(async () => (await stack.call('GET', '/library/movie:2')).body.title.languageProfile).toBe(languageProfile);
  }
  await profileDialog.getByText('Close', { exact: true }).click();
  await expect(profileDialog).toBeHidden();
  await expect(page.getByRole('combobox', { name: 'Language profile' })).toHaveCount(0);

  // The tab Subtitles of the downloaded file lists the subtitles that exist, so it has no row for English.
  await page.getByRole('button', { name: /^Show details of / }).click();
  const fileDialog = page.getByRole('dialog', { name: 'Downloaded file 1080p', exact: true });
  await fileDialog.getByRole('tab', { name: 'Subtitles', exact: true }).click();
  const table = fileDialog.getByRole('tabpanel', { name: 'Subtitles' }).getByRole('table', { name: 'Subtitles' });
  await expect(table.getByRole('columnheader')).toHaveText(['Language', 'Source']);
  await expect(table.getByRole('cell')).toHaveText(['🇪🇸 Spanish', 'OpenSubtitles.com']);
  await page.keyboard.press('Escape');
  await expect(fileDialog).toBeHidden();

  // The subtitle badge is a button that opens the same dialog on the tab Subtitles.
  await page.getByRole('button', { name: 'Spanish', exact: true }).click();
  const badgeDialog = page.getByRole('dialog', { name: /^Downloaded file / });
  await expect(badgeDialog.getByRole('tab', { name: 'Subtitles', exact: true, selected: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(badgeDialog).toBeHidden();

  // Without its last item, each list is empty again. The server keeps a default profile, so the default goes first.
  await stack.call('PATCH', '/settings', { subtitles: { defaultProfiles: { movie: null } } });
  await page.goto(`${URL_BASE}/settings#subtitles`);
  for (const name of ['Spanish and English', 'OpenSubtitles.com']) {
    await page.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog', { name: `Delete ${name}?` }).getByRole('button', { name: 'Delete' }).click();
  }
  await expect(noProfile).toBeVisible();
  await expect(noProvider).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add profile' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add provider' })).toBeVisible();

  // With no language profile, the menu More actions of the title has no item Subtitles.
  const loaded = page.waitForResponse((response) => response.url() === `${URL_BASE}/api/subtitles`);
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  await loaded;
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await expect(menu.getByRole('menuitem', { name: 'Attach download', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Subtitles', exact: true })).toHaveCount(0);
});

test('Search subtitle in the menu More actions needs a file and a language profile, and it queues the search', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const setDefault = (movie: string | null) => call('PATCH', '/settings', { subtitles: { defaultProfiles: { movie } } });
  const openMenu = async () => {
    await page.goto(`${URL_BASE}/catalog/movie/900001`);
    await page.getByRole('button', { name: 'More actions', exact: true }).click();
    return page.getByRole('menu').getByRole('menuitem', { name: 'Search subtitle', exact: true });
  };

  // A movie of its own, so this test does not need the test above.
  const profileId: string = (await call('POST', '/subtitles/profiles', { name: 'Search', languages: ['es'] })).profile.id;
  await setDefault(profileId);
  await call('POST', '/library', { mediaType: 'movie', tmdbId: 900001, add: 'paused' });

  // No downloaded file.
  await expect(await openMenu()).toBeDisabled();

  const folder = 'Bench Movie Alpha (2019)';
  mkdirSync(join(stack.folders.movies, folder));
  writeFileSync(join(stack.folders.movies, folder, `${folder}.mkv`), VIDEO);
  const root = (await call('GET', '/roots')).roots.find((item: { mediaType: string }) => item.mediaType === 'movie');
  await call('POST', '/library/folders/adopt', { rootId: root.id, folder, tmdbId: 900001 });
  await expect.poll(async () => (await call('GET', '/library/movie:900001')).title.availability).toBe('available');

  // No language profile, neither on the title nor as the default.
  await setDefault(null);
  await expect(await openMenu()).toBeDisabled();

  // The default profile is enough.
  await setDefault(profileId);
  await expect(await openMenu()).toBeEnabled();

  // The profile of the title is enough too.
  await setDefault(null);
  await call('PATCH', '/library/movie:900001', { languageProfile: profileId });
  const item = await openMenu();
  await expect(item).toBeEnabled();
  await expect(page.getByRole('menuitem').nth(0)).toHaveText('Upgrade');
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Search subtitle');

  const sent = page.waitForResponse((response) => response.url() === `${URL_BASE}/api/library/movie:900001/subtitles` && response.request().method() === 'POST');
  await item.click();
  const response = await sent;
  expect(response.status()).toBe(202);
  expect(await response.json()).toEqual({ targets: 1 });
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Added to the queue')).toBeVisible();
});

// The provider, and a profile with these languages. With no sync tool, only a hash match counts, and the test does not
// use the sync tools of this computer.
async function searchProfile(name: string, languages: string[]): Promise<string> {
  await call('PUT', '/subtitles/providers/opensubtitlescom', { api_key: ACCOUNT.apiKey, username: ACCOUNT.username, password: ACCOUNT.password });
  await call('PATCH', '/settings', { subtitles: { sync: 'none' } });
  return (await call('POST', '/subtitles/profiles', { name, languages })).profile.id;
}

// A title in the library that takes a folder with these videos.
async function adopt(mediaType: 'movie' | 'tv', tmdbId: number, folder: string, files: string[]) {
  await call('POST', '/library', { mediaType, tmdbId, add: 'paused' });
  for (const file of files) {
    const path = join(mediaType === 'movie' ? stack.folders.movies : stack.folders.tv, folder, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, VIDEO);
  }
  const root = (await call('GET', '/roots')).roots.find((item: { mediaType: string }) => item.mediaType === mediaType);
  await call('POST', '/library/folders/adopt', { rootId: root.id, folder, tmdbId });
}

const queueRow = (page: Page, name: string) => page.getByRole('table', { name: 'Queue' }).getByRole('row').filter({ hasText: name });

test('a subtitle search is a row of the Queue, which ends in Not found, or leaves when the subtitle is found', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  // The fake provider has a Spanish subtitle only.
  const french = await searchProfile('Queue French', ['fr']);
  const folder = 'Bench Movie Bravo (2019)';
  await adopt('movie', 900002, folder, [`${folder}.mkv`]);
  await expect.poll(async () => (await call('GET', '/library/movie:900002')).title.availability).toBe('available');
  await call('PATCH', '/library/movie:900002', { languageProfile: french });

  await page.goto(`${URL_BASE}/catalog/movie/900002`);
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Search subtitle', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Added to the queue')).toBeVisible();

  await page.goto(`${URL_BASE}/activity`);
  const row = queueRow(page, 'Bench Movie Bravo');
  await expect(row).toContainText('Subtitles');
  await expect(row).toContainText('Not found');

  // The search found no subtitle, so the title has no subtitle badge: a missing language does not show.
  await page.goto(`${URL_BASE}/catalog/movie/900002`);
  await expect(page.getByRole('button', { name: 'More actions', exact: true })).toBeVisible();
  await expect(page.getByText('French', { exact: true })).toHaveCount(0);
  await expect(page.locator('svg.lucide-captions')).toHaveCount(0);
  await page.goto(`${URL_BASE}/activity`);

  // The inspector has the title as a link, the same badge, and the status with its hint. The row has no menu.
  await row.getByRole('button', { name: 'Inspect Bench Movie Bravo (2019)' }).click();
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: /Bench Movie Bravo/ })).toHaveAttribute('href', /\/catalog\/movie\/900002$/);
  // Other tests can leave rows. Each subtitle row has the badge, and the inspector has one more.
  const badges = (scope: Locator) => scope.getByText('Subtitles', { exact: true });
  await expect(badges(main)).toHaveCount((await badges(page.getByRole('table', { name: 'Queue' })).count()) + 1);
  await expect(main.getByRole('button', { name: 'About the status Not found' }).last()).toHaveAccessibleDescription('The providers returned no subtitle. The search runs again later.');
  await expect(main.getByRole('button', { name: /^Actions for Bench Movie Bravo/ })).toHaveCount(0);

  // With a language that the provider has, the next search finds the subtitle, and the row leaves with no reload.
  await call('PATCH', '/library/movie:900002', { languageProfile: await searchProfile('Queue Spanish', ['es']) });
  await call('POST', '/library/movie:900002/subtitles');
  await expect(row).toHaveCount(0);
  expect(existsSync(join(stack.folders.movies, folder, `${folder}.es.srt`))).toBe(true);
});

test('the inspector of a series in the Queue lists the episodes of its subtitle search', async ({ page, context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
  const french = await searchProfile('Queue series', ['fr']);
  await adopt('tv', 1, 'Show Name (2020)', [1, 2].map((number) => `Season 01/Show Name - S01E0${number} - Episode ${number}.mkv`));
  await expect.poll(async () => (await call('GET', '/library/tv:1/episodes?season=1')).episodes.filter((episode: { hasFile: boolean }) => episode.hasFile).length).toBe(2);
  await call('PATCH', '/library/tv:1', { languageProfile: french });
  expect(await call('POST', '/library/tv:1/subtitles')).toEqual({ targets: 2 });

  await page.goto(`${URL_BASE}/activity`);
  const row = queueRow(page, 'Show Name');
  await expect(row).toContainText('Season 1');
  await expect(row).toContainText('Subtitles');
  await expect(row).toContainText('Not found');

  await row.getByRole('button', { name: 'Inspect Show Name (2020) Season 1' }).click();
  for (const label of ['Show Name S01E01', 'Show Name S01E02']) await expect(page.getByRole('main').getByText(label, { exact: true })).toBeVisible();
});

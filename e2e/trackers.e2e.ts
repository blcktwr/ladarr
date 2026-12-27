import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';
import { hashOf } from '../packages/server/tests/helpers/test-pipeline.ts';
import type { Data, Ratio, RatioHold, RatioRule, RatioTotal } from '../packages/server/src/types.ts';

// The page Trackers. Each test has its own server, with one client.
test.setTimeout(120_000);

const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const PASSKEY = '0123456789abcdef0123456789abcdef';

let stack: Stack;
test.beforeEach(async ({ context }) => {
  stack = await startStack();
  const cookie = await stack.createOwner();
  await configure(stack);
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    writeFileSync(info.outputPath('server.log'), stack.logs());
    await info.attach('server-log', { path: info.outputPath('server.log') });
  }
  await stack.stop();
});

// --- Data --------------------------------------------------------------------------------------

// `up` and `down` are in GiB.
type Torrent = { name: string; domain: string; up?: number; down?: number; progress?: number; tags?: string; limit?: number };

// A rule of one domain. `kestrel.example` gives the ID `kestrel` and the name `Kestrel`.
function rule(domain: string, change: Partial<RatioRule> = {}): RatioRule {
  const id = domain.split('.')[0]!;
  return { id, name: id[0]!.toUpperCase() + id.slice(1), domains: [domain], holdBelow: 1, releaseAbove: 1.2, byBuffer: false, action: 'throttle', enabled: true, state: 'ok', ...change };
}

const total = (domain: string, up: number, down: number, past: RatioTotal['past'] = []): RatioTotal =>
  ({ domains: [domain], addedOn: 1000, removed: false, uploaded: Math.round(up * GIB), downloaded: Math.round(down * GIB), free: 0, base: { uploaded: 0, downloaded: 0 }, past });

// Puts torrents in the fake client, and their totals and the other ratio data in db.json. Then waits for the first read.
async function seed(torrents: Torrent[], change: (ratio: Ratio, clientId: string) => void = () => {}, { clientDown = false } = {}) {
  const clientId = (await stack.call('GET', '/clients')).body.clients[0].id as string;
  let syncs = 0;
  await stack.editData((data) => {
    for (const { name, domain, up = 0, down = 0, progress = 1, tags = '', limit = -1 } of torrents) {
      const hash = hashOf(name);
      const counted = total(domain, up, down);
      stack.qbit.torrents.set(hash, { hash, name, size: GIB, progress, state: progress >= 1 ? 'uploading' : 'downloading', category: '', tags, save_path: '/downloads', content_path: `/downloads/${name}`, dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: counted.addedOn, uploaded: counted.uploaded, downloaded: counted.downloaded, dl_limit: limit });
      stack.qbit.trackers.set(hash, [{ url: `https://${domain}/announce`, status: 2, tier: 0, num_peers: 0, num_seeds: 0, num_leeches: 0, num_downloaded: 0, msg: '' }]);
      data.ratio.totals[`${clientId}:${hash}`] = counted;
    }
    change(data.ratio, clientId);
    stack.qbit.control.down = clientDown;
    syncs = stack.qbit.syncs.length;
  });
  // The second read starts after the ratio has the first one.
  if (!clientDown) await expect.poll(() => stack.qbit.syncs.length).toBeGreaterThanOrEqual(syncs + 2);
}

// One tracker for each state, and a rule with no torrents.
const allStates = (change: (ratio: Ratio) => void = () => {}) =>
  seed(
    [
      { name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 },
      { name: 'Night.Movie', domain: 'kestrel.example', progress: 0.4 },
      { name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 },
      { name: 'Seed.Three', domain: 'osprey.example', up: 1.01, down: 1 },
      { name: 'Seed.Four', domain: 'merlin.example', up: 2, down: 1 },
      { name: 'Seed.Five', domain: 'falcon.example', up: 2, down: 1 },
      { name: 'Seed.Six', domain: 'wren.example', up: 3, down: 2 },
      { name: 'Seed.Seven', domain: 'robin.example', down: 1 },
      { name: 'Seed.Eight', domain: 'lark.example', up: 1 },
    ],
    (ratio) => {
      ratio.rules = [
        rule('kestrel.example', { state: 'held' }),
        rule('heron.example'),
        rule('osprey.example'),
        rule('merlin.example', { enabled: false }),
        rule('falcon.example'),
        rule('dodo.example'),
      ];
      ratio.trackers['falcon.example'] = { purchases: [], freeleech: { from: Date.now() - HOUR, until: Date.now() + 24 * HOUR } };
      change(ratio);
    },
  );

const dbText = () => readFileSync(join(stack.folders.config, 'db.json'), 'utf8');
const saved = () => (JSON.parse(dbText()) as Data).ratio;
const savedRule = (id: string) => saved().rules.find((item) => item.id === id);

// --- Page --------------------------------------------------------------------------------------

const trackersTable = (page: Page) => page.getByRole('table', { name: 'Trackers', exact: true });
const downloadsTable = (page: Page) => page.getByRole('table', { name: 'Downloads', exact: true });
const rowOf = (page: Page, domain: string) => trackersTable(page).getByRole('row').filter({ hasText: domain });
const downloadOf = (page: Page, name: string) => downloadsTable(page).getByRole('row').filter({ hasText: name });
const testMode = (page: Page) => page.getByRole('switch', { name: 'Test mode' });
const history = (page: Page) => page.getByRole('region', { name: 'History of a deleted client' });

async function open(page: Page) {
  await page.goto(`${URL_BASE}/trackers`);
  await expect(trackersTable(page)).toBeVisible();
}

// The cell of a tracker under a column.
async function cellOf(page: Page, domain: string, column: string) {
  const headers = trackersTable(page).getByRole('columnheader');
  await expect(headers.filter({ hasText: column })).toHaveCount(1);
  const index = (await headers.allTextContents()).findIndex((text) => text.trim() === column);
  return rowOf(page, domain).getByRole('cell').nth(index);
}

const actions = (page: Page, domain: string) => page.getByRole('button', { name: `Actions for ${domain}`, exact: true });

async function choose(page: Page, domain: string, item: string) {
  await actions(page, domain).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem')).toHaveCount(0);
}

// --- Tests -------------------------------------------------------------------------------------

test('the menu opens Trackers, with test mode on and Add rule when the table is empty', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery`);
  const link = page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Trackers', exact: true });
  await link.click();
  await expect(page).toHaveURL(`${URL_BASE}/trackers`);
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(testMode(page)).toBeChecked();
  await expect(page.getByRole('tab')).toHaveText(['Trackers', 'Downloads']);
  await expect(page.getByRole('tab', { name: 'Trackers' })).toHaveAttribute('aria-selected', 'true');
  await expect(trackersTable(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add rule', exact: true })).toBeVisible();
  await expect(history(page)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Downloads' }).click();
  await expect(downloadsTable(page)).toBeVisible();
});

test('the tab Trackers shows the state, ratio, downloads, and buffer of each tracker', async ({ page }) => {
  await allStates();
  await open(page);
  const expected = [
    ['kestrel.example', 'Held', '0.25', '2 torrents'],
    ['heron.example', 'OK', '3.00', '1 torrent'],
    ['osprey.example', 'Near the limit', '1.01', '1 torrent'],
    ['merlin.example', 'Paused', '2.00', '1 torrent'],
    ['falcon.example', 'Freeleech', '2.00', '1 torrent'],
    ['wren.example', 'No rule', '1.50', '1 torrent'],
    ['robin.example', 'No rule', '0.00', '1 torrent'],
    ['lark.example', 'No rule', 'No limit', '1 torrent'],
  ] as const;
  for (const [domain, state, ratio, torrents] of expected) {
    await expect(rowOf(page, domain).getByText(state, { exact: true })).toBeVisible();
    await expect(rowOf(page, domain)).toContainText(torrents);
    await expect(await cellOf(page, domain, 'Ratio')).toHaveText(ratio);
  }
  // A rule with no torrents has a row too.
  await expect(rowOf(page, 'dodo.example')).toBeVisible();

  // Heron can have 3 GiB of downloads before a hold, and has 1 GiB.
  await expect(await cellOf(page, 'heron.example', 'Downloaded')).toContainText('1.0 GiB');
  await expect(await cellOf(page, 'heron.example', 'Downloaded')).toContainText('3.0 GiB');
  await expect(rowOf(page, 'heron.example').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '33');
  await expect(await cellOf(page, 'heron.example', 'Buffer')).toContainText('2.0 GiB');
  // Kestrel is held: it must upload 3.8 GiB (1.2 × 4 GiB - 1 GiB) before a release.
  await expect(await cellOf(page, 'kestrel.example', 'Downloaded')).toContainText('4.0 GiB');
  await expect(rowOf(page, 'kestrel.example').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
  await expect(await cellOf(page, 'kestrel.example', 'Buffer')).toContainText('3.8 GiB');

  await actions(page, 'heron.example').click();
  await expect(page.getByRole('menuitem')).toHaveText(['Edit rule', 'Change quota', 'Pause rule', 'Delete rule']);
  await closeMenu(page);
  await actions(page, 'wren.example').click();
  await expect(page.getByRole('menuitem')).toHaveText(['Add rule', 'Change quota']);
  await closeMenu(page);

  const search = page.getByRole('searchbox', { name: 'Search trackers' });
  await search.fill('heron');
  await expect(rowOf(page, 'kestrel.example')).toHaveCount(0);
  await expect(rowOf(page, 'heron.example')).toBeVisible();
  await search.fill('');
  await expect(rowOf(page, 'kestrel.example')).toBeVisible();

  // The page follows the reads of the client, with no reload.
  stack.qbit.torrents.get(hashOf('Seed.Two'))!.uploaded = 5 * GIB;
  await expect(await cellOf(page, 'heron.example', 'Ratio')).toHaveText('5.00', { timeout: 30_000 });
});

test('a rule shows No data while no client answered', async ({ page }) => {
  await seed([], (ratio) => (ratio.rules = [rule('dodo.example')]), { clientDown: true });
  await open(page);
  await expect(await cellOf(page, 'dodo.example', 'Ratio')).toHaveText('No data');

  await stack.call('PATCH', '/settings', { language: 'es' });
  await page.reload();
  await expect(await cellOf(page, 'dodo.example', 'Ratio')).toHaveText('Sin datos');
});

test('the row menu pauses, resumes, and deletes a rule', async ({ page }) => {
  await seed([{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }], (ratio) => (ratio.rules = [rule('heron.example'), rule('dodo.example')]));
  await open(page);
  const heron = rowOf(page, 'heron.example');

  await choose(page, 'heron.example', 'Pause rule');
  await expect(heron.getByText('Paused', { exact: true })).toBeVisible();
  await expect.poll(() => savedRule('heron')?.enabled).toBe(false);
  await choose(page, 'heron.example', 'Resume rule');
  await expect(heron.getByText('OK', { exact: true })).toBeVisible();
  await expect.poll(() => savedRule('heron')?.enabled).toBe(true);

  const confirm = page.getByRole('alertdialog');
  await choose(page, 'heron.example', 'Delete rule');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(saved().rules).toHaveLength(2);
  await choose(page, 'heron.example', 'Delete rule');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(heron.getByText('No rule', { exact: true })).toBeVisible();

  // With no rule and no torrents, there is no row.
  await choose(page, 'dodo.example', 'Delete rule');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(rowOf(page, 'dodo.example')).toHaveCount(0);
  await expect.poll(() => saved().rules).toEqual([]);
});

test('the rule modal adds a rule from an announce address, and refuses an overlap', async ({ page }) => {
  await seed([{ name: 'Seed.Six', domain: 'wren.example', up: 3, down: 2 }], (ratio) => (ratio.rules = [rule('heron.example')]));
  await open(page);
  await page.getByRole('button', { name: 'Add rule', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add rule' });

  // A field shows its error after the user leaves it.
  const name = dialog.getByRole('textbox', { name: /^Name/ });
  await expect(name).not.toHaveAttribute('aria-invalid', 'true');
  await name.click();
  await page.keyboard.press('Tab');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await name.fill('Wren');
  await dialog.getByLabel(/^Hold below/).fill('2');
  await dialog.getByLabel(/^Release above/).fill('2.5');
  await dialog.getByRole('combobox', { name: 'Action', exact: true }).click();
  await page.getByRole('option', { name: 'Stop', exact: true }).click();

  // A subdomain of a domain of a different rule shows its error when the user adds it.
  const domains = dialog.getByRole('combobox', { name: 'Domains', exact: true });
  await domains.fill('sub.heron.example');
  await domains.press('Enter');
  await expect(domains).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Tab');
  await dialog.getByRole('button', { name: 'Save' }).click({ force: true });
  await dialog.getByRole('button', { name: 'Delete sub.heron.example' }).click();

  // The dialog takes the focus back one frame after the chip goes. A click waits for frames, so the typed text stays.
  await domains.click();
  await domains.fill(`https://wren.example/announce/${PASSKEY}`);
  await domains.press('Enter');
  await page.keyboard.press('Tab');
  await expect(dialog).toContainText('1 torrent');
  await expect(dialog).toContainText('1.50');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => saved().rules.find((item) => item.name === 'Wren')).toMatchObject({ domains: ['wren.example'], holdBelow: 2, releaseAbove: 2.5, byBuffer: false, action: 'stop', enabled: true, state: 'held' });
  // The overlap saved nothing.
  expect(saved().rules).toHaveLength(2);
  expect(dbText()).not.toContain(PASSKEY);
  await expect(rowOf(page, 'wren.example').getByText('Held', { exact: true })).toBeVisible();
});

test('the rule modal edits a rule, and Add rule of a row starts with its domain', async ({ page }) => {
  await seed(
    [{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }, { name: 'Seed.Eight', domain: 'lark.example', up: 1 }],
    (ratio) => (ratio.rules = [rule('heron.example')]),
  );
  await open(page);
  await choose(page, 'heron.example', 'Edit rule');
  const edit = page.getByRole('dialog', { name: 'Edit rule' });
  await expect(edit.getByRole('textbox', { name: /^Name/ })).toHaveValue('Heron');
  await expect(edit.getByLabel(/^Hold below/)).toHaveValue(/^1([.,]0+)?$/);
  await expect(edit.getByLabel(/^Release above/)).toHaveValue(/^1[.,]20*$/);
  await expect(edit.getByRole('button', { name: 'Delete heron.example' })).toBeVisible();
  await expect(edit.getByRole('combobox', { name: 'Action', exact: true })).toHaveText('Throttle');
  const buffer = edit.getByRole('switch', { name: 'Download based on buffer' });
  await expect(buffer).not.toBeChecked();
  await buffer.click();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  // The two ratios stay saved under the buffer.
  await expect.poll(() => savedRule('heron')).toMatchObject({ name: 'Heron', domains: ['heron.example'], byBuffer: true, holdBelow: 1, releaseAbove: 1.2 });

  await choose(page, 'lark.example', 'Add rule');
  const add = page.getByRole('dialog', { name: 'Add rule' });
  await expect(add.getByRole('button', { name: 'Delete lark.example' })).toBeVisible();
  await add.getByRole('button', { name: 'Close' }).click();
  await expect(add).toBeHidden();
  expect(saved().rules).toHaveLength(1);
});

test('the quota modal adds and deletes purchases at Save only, and shows the ratio after Save', async ({ page }) => {
  await seed([{ name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 }], (ratio) => (ratio.rules = [rule('kestrel.example', { state: 'held' })]));
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Change quota' });
  const add = dialog.getByRole('button', { name: 'Add', exact: true });
  const upload = dialog.getByLabel('Upload (GiB)');
  const save = dialog.getByRole('button', { name: 'Save' });
  const purchases = dialog.getByRole('table', { name: 'Purchases' }).locator('tbody tr');
  const purchased = () => saved().trackers['kestrel.example']?.purchases ?? [];
  const bytes = () => purchased().map((item) => item.bytes).sort((a, b) => a - b);
  const reopen = () => choose(page, 'kestrel.example', 'Change quota');
  const ratioIs = async (ratio: string) => expect(await cellOf(page, 'kestrel.example', 'Ratio')).toHaveText(ratio);
  const saveAndClose = async () => {
    await save.click();
    await expect(dialog).toBeHidden();
  };

  // Nothing changes before Save.
  await reopen();
  await expect(dialog).toContainText('0.25');
  await add.click();
  await upload.fill('3');
  await expect(dialog).toContainText('1.00');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await reopen();
  await expect(dialog).toContainText('0.25');
  await expect(upload).toHaveCount(0);
  expect(bytes()).toEqual([]);

  await add.click();
  await upload.fill('3');
  await saveAndClose();
  await expect.poll(bytes).toEqual([3 * GIB]);
  expect(purchased()[0]).toMatchObject({ id: expect.any(String), at: expect.any(Number) });
  await ratioIs('1.00');

  await reopen();
  await expect(purchases.filter({ hasText: '3.0 GiB' })).toHaveCount(1);
  await expect(dialog).toContainText('1.00');
  // The total of the purchases cannot be less than zero.
  await add.click();
  await upload.fill('-4');
  await save.click({ force: true });
  // A save that the page sends by mistake needs a moment to arrive.
  await page.waitForTimeout(1000);
  await expect(dialog).toBeVisible();
  expect(bytes()).toEqual([3 * GIB]);
  // A negative purchase corrects an error.
  await upload.fill('-1');
  await expect(dialog).toContainText('0.75');
  await saveAndClose();
  await expect.poll(bytes).toEqual([-GIB, 3 * GIB]);
  await ratioIs('0.75');

  await reopen();
  await purchases.filter({ hasNotText: '3.0 GiB' }).getByRole('button', { name: 'Delete purchase' }).click();
  await expect(dialog).toContainText('1.00');
  expect(bytes()).toHaveLength(2);
  await saveAndClose();
  await expect.poll(bytes).toEqual([3 * GIB]);
  await ratioIs('1.00');
});

test('the quota modal starts and ends a freeleech', async ({ page }) => {
  await seed([{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }], (ratio) => (ratio.rules = [rule('heron.example')]));
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Change quota' });
  const freeleech = dialog.getByRole('switch', { name: 'Freeleech' });
  const heron = rowOf(page, 'heron.example');
  const window = () => saved().trackers['heron.example']?.freeleech ?? null;

  await choose(page, 'heron.example', 'Change quota');
  await expect(freeleech).not.toBeChecked();
  await freeleech.click();
  await dialog.getByLabel('Hours').fill('2');
  expect(window()).toBeNull();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(heron.getByText('Freeleech', { exact: true })).toBeVisible();
  await expect.poll(window).not.toBeNull();
  expect(window()!.until - Date.now()).toBeGreaterThan(1.9 * HOUR);
  expect(window()!.until - Date.now()).toBeLessThanOrEqual(2 * HOUR);

  await choose(page, 'heron.example', 'Change quota');
  await expect(freeleech).toBeChecked();
  await freeleech.click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(heron.getByText('OK', { exact: true })).toBeVisible();
  await expect.poll(window).toBeNull();
});

test('the tab Downloads shows a hold of test mode, and the real hold after test mode goes off', async ({ page }) => {
  await seed(
    [{ name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 }, { name: 'Night.Movie', domain: 'kestrel.example', progress: 0.4 }],
    (ratio) => (ratio.rules = [rule('kestrel.example', { state: 'held' })]),
  );
  const night = () => stack.qbit.torrents.get(hashOf('Night.Movie'))!;
  await open(page);
  await page.getByRole('tab', { name: 'Downloads' }).click();
  const row = downloadOf(page, 'Night.Movie');
  await expect(row.getByText('In test', { exact: true })).toBeVisible();
  // The tracker, as its domain or as the name of its rule.
  await expect(row).toContainText(/kestrel/i);
  await expect(row.getByText('40%').or(row.locator('[aria-valuenow="40"]')).first()).toBeVisible();
  await expect(downloadOf(page, 'Seed.One')).toHaveCount(0);
  expect(night()).toMatchObject({ dl_limit: -1, tags: '' });

  await testMode(page).click();
  await expect(testMode(page)).not.toBeChecked();
  await expect.poll(() => saved().testMode).toBe(false);
  await expect.poll(() => night().dl_limit).toBe(1024);
  await expect.poll(() => night().tags).toContain('ladarr-hold');
  await expect(row.getByText('Held', { exact: true })).toBeVisible({ timeout: 30_000 });
});

test('the tab Downloads shows the recovered holds and the holds of a client that is not available', async ({ page }) => {
  await seed(
    [
      { name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 },
      { name: 'Night.Movie', domain: 'kestrel.example', progress: 0.2, tags: 'ladarr-hold', limit: 1024 },
      { name: 'Day.Movie', domain: 'kestrel.example', progress: 0.6, tags: 'ladarr-hold', limit: 1024 },
    ],
    (ratio, clientId) => {
      const hold = (name: string, recovered = false): RatioHold => ({ ruleId: 'kestrel', name, action: 'throttle', dlLimit: -1, at: Date.now() - 60_000, userPaused: false, recovered });
      ratio.testMode = false;
      ratio.rules = [rule('kestrel.example', { state: 'held' })];
      ratio.held[`${clientId}:${hashOf('Night.Movie')}`] = hold('Night.Movie');
      ratio.held[`${clientId}:${hashOf('Day.Movie')}`] = hold('Day.Movie', true);
      ratio.held[`deleted-client:${hashOf('Gone.Movie')}`] = hold('Gone.Movie');
    },
  );
  await open(page);
  await expect(testMode(page)).not.toBeChecked();
  await page.getByRole('tab', { name: 'Downloads' }).click();
  await expect(downloadOf(page, 'Night.Movie').getByText('Held', { exact: true })).toBeVisible();
  await expect(downloadOf(page, 'Day.Movie').getByText('Recovered', { exact: true })).toBeVisible();
  await expect(downloadOf(page, 'Gone.Movie').getByText('Client not available', { exact: true })).toBeVisible();

  await stack.call('PATCH', '/settings', { language: 'es' });
  await page.reload();
  await page.getByRole('tab', { name: 'Descargas' }).click();
  const downloads = page.getByRole('table', { name: 'Descargas' });
  await expect(downloads.getByText('Retenido', { exact: true })).toBeVisible();
  await expect(downloads.getByText('Recuperado', { exact: true })).toBeVisible();
  await expect(downloads.getByText('Cliente no disponible', { exact: true })).toBeVisible();
});

test('the history of a deleted client moves to the new client', async ({ page }) => {
  // The user added the same qBittorrent again, so the same torrent counts two times.
  await seed([{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }], (ratio) => {
    ratio.rules = [rule('heron.example')];
    ratio.totals[`deleted-client:${hashOf('Seed.Two')}`] = total('heron.example', 3, 1, [{ domains: ['heron.example'], uploaded: GIB, downloaded: 2 * GIB }]);
  });
  await open(page);
  // (3 + 3 + 1) / (1 + 1 + 2)
  await expect(await cellOf(page, 'heron.example', 'Ratio')).toHaveText('1.75');

  await history(page).getByRole('combobox', { name: 'New client', exact: true }).click();
  await page.getByRole('option', { name: 'qBittorrent', exact: true }).click();
  await history(page).getByRole('button', { name: 'Move', exact: true }).click();
  await expect(history(page)).toHaveCount(0);
  // The new counters and the old past: (3 + 1) / (1 + 2).
  await expect(await cellOf(page, 'heron.example', 'Ratio')).toHaveText('1.33');
  await expect.poll(() => Object.keys(saved().totals).filter((key) => key.startsWith('deleted-client:'))).toEqual([]);
});

test('the page shows its texts in Spanish', async ({ page }) => {
  await allStates((ratio) => (ratio.totals[`deleted-client:${hashOf('Gone.Movie')}`] = total('gone.example', 1, 1)));
  expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
  await open(page);
  await expect(page.getByRole('link', { name: 'Trackers', exact: true })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Modo de prueba' })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveText(['Trackers', 'Descargas']);
  await expect(page.getByRole('searchbox', { name: 'Buscar trackers' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Agregar regla', exact: true })).toBeVisible();
  for (const column of ['Ratio', 'Descargado']) await expect(trackersTable(page).getByRole('columnheader', { name: column, exact: true })).toBeVisible();
  const states = { kestrel: 'Retenido', heron: 'OK', osprey: 'Cerca del límite', merlin: 'En pausa', falcon: 'Freeleech', wren: 'Sin regla' };
  for (const [tracker, state] of Object.entries(states)) await expect(rowOf(page, `${tracker}.example`).getByText(state, { exact: true })).toBeVisible();
  await expect(rowOf(page, 'lark.example').getByText('Sin límite', { exact: true })).toBeVisible();

  const past = page.getByRole('region', { name: 'Historial de un cliente eliminado' });
  await expect(past.getByRole('combobox', { name: 'Cliente nuevo', exact: true })).toBeVisible();
  await expect(past.getByRole('button', { name: 'Mover', exact: true })).toBeVisible();

  const menu = (tracker: string) => page.getByRole('button', { name: `Acciones para ${tracker}.example`, exact: true });
  const items = page.getByRole('menuitem');
  await menu('merlin').click();
  await expect(items.filter({ hasText: 'Reanudar regla' })).toBeVisible();
  await closeMenu(page);
  await menu('wren').click();
  await expect(items).toHaveText(['Agregar regla', 'Cambiar cuota']);
  await items.filter({ hasText: 'Agregar regla' }).click();
  await expect(page.getByRole('dialog', { name: 'Agregar regla' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();

  await menu('heron').click();
  await expect(items).toHaveText(['Editar regla', 'Cambiar cuota', 'Pausar regla', 'Eliminar regla']);
  await items.filter({ hasText: 'Editar regla' }).click();
  const edit = page.getByRole('dialog', { name: 'Editar regla' });
  for (const label of [/^Nombre/, /^Retener por debajo de/, /^Liberar por encima de/]) await expect(edit.getByLabel(label)).toBeVisible();
  await expect(edit.getByRole('switch', { name: 'Descargar según el buffer' })).toBeVisible();
  await expect(edit.getByRole('combobox', { name: 'Dominios', exact: true })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Guardar' })).toBeVisible();
  await edit.getByRole('combobox', { name: 'Acción', exact: true }).click();
  await expect(page.getByRole('option')).toHaveText(['Limitar', 'Detener']);
  await page.keyboard.press('Escape');
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(edit).toBeHidden();

  await menu('heron').click();
  await items.filter({ hasText: 'Cambiar cuota' }).click();
  const quota = page.getByRole('dialog', { name: 'Cambiar cuota' });
  await expect(quota.getByRole('table', { name: 'Compras' })).toBeVisible();
  await quota.getByRole('button', { name: 'Agregar', exact: true }).click();
  await expect(quota.getByLabel('Subida (GiB)')).toBeVisible();
  await expect(quota.getByRole('button', { name: 'Eliminar compra' })).toBeVisible();
  await quota.getByRole('switch', { name: 'Freeleech' }).click();
  await expect(quota.getByLabel('Horas')).toBeVisible();
  await expect(quota.getByRole('button', { name: 'Guardar' })).toBeVisible();
  await quota.getByRole('button', { name: 'Close' }).click();
  await expect(quota).toBeHidden();

  await page.getByRole('tab', { name: 'Descargas' }).click();
  await expect(page.getByRole('table', { name: 'Descargas' }).getByRole('row').filter({ hasText: 'Night.Movie' }).getByText('En prueba', { exact: true })).toBeVisible();
});

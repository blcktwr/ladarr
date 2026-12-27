import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';
import { hashOf } from '../packages/server/tests/helpers/test-pipeline.ts';
import type { Data, Ratio, RatioRule, RatioTotal } from '../packages/server/src/types.ts';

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

// A rule of one domain. `kestrel.example` gives the ID `kestrel`.
function rule(domain: string, change: Partial<RatioRule> = {}): RatioRule {
  const id = domain.split('.')[0]!;
  return { id, domains: [domain], holdBelow: 1, releaseAbove: 1.2, byBuffer: false, action: 'throttle', enabled: true, state: 'ok', ...change };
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
const rulesTable = (page: Page) => page.getByRole('table', { name: 'Rules', exact: true });
const rowOf = (page: Page, domain: string) => trackersTable(page).getByRole('row').filter({ hasText: domain });
const ruleRows = (page: Page) => rulesTable(page).locator('tbody tr');
const ruleRow = (page: Page, domain: string) => ruleRows(page).filter({ hasText: domain });
// The cells of all rows under one column, from 1.
const ruleColumn = (page: Page, column: number) => ruleRows(page).locator(`td:nth-child(${column})`);
const history = (page: Page) => page.getByRole('region', { name: 'History of a deleted client' });
// An empty view: one block with an icon, a title, and one line, and no control.
const emptyView = (page: Page, title: string, line: string) =>
  page
    .locator('*')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByText(line, { exact: true }) })
    .filter({ has: page.locator('svg') })
    .filter({ hasNot: page.locator('button, input, table') })
    .last();

async function open(page: Page) {
  await page.goto(`${URL_BASE}/trackers`);
  await expect(trackersTable(page)).toBeVisible();
}

// The tab Trackers can have no table, and so can the tab Rules.
async function openRules(page: Page) {
  await page.goto(`${URL_BASE}/trackers`);
  await page.getByRole('tab', { name: 'Rules' }).click();
  await expect(page.getByRole('button', { name: 'Add rule', exact: true })).toBeEnabled();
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

test('the menu opens Ratio, with Add rule on the tab Rules only, and no switch there', async ({ page }) => {
  await page.goto(`${URL_BASE}/discovery`);
  const link = page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Ratio', exact: true });
  await link.click();
  await expect(page).toHaveURL(`${URL_BASE}/trackers`);
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('tab')).toHaveText(['Trackers', 'Rules']);
  await expect(page.getByRole('tab', { name: 'Trackers' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('No trackers yet', { exact: true })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  const addRule = page.getByRole('button', { name: 'Add rule', exact: true });
  await expect(addRule).toHaveCount(0);
  await expect(history(page)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Rules' }).click();
  await expect(page.getByText('No rules yet', { exact: true })).toBeVisible();
  await expect(addRule).toBeVisible();
  await expect(page.getByRole('switch')).toHaveCount(0);
});

test('the tab Trackers with no trackers says why, with no search and no table', async ({ page }) => {
  // A rule with no torrents is not a tracker.
  const rules = (ratio: Ratio) => (ratio.rules = [rule('dodo.example')]);
  const nothingElse = async () => {
    await expect(page.getByRole('table')).toHaveCount(0);
    // The navbar has its own search field, outside of the page.
    await expect(page.getByRole('main').getByRole('searchbox')).toHaveCount(0);
  };
  await seed([], rules);
  await page.goto(`${URL_BASE}/trackers`);
  await expect(emptyView(page, 'No trackers yet', 'qBittorrent has no torrents')).toBeVisible();
  await nothingElse();

  await seed([], rules, { clientDown: true });
  await page.reload();
  await expect(emptyView(page, 'No trackers yet', 'They show up once qBittorrent connects')).toBeVisible();
  await nothingElse();

  await stack.call('PATCH', '/settings', { language: 'es' });
  await page.reload();
  await expect(emptyView(page, 'Aún no hay trackers', 'Aparecen cuando qBittorrent se conecta')).toBeVisible();
  await seed([]);
  await page.reload();
  await expect(emptyView(page, 'Aún no hay trackers', 'qBittorrent no tiene torrents')).toBeVisible();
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
    ['wren.example', null, '1.50', '1 torrent'],
    ['robin.example', null, '0.00', '1 torrent'],
    ['lark.example', null, 'No limit', '1 torrent'],
  ] as const;
  for (const [domain, state, ratio, torrents] of expected) {
    // A tracker with no rule has no state and no limit.
    if (state) await expect(rowOf(page, domain).getByText(state, { exact: true })).toBeVisible();
    else await expect((await cellOf(page, domain, 'Buffer')).getByRole('img', { name: 'No limit' })).toBeVisible();
    await expect(rowOf(page, domain)).toContainText(torrents);
    await expect(await cellOf(page, domain, 'Ratio')).toHaveText(ratio);
  }
  // A rule with no torrents has no row.
  await expect(rowOf(page, 'dodo.example')).toHaveCount(0);
  await expect(trackersTable(page).locator('tbody tr')).toHaveCount(expected.length);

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
  await search.fill('nothing');
  await expect(emptyView(page, 'No matching trackers', 'Try another name')).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(search).toHaveValue('nothing');
  await search.fill('');
  await expect(rowOf(page, 'kestrel.example')).toBeVisible();

  // The page follows the reads of the client, with no reload.
  stack.qbit.torrents.get(hashOf('Seed.Two'))!.uploaded = 5 * GIB;
  await expect(await cellOf(page, 'heron.example', 'Ratio')).toHaveText('5.00', { timeout: 30_000 });

  // The rule with no torrents shows on the tab Rules.
  await page.getByRole('tab', { name: 'Rules' }).click();
  await expect(ruleRow(page, 'dodo.example')).toBeVisible();
});

test('a tracker with a saved quota and no torrents shows No data while no client answered', async ({ page }) => {
  await seed(
    [],
    (ratio) => {
      ratio.rules = [rule('dodo.example')];
      ratio.trackers['dodo.example'] = { purchases: [], freeleech: { from: Date.now() - HOUR, until: Date.now() + 24 * HOUR } };
    },
    { clientDown: true },
  );
  await open(page);
  await expect(rowOf(page, 'dodo.example')).toContainText('0 torrents');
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
  await expect(heron.getByRole('img', { name: 'No limit' })).toBeVisible();
  // Only that rule goes, and the rule with no torrents has no row.
  await expect.poll(() => saved().rules.map((item) => item.id)).toEqual(['dodo']);
  await expect(rowOf(page, 'dodo.example')).toHaveCount(0);
});

test('the rule modal adds a rule from an announce address, and refuses an overlap', async ({ page }) => {
  await seed([{ name: 'Seed.Six', domain: 'wren.example', up: 3, down: 2 }], (ratio) => (ratio.rules = [rule('heron.example')]));
  await openRules(page);
  await page.getByRole('button', { name: 'Add rule', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add rule' });

  await expect(dialog.getByRole('textbox', { name: /^Name/ })).toHaveCount(0);
  // A new rule starts at the ratios of the buffer.
  const hold = dialog.getByRole('textbox', { name: /^Hold below/ });
  const release = dialog.getByRole('textbox', { name: /^Release above/ });
  await expect(hold).toHaveValue('1.00');
  await expect(release).toHaveValue('1.10');
  // A field shows its error after the user leaves it.
  await hold.click();
  await hold.fill('0');
  await expect(hold).not.toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Tab');
  await expect(hold).toHaveAttribute('aria-invalid', 'true');
  await hold.fill('2');
  await release.fill('2.5');
  // The buttons of Release above are the second ones. Each one changes the ratio by 0.01.
  await dialog.getByRole('button', { name: 'Increase', exact: true }).nth(1).click();
  await expect(release).toHaveValue('2.51');
  await dialog.getByRole('button', { name: 'Decrease', exact: true }).nth(1).click();
  await expect(release).toHaveValue('2.50');
  // A new rule starts on Throttle.
  const whenHeld = dialog.getByRole('radiogroup', { name: 'When held', exact: true });
  const throttle = whenHeld.getByRole('radio', { name: 'Throttle', exact: true });
  const stop = whenHeld.getByRole('radio', { name: 'Stop', exact: true });
  await expect(throttle).toBeChecked();
  await expect(throttle).toHaveAccessibleDescription('Limits it to 1 KiB/s, keeps seeding');
  await expect(stop).toHaveAccessibleDescription('Stops the download');
  await stop.click();
  await expect(stop).toBeChecked();

  // A subdomain of a domain of a different rule shows its error when the user adds it.
  const domains = dialog.getByRole('combobox', { name: 'Tracker domains', exact: true });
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

  await expect.poll(() => saved().rules.find((item) => item.domains.includes('wren.example'))).toMatchObject({ domains: ['wren.example'], holdBelow: 2, releaseAbove: 2.5, byBuffer: false, action: 'stop', enabled: true, state: 'held' });
  // The overlap saved nothing.
  expect(saved().rules).toHaveLength(2);
  expect(dbText()).not.toContain(PASSKEY);
  await expect(ruleRow(page, 'wren.example')).toBeVisible();
  await page.getByRole('tab', { name: 'Trackers' }).click();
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
  const hold = edit.getByRole('textbox', { name: /^Hold below/ });
  const release = edit.getByRole('textbox', { name: /^Release above/ });
  await expect(hold).toHaveValue('1.00');
  await expect(release).toHaveValue('1.20');
  await expect(edit.getByRole('button', { name: 'Delete heron.example' })).toBeVisible();
  await expect(edit.getByRole('radio', { name: 'Throttle', exact: true })).toBeChecked();
  const buffer = edit.getByRole('checkbox', { name: 'Download based on buffer', exact: true });
  await expect(buffer).toHaveAccessibleDescription('Downloads only while uploaded covers them, ignoring the ratios');
  await expect(buffer).not.toBeChecked();
  await buffer.click();
  // A rule on the buffer does not use its ratios.
  await expect(hold).toBeDisabled();
  await expect(release).toBeDisabled();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  // The two ratios stay saved under the buffer.
  await expect.poll(() => savedRule('heron')).toMatchObject({ domains: ['heron.example'], byBuffer: true, holdBelow: 1, releaseAbove: 1.2 });

  await choose(page, 'lark.example', 'Add rule');
  const add = page.getByRole('dialog', { name: 'Add rule' });
  await expect(add.getByRole('button', { name: 'Delete lark.example' })).toBeVisible();
  await add.getByRole('button', { name: 'Close' }).click();
  await expect(add).toBeHidden();
  expect(saved().rules).toHaveLength(1);
});

test('the rule modal lists the domains of the trackers, and saves the selected ones', async ({ page }) => {
  await seed(
    [{ name: 'Seed.Six', domain: 'wren.example' }, { name: 'Seed.Two', domain: 'heron.example' }, { name: 'Seed.Eight', domain: 'lark.example' }],
    // A rule with no torrents is not a tracker, so its domain is not in the list.
    (ratio) => (ratio.rules = [rule('dodo.example')]),
  );
  await openRules(page);
  await page.getByRole('button', { name: 'Add rule', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add rule' });
  const domains = add.getByRole('combobox', { name: 'Tracker domains', exact: true });
  // The list is outside of the dialog in the document.
  const options = page.getByRole('option');
  const listed = ['heron.example', 'lark.example', 'wren.example'];
  await domains.focus();
  await expect(options).toHaveText(listed);
  await options.filter({ hasText: 'wren.example' }).click();
  await domains.click();
  await options.filter({ hasText: 'heron.example' }).click();
  for (const domain of ['wren.example', 'heron.example']) await expect(add.getByRole('button', { name: `Delete ${domain}` })).toBeVisible();
  await page.keyboard.press('Tab');
  await add.getByRole('button', { name: 'Save' }).click();
  await expect(add).toBeHidden();
  await expect.poll(() => saved().rules.find((item) => item.id !== 'dodo')?.domains).toEqual(['wren.example', 'heron.example']);

  // The tab Trackers opens its own modal.
  await page.getByRole('tab', { name: 'Trackers' }).click();
  await choose(page, 'heron.example', 'Edit rule');
  await page.getByRole('dialog', { name: 'Edit rule' }).getByRole('combobox', { name: 'Tracker domains', exact: true }).click();
  await expect(options).toHaveText(listed);
});

test('the quota modal adds and deletes purchases at Save only, and shows the ratio after Save', async ({ page }) => {
  await seed([{ name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 }], (ratio) => (ratio.rules = [rule('kestrel.example', { state: 'held' })]));
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Change quota' });
  const add = dialog.getByRole('button', { name: 'Add', exact: true });
  const upload = dialog.getByLabel('Upload (GiB)');
  const save = dialog.getByRole('button', { name: 'Save' });
  const bought = dialog.getByRole('table', { name: 'Upload', exact: true });
  const purchases = bought.locator('tbody tr');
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
  // With no purchases there is no table, and Add shows it with the new row.
  await expect(add).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Upload', exact: true })).toBeVisible();
  await expect(dialog.getByRole('table')).toHaveCount(0);
  await add.click();
  await expect(purchases).toHaveCount(1);
  await upload.fill('3');
  await expect(dialog).toContainText('1.00');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await reopen();
  await expect(dialog).toContainText('0.25');
  await expect(upload).toHaveCount(0);
  await expect(dialog.getByRole('table')).toHaveCount(0);
  expect(bytes()).toEqual([]);

  await add.click();
  await upload.fill('3');
  await saveAndClose();
  await expect.poll(bytes).toEqual([3 * GIB]);
  expect(purchased()[0]).toMatchObject({ id: expect.any(String), at: expect.any(Number) });
  await ratioIs('1.00');

  await reopen();
  await expect(purchases.filter({ hasText: '3.0 GiB' })).toHaveCount(1);
  // The column titles are for screen readers only, and a purchase shows no date.
  await expect(bought.getByRole('columnheader')).toHaveText(['Upload', 'Actions']);
  await expect.poll(async () => (await bought.locator('thead').boundingBox())!.height).toBeLessThanOrEqual(1);
  await expect(purchases.getByRole('cell')).toHaveText(['3.0 GiB', '']);
  await expect(dialog).not.toContainText(/\d+\/\d+\/\d+/);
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

  // The table goes with its last purchase.
  await reopen();
  await purchases.getByRole('button', { name: 'Delete purchase' }).click();
  await expect(dialog.getByRole('table')).toHaveCount(0);
  await expect(add).toBeVisible();
});

test('Enter in the quota modal adds the upload to the list, and only Save saves it', async ({ page }) => {
  await seed([{ name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 }], (ratio) => (ratio.rules = [rule('kestrel.example', { state: 'held' })]));
  await open(page);
  await choose(page, 'kestrel.example', 'Change quota');
  const dialog = page.getByRole('dialog', { name: 'Change quota' });
  const add = dialog.getByRole('button', { name: 'Add', exact: true });
  const upload = dialog.getByLabel('Upload (GiB)');
  const purchases = dialog.getByRole('table', { name: 'Upload', exact: true }).locator('tbody tr');
  const bytes = () => (saved().trackers['kestrel.example']?.purchases ?? []).map((item) => item.bytes);
  const enter = async (value: string) => {
    await upload.fill(value);
    await upload.press('Enter');
    // A save that the page sends by mistake needs a moment to arrive.
    await page.waitForTimeout(1000);
    await expect(dialog).toBeVisible();
    expect(bytes()).toEqual([]);
  };

  // An empty field and 0 stay a field, with their error.
  await add.click();
  for (const value of ['', '0']) {
    await enter(value);
    await expect(upload).toBeVisible();
    await expect(dialog.getByText('Enter a number other than 0.', { exact: true })).toBeVisible();
  }

  // The field becomes a row as a saved one, and the ratio counts it.
  await enter('2');
  await expect(upload).toHaveCount(0);
  await expect(purchases.getByRole('cell')).toHaveText(['2.0 GiB', '']);
  await expect(dialog).toContainText('0.75');
  await purchases.getByRole('button', { name: 'Delete purchase' }).click();
  await expect(dialog.getByRole('table')).toHaveCount(0);
  await expect(dialog).toContainText('0.25');

  await add.click();
  await enter('2');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(bytes).toEqual([2 * GIB]);
});

test('the quota modal starts and ends a freeleech', async ({ page }) => {
  await seed([{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }], (ratio) => (ratio.rules = [rule('heron.example')]));
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Change quota' });
  const freeleech = dialog.getByRole('checkbox', { name: 'Freeleech', exact: true });
  const heron = rowOf(page, 'heron.example');
  const window = () => saved().trackers['heron.example']?.freeleech ?? null;

  await choose(page, 'heron.example', 'Change quota');
  await expect(freeleech).not.toBeChecked();
  await expect(freeleech).toHaveAccessibleDescription('Downloads do not count, and ladarr does not hold torrents.');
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

test('a held tracker holds its downloads in the client', async () => {
  await seed(
    [{ name: 'Seed.One', domain: 'kestrel.example', up: 1, down: 4 }, { name: 'Night.Movie', domain: 'kestrel.example', progress: 0.4 }],
    (ratio) => (ratio.rules = [rule('kestrel.example', { state: 'held' })]),
  );
  const night = () => stack.qbit.torrents.get(hashOf('Night.Movie'))!;
  await expect.poll(() => night().dl_limit).toBe(1024);
  await expect.poll(() => night().tags).toContain('ladarr-hold');
  // Only the torrent that downloads is held.
  await expect.poll(() => Object.values(saved().held).map((hold) => hold.name)).toEqual(['Night.Movie']);
  await expect.poll(async () => (await stack.call('GET', '/ratio')).body.held.map((hold: { name: string }) => hold.name)).toEqual(['Night.Movie']);
  expect(stack.qbit.torrents.get(hashOf('Seed.One'))).toMatchObject({ dl_limit: -1, tags: '' });
});

test('the tab Rules shows each rule, sorted by its domains', async ({ page }) => {
  await seed([], (ratio) => {
    ratio.rules = [
      rule('kestrel.example', { holdBelow: 0.8, releaseAbove: 1.5, action: 'stop' }),
      rule('heron.example', { domains: ['heron.example', 'egret.example'], enabled: false }),
      rule('dodo.example', { byBuffer: true, holdBelow: 0.5, releaseAbove: 0.6 }),
      rule('wren.example', { byBuffer: true, enabled: false, holdBelow: 2, releaseAbove: 3 }),
    ];
  });
  await openRules(page);

  await expect(rulesTable(page).getByRole('columnheader')).toHaveText(['Matches', 'Hold below', 'Release above', 'When held', 'Actions']);
  await expect(ruleColumn(page, 1)).toHaveText([/^dodo\.example\W*buffer$/, /^heron\.example, egret\.example\W*paused$/, /^kestrel\.example$/, /^wren\.example\W*buffer\W*paused$/]);
  // A rule on the buffer shows the ratios of the buffer, not its saved ones.
  await expect(ruleColumn(page, 2)).toHaveText(['1.00', '1.00', '0.80', '1.00']);
  await expect(ruleColumn(page, 3)).toHaveText(['1.10', '1.20', '1.50', '1.10']);
  await expect(ruleColumn(page, 4)).toHaveText(['Throttle', 'Throttle', 'Stop', 'Throttle']);
  const button = (await page.getByRole('button', { name: 'Add rule', exact: true }).boundingBox())!;
  const table = (await rulesTable(page).boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(table.y);
  expect(button.x).toBeGreaterThan(table.x + table.width / 2);
  await expect(page.getByText('No rules yet', { exact: true })).toHaveCount(0);
});

test('the tab Rules with no rules has no table, and Add rule at the top right adds the first one', async ({ page }) => {
  await openRules(page);
  await expect(emptyView(page, 'No rules yet', "Add a rule to watch a tracker's ratio")).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  const none = page.getByText('No rules yet', { exact: true });

  const addRule = page.getByRole('button', { name: 'Add rule', exact: true });
  const button = (await addRule.boundingBox())!;
  const title = (await none.boundingBox())!;
  const panel = (await page.getByRole('tabpanel').boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(title.y);
  expect(button.x).toBeGreaterThan(panel.x + panel.width / 2);

  await addRule.click();
  const dialog = page.getByRole('dialog', { name: 'Add rule' });
  const domains = dialog.getByRole('combobox', { name: 'Tracker domains', exact: true });
  await domains.fill('wren.example');
  await domains.press('Enter');
  await page.keyboard.press('Tab');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();

  await expect(ruleColumn(page, 1)).toHaveText(['wren.example']);
  await expect(none).toHaveCount(0);
  await expect.poll(() => saved().rules).toMatchObject([{ domains: ['wren.example'] }]);
});

test('the row menu of the tab Rules edits and deletes a rule', async ({ page }) => {
  await seed([{ name: 'Seed.Two', domain: 'heron.example', up: 3, down: 1 }], (ratio) => (ratio.rules = [rule('heron.example', { domains: ['heron.example', 'auk.example'] }), rule('dodo.example')]));
  await openRules(page);
  // The domains of a rule name it, in their saved order.
  const both = 'heron.example, auk.example';
  await expect(ruleColumn(page, 1)).toHaveText(['dodo.example', both]);
  await actions(page, both).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Edit rule', 'Delete rule']);
  await closeMenu(page);

  const question = page.getByRole('alertdialog', { name: `Delete ${both}?` });
  await choose(page, both, 'Delete rule');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  expect(saved().rules).toHaveLength(2);

  await choose(page, both, 'Edit rule');
  const edit = page.getByRole('dialog', { name: 'Edit rule' });
  await edit.getByRole('button', { name: 'Delete heron.example' }).click();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect.poll(() => savedRule('heron')).toMatchObject({ domains: ['auk.example'] });
  // The table sorts by the new domains.
  await expect(ruleColumn(page, 1)).toHaveText(['auk.example', 'dodo.example']);

  await choose(page, 'auk.example', 'Delete rule');
  await page.getByRole('alertdialog', { name: 'Delete auk.example?' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(ruleRow(page, 'auk.example')).toHaveCount(0);

  await choose(page, 'dodo.example', 'Delete rule');
  await page.getByRole('alertdialog', { name: 'Delete dodo.example?' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(ruleRow(page, 'dodo.example')).toHaveCount(0);
  await expect.poll(() => saved().rules).toEqual([]);
  await expect(emptyView(page, 'No rules yet', "Add a rule to watch a tracker's ratio")).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);

  await stack.call('PATCH', '/settings', { language: 'es' });
  await page.reload();
  await page.getByRole('tab', { name: 'Reglas' }).click();
  await expect(emptyView(page, 'Aún no hay reglas', 'Agrega una regla para vigilar el ratio de un tracker')).toBeVisible();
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
  await allStates((ratio) => {
    ratio.totals[`deleted-client:${hashOf('Gone.Movie')}`] = total('gone.example', 1, 1);
    Object.assign(ratio.rules.find((item) => item.id === 'dodo')!, { byBuffer: true, action: 'stop' });
  });
  expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
  await open(page);
  await expect(page.getByRole('link', { name: 'Ratio', exact: true })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveText(['Trackers', 'Reglas']);
  await expect(page.getByRole('searchbox', { name: 'Buscar trackers' })).toBeVisible();
  for (const column of ['Ratio', 'Descargado']) await expect(trackersTable(page).getByRole('columnheader', { name: column, exact: true })).toBeVisible();
  const states = { kestrel: 'Retenido', heron: 'OK', osprey: 'Cerca del límite', merlin: 'En pausa', falcon: 'Freeleech' };
  for (const [tracker, state] of Object.entries(states)) await expect(rowOf(page, `${tracker}.example`).getByText(state, { exact: true })).toBeVisible();
  await expect(rowOf(page, 'lark.example').getByText('Sin límite', { exact: true })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Buscar trackers' });
  await search.fill('nothing');
  await expect(emptyView(page, 'No hay trackers que coincidan', 'Prueba otro nombre')).toBeVisible();
  await search.fill('');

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
  // The ratios have two decimals with a point, also in Spanish.
  await expect(edit.getByRole('textbox', { name: /^Retener por debajo de/ })).toHaveValue('1.00');
  await expect(edit.getByRole('textbox', { name: /^Liberar por encima de/ })).toHaveValue('1.20');
  for (const name of ['Disminuir', 'Aumentar']) await expect(edit.getByRole('button', { name, exact: true })).toHaveCount(2);
  await expect(edit.getByRole('checkbox', { name: 'Descargar según el buffer', exact: true })).toHaveAccessibleDescription('Descarga solo mientras lo subido las cubra, ignorando los ratios');
  await expect(edit.getByRole('combobox', { name: 'Dominios de trackers', exact: true })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Guardar' })).toBeVisible();
  const whenHeld = edit.getByRole('radiogroup', { name: 'Al retener', exact: true });
  await expect(whenHeld.getByRole('radio', { name: 'Limitar', exact: true })).toHaveAccessibleDescription('Lo limita a 1 KiB/s, sigue sembrando');
  await expect(whenHeld.getByRole('radio', { name: 'Detener', exact: true })).toHaveAccessibleDescription('Detiene la descarga');
  await edit.getByRole('combobox', { name: 'Dominios de trackers', exact: true }).fill('nothing');
  await expect(page.getByText('No hay opciones.', { exact: true })).toBeVisible();
  await page.keyboard.press('Tab');
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(edit).toBeHidden();

  await menu('heron').click();
  await items.filter({ hasText: 'Cambiar cuota' }).click();
  const quota = page.getByRole('dialog', { name: 'Cambiar cuota' });
  await quota.getByRole('button', { name: 'Agregar', exact: true }).click();
  await expect(quota.getByRole('heading', { name: 'Subida', exact: true })).toBeVisible();
  await expect(quota.getByRole('table', { name: 'Subida', exact: true })).toBeVisible();
  await expect(quota.getByLabel('Subida (GiB)')).toBeVisible();
  await expect(quota.getByRole('button', { name: 'Eliminar compra' })).toBeVisible();
  const freeleech = quota.getByRole('checkbox', { name: 'Freeleech', exact: true });
  await expect(freeleech).toHaveAccessibleDescription('Las descargas no cuentan y ladarr no retiene torrents.');
  await freeleech.click();
  await expect(quota.getByLabel('Horas')).toBeVisible();
  await expect(quota.getByRole('button', { name: 'Guardar' })).toBeVisible();
  await quota.getByRole('button', { name: 'Close' }).click();
  await expect(quota).toBeHidden();

  await page.getByRole('tab', { name: 'Reglas' }).click();
  const rules = page.getByRole('table', { name: 'Reglas', exact: true });
  await expect(rules.getByRole('columnheader')).toHaveText(['Coincidencias', 'Retener por debajo de', 'Liberar por encima de', 'Al retener', 'Acciones']);
  const cells = (domain: string) => rules.locator('tbody tr').filter({ hasText: domain }).getByRole('cell');
  await expect(cells('dodo.example').nth(0)).toHaveText(/^dodo\.example\W*buffer$/);
  await expect(cells('dodo.example').nth(3)).toHaveText('Detener');
  await expect(cells('merlin.example').nth(0)).toHaveText(/^merlin\.example\W*en pausa$/);
  await expect(cells('merlin.example').nth(3)).toHaveText('Limitar');
  await expect(page.getByRole('button', { name: 'Agregar regla', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Acciones para dodo.example', exact: true }).click();
  await expect(items).toHaveText(['Editar regla', 'Eliminar regla']);
  await items.filter({ hasText: 'Eliminar regla' }).click();
  await expect(page.getByRole('alertdialog', { name: '¿Eliminar dodo.example?' }).getByRole('button', { name: 'Eliminar', exact: true })).toBeVisible();
});

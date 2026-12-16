import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
let clientId: string;

// The saved values of the client. None of them is a default, so a test sees what the modal shows.
const SAVED = { maxDownloads: 3, trackerSeconds: 45, pollSeconds: 20, timeoutSeconds: 25, rereadMinutes: 30, replaceDeleted: false, deleteFiles: false };
const auth = { type: 'password', username: 'admin' };

test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack, { client: false });
  const created = await stack.call('POST', '/clients', { name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: stack.qbit.port, auth: { ...auth, password: 'secret' }, ...SAVED });
  expect(created.status).toBe(201);
  clientId = created.body.client.id;
});
test.afterAll(() => stack.stop());

// Each test starts from the saved values, and from one client.
test.beforeEach(async () => {
  for (const { id } of (await stack.call('GET', '/clients')).body.clients as { id: string }[]) if (id !== clientId) await stack.call('DELETE', `/clients/${id}`);
  const reset = await stack.call('PUT', `/clients/${clientId}`, { name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: stack.qbit.port, auth, enabled: true, ...SAVED });
  expect(reset.status).toBe(200);
});

const WHOLE_SECONDS = 'Enter a whole number from 1 to 3600.';
const WHOLE_MINUTES = 'Enter a whole number from 1 to 1440.';
const WHOLE_DOWNLOADS = 'Enter a whole number from 0 to 100.';
const WHOLE_PORT = 'Enter a port from 1 to 65535.';
const REPLACE = 'Replace torrents that the tracker deleted';
const FILES = 'Delete the files of the old torrent';

const saved = async () => (await stack.call('GET', '/clients')).body.clients.find((client: { id: string }) => client.id === clientId);
// The alert of a modal waits under the modal, so it is hidden while the modal is open.
const alertOf = (page: Page, title: string) => page.getByRole('alertdialog', { name: title, exact: true, includeHidden: true });

async function openSettings(page: Page) {
  await page.context().addCookies([{ ...cookie, url: URL_BASE }]);
  await page.goto(`${URL_BASE}/settings`);
  await page.getByRole('tab', { name: 'Connections' }).click();
}

async function openEdit(page: Page) {
  await page.getByRole('table', { name: 'Download clients' }).getByRole('button', { name: 'Actions for qBittorrent' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  return page.getByRole('dialog', { name: 'Edit a download client' });
}

const parameters = (dialog: Locator) => dialog.getByRole('tab', { name: 'Parameters' }).click();

test('the modal to add a client shows the default of every parameter, and no tabs', async ({ page }) => {
  await openSettings(page);
  await page.getByRole('button', { name: 'Add client' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a download client' });

  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await expect(dialog.getByLabel('Concurrent downloads')).toHaveValue('0');
  await expect(dialog.getByText('0 means no limit.')).toBeVisible();
  await expect(dialog.getByLabel('Tracker check (seconds)')).toHaveValue('2');
  await expect(dialog.getByLabel('Tracker re-read (minutes)')).toHaveValue('15');
  await expect(dialog.getByLabel('Download check (seconds)')).toHaveValue('10');
  await expect(dialog.getByLabel('Request timeout (seconds)')).toHaveValue('15');
  await expect(dialog.getByRole('checkbox', { name: REPLACE })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: FILES })).toBeChecked();
});

test('the modal to add a client saves the parameters that the user sets', async ({ page }) => {
  await openSettings(page);
  await page.getByRole('button', { name: 'Add client' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a download client' });
  await dialog.getByLabel(/^Name/).fill('Second');
  await dialog.getByLabel(/^Host/).fill('127.0.0.1');
  await dialog.getByLabel(/^Port/).fill(String(stack.qbit.port));
  await dialog.getByLabel(/^User name/).fill('admin');
  await dialog.getByLabel(/^Password/).fill('secret');
  await dialog.getByLabel('Concurrent downloads').fill('4');
  await dialog.getByLabel('Tracker check (seconds)').fill('5');
  await dialog.getByLabel('Tracker re-read (minutes)').fill('6');
  await dialog.getByLabel('Download check (seconds)').fill('7');
  await dialog.getByLabel('Request timeout (seconds)').fill('8');
  await dialog.getByRole('checkbox', { name: REPLACE }).click();
  await dialog.getByRole('checkbox', { name: FILES }).click();
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByText('Connected', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(async () => (await stack.call('GET', '/clients')).body.clients.find((client: { name: string }) => client.name === 'Second')).toMatchObject({ maxDownloads: 4, trackerSeconds: 5, rereadMinutes: 6, pollSeconds: 7, timeoutSeconds: 8, replaceDeleted: false, deleteFiles: false });
});

test('the modal to edit a client has the tabs Client and Parameters, and shows the saved parameters', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);
  await expect(edit.getByRole('tab')).toHaveText(['Client', 'Parameters']);
  await expect(edit.getByRole('tab', { name: 'Client' })).toHaveAttribute('aria-selected', 'true');
  await expect(edit.getByLabel(/^Name/)).toHaveValue('qBittorrent');

  await parameters(edit);
  await expect(edit.getByLabel('Concurrent downloads')).toHaveValue('3');
  await expect(edit.getByText('0 means no limit.')).toBeVisible();
  await expect(edit.getByLabel('Tracker check (seconds)')).toHaveValue('45');
  await expect(edit.getByLabel('Tracker re-read (minutes)')).toHaveValue('30');
  await expect(edit.getByLabel('Download check (seconds)')).toHaveValue('20');
  await expect(edit.getByLabel('Request timeout (seconds)')).toHaveValue('25');
  await expect(edit.getByRole('checkbox', { name: REPLACE })).not.toBeChecked();
  await expect(edit.getByRole('checkbox', { name: FILES })).not.toBeChecked();
});

test('the modal to edit a client shows the error text of a wrong value in the open tab, and keeps the saved value', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);
  await parameters(edit);

  const fields = [
    { label: 'Concurrent downloads', key: 'maxDownloads', wrong: ['101', '1.5'], error: WHOLE_DOWNLOADS },
    { label: 'Tracker re-read (minutes)', key: 'rereadMinutes', wrong: ['0', '1441', '1.5'], error: WHOLE_MINUTES },
    { label: 'Download check (seconds)', key: 'pollSeconds', wrong: ['0', '3601', '1.5'], error: WHOLE_SECONDS },
    { label: 'Request timeout (seconds)', key: 'timeoutSeconds', wrong: ['0', '3601', '1.5'], error: WHOLE_SECONDS },
  ];
  for (const { label, key, wrong, error } of fields) {
    const field = edit.getByLabel(label);
    const value = await field.inputValue();
    for (const text of wrong) {
      await field.fill(text);
      await edit.getByRole('button', { name: 'Save' }).click();
      await expect(edit.getByText(error)).toBeVisible();
      await expect(edit).toBeVisible();
      expect((await saved())[key]).toBe(Number(value));
    }
    // The value that was there takes the error away.
    await field.fill(value);
    await expect(edit.getByText(error)).toBeHidden();
  }
});

test('the modal to edit a client says which tab holds a wrong value that is in the closed tab', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);

  // A wrong value in the tab Parameters, with the tab Client open.
  await parameters(edit);
  await edit.getByLabel('Request timeout (seconds)').fill('0');
  await edit.getByRole('tab', { name: 'Client' }).click();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(alertOf(page, 'Parameters')).toContainText(WHOLE_SECONDS);
  await expect(edit).toBeVisible();
  expect((await saved()).timeoutSeconds).toBe(25);
  // The field of the tab shows its own text.
  await parameters(edit);
  await expect(edit.getByText(WHOLE_SECONDS)).toBeVisible();
  await edit.getByLabel('Request timeout (seconds)').fill('25');
  await expect(edit.getByText(WHOLE_SECONDS)).toBeHidden();

  // A wrong value in the tab Client, with the tab Parameters open.
  await edit.getByRole('tab', { name: 'Client' }).click();
  await edit.getByLabel(/^Port/).fill('0');
  await parameters(edit);
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(alertOf(page, 'Connection')).toContainText(WHOLE_PORT);
  await expect(edit).toBeVisible();
  expect((await saved()).port).toBe(stack.qbit.port);
  await edit.getByRole('tab', { name: 'Client' }).click();
  await expect(edit.getByText(WHOLE_PORT)).toBeVisible();
});

test('the modal to edit a client saves new values of the parameters, and shows them again', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);
  await parameters(edit);
  await edit.getByLabel('Concurrent downloads').fill('0');
  await edit.getByLabel('Tracker check (seconds)').fill('1');
  await edit.getByLabel('Tracker re-read (minutes)').fill('1440');
  await edit.getByLabel('Download check (seconds)').fill('3600');
  await edit.getByLabel('Request timeout (seconds)').fill('1');
  await edit.getByRole('checkbox', { name: REPLACE }).click();
  await edit.getByRole('checkbox', { name: FILES }).click();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();

  await expect.poll(saved).toMatchObject({ maxDownloads: 0, trackerSeconds: 1, rereadMinutes: 1440, pollSeconds: 3600, timeoutSeconds: 1, replaceDeleted: true, deleteFiles: true });

  const again = await openEdit(page);
  await parameters(again);
  await expect(again.getByLabel('Concurrent downloads')).toHaveValue('0');
  await expect(again.getByLabel('Tracker check (seconds)')).toHaveValue('1');
  await expect(again.getByLabel('Tracker re-read (minutes)')).toHaveValue('1440');
  await expect(again.getByLabel('Download check (seconds)')).toHaveValue('3600');
  await expect(again.getByLabel('Request timeout (seconds)')).toHaveValue('1');
  await expect(again.getByRole('checkbox', { name: REPLACE })).toBeChecked();
  await expect(again.getByRole('checkbox', { name: FILES })).toBeChecked();
});

test('the modal to edit a client saves a change that the user makes in the tab Client, and keeps the parameters', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);
  await edit.getByLabel(/^Name/).fill('Renamed');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect.poll(saved).toMatchObject({ name: 'Renamed', ...SAVED });
});

import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack, { client: false });
  // The client has a saved value that is not the default.
  const created = await stack.call('POST', '/clients', { name: 'qBittorrent', type: 'qbittorrent', host: '127.0.0.1', port: stack.qbit.port, trackerSeconds: 45, auth: { type: 'password', username: 'admin', password: 'secret' } });
  expect(created.status).toBe(201);
});
test.afterAll(() => stack.stop());

const ERROR = 'Enter a whole number from 1 to 3600.';
const savedValue = async () => (await stack.call('GET', '/clients')).body.clients[0].trackerSeconds as number;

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

test('the modal to add a client has the field with the default value', async ({ page }) => {
  await openSettings(page);
  await page.getByRole('button', { name: 'Add client' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a download client' });
  // The modal to add a client has no tabs. It shows the fields of both tabs in one form.
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  const field = dialog.getByLabel('Tracker check (seconds)');
  await expect(field).toBeVisible();
  await expect(field).toHaveValue('2');
  await expect(dialog.getByText(ERROR)).toBeHidden();
});

test('the modal to edit a client shows the saved value, shows the error text for a wrong value, and saves a right value', async ({ page }) => {
  await openSettings(page);
  const edit = await openEdit(page);
  await edit.getByRole('tab', { name: 'Parameters' }).click();
  const field = edit.getByLabel('Tracker check (seconds)');
  await expect(field).toHaveValue('45');

  for (const wrong of ['0', '3601', '1.5']) {
    await field.fill(wrong);
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit.getByText(ERROR)).toBeVisible();
    await expect(edit).toBeVisible();
    expect(await savedValue()).toBe(45);
  }

  // A new value takes the error away, and Save keeps the new value.
  await field.fill('30');
  await expect(edit.getByText(ERROR)).toBeHidden();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect.poll(savedValue).toBe(30);

  const again = await openEdit(page);
  await again.getByRole('tab', { name: 'Parameters' }).click();
  await expect(again.getByLabel('Tracker check (seconds)')).toHaveValue('30');
});

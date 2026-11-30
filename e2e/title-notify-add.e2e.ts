import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE, type Stack } from './stack.ts';

test.setTimeout(120_000);

// No push service has this address.
const ENDPOINT = 'https://push.invalid/browser';

let stack: Stack;
let cookie: Awaited<ReturnType<Stack['createOwner']>>;
test.beforeAll(async () => {
  stack = await startStack();
  cookie = await stack.createOwner();
  await configure(stack);
});
test.afterAll(() => stack.stop());
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...cookie, url: URL_BASE }]);
});
// Each test starts with these titles outside the library.
test.afterEach(async () => {
  for (const key of ['movie:2', 'tv:1', 'tv:3']) await stack.call('DELETE', `/library/${key}`);
});

// `permission` is the state before the page asks. `answer` is the choice of the user, or "none" while there is no choice.
type Stub = { permission?: NotificationPermission; answer?: NotificationPermission | 'none'; broken?: boolean; unsupported?: boolean };
type Calls = { asked: boolean[]; subscribed: { userVisibleOnly?: boolean; key: string }[] };

// A browser that can take notices, with no push service.
async function stubPush(page: Page, stub: Stub = {}) {
  await page.addInitScript(({ permission = 'default', answer = 'granted', broken, unsupported, endpoint }) => {
    const calls: Calls = { asked: [], subscribed: [] };
    // True while the handlers of a click run. A browser asks the user only from there.
    let clicking = false;
    addEventListener('click', () => {
      clicking = true;
      setTimeout(() => (clicking = false));
    }, true);
    let state = permission;
    Object.assign(window, {
      calls,
      Notification: class {
        static get permission() {
          return state;
        }
        static requestPermission() {
          calls.asked.push(clicking);
          return answer === 'none' ? new Promise(() => {}) : Promise.resolve((state = answer));
        }
      },
    });
    if (unsupported) return void Reflect.deleteProperty(window, 'PushManager');
    const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    let current: PushSubscription | null = null;
    PushManager.prototype.getSubscription = async () => current;
    PushManager.prototype.subscribe = async (options) => {
      const key = options!.applicationServerKey!;
      calls.subscribed.push({ userVisibleOnly: options!.userVisibleOnly, key: typeof key === 'string' ? key : base64url(new Uint8Array(key as ArrayBuffer)) });
      if (broken) throw new DOMException('No push service.', 'AbortError');
      const keys = { p256dh: base64url(new Uint8Array(65).fill(4)), auth: base64url(new Uint8Array(16).fill(1)) };
      current = { endpoint, toJSON: () => ({ endpoint, expirationTime: null, keys }), unsubscribe: async () => true } as unknown as PushSubscription;
      return current;
    };
  }, { ...stub, endpoint: ENDPOINT });
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: Calls }).calls);
const asked = async (page: Page) => (await calls(page)).asked;
const saved = (page: Page) => page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/api/push/subscriptions'), { timeout: 15_000 });
const addIn = (scope: Locator) => scope.getByRole('button', { name: 'Add', exact: true });
const bell = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Notify', exact: true });

// The Add of a series with one season adds at once only after the page has its seasons.
async function openSeries(page: Page, tmdbId: number) {
  await page.goto(`${URL_BASE}/catalog/tv/${tmdbId}`);
  await expect(page.getByRole('region', { name: 'Season 1', exact: true })).toBeVisible();
}

// The Add on the poster of a search result.
async function addPoster(page: Page, query: string, name: RegExp) {
  await page.goto(`${URL_BASE}/discovery?q=${query}`);
  const poster = page.getByRole('main').getByRole('link', { name });
  await poster.hover();
  await addIn(poster).click();
  await expect(addIn(poster)).toHaveCount(0);
}

test('the Add of a series with one season asks for the permission in the click, and subscribes the browser', async ({ page }) => {
  await stubPush(page);
  await openSeries(page, 1);
  const subscription = saved(page);
  await addIn(page.getByRole('main')).click();
  await expect.poll(() => asked(page)).toEqual([true]);
  const response = await subscription;
  expect(response.status()).toBe(204);
  expect(response.request().postDataJSON()).toMatchObject({ endpoint: ENDPOINT });
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'true');
  const { publicKey } = (await stack.call('GET', '/push')).body;
  expect(await calls(page)).toEqual({ asked: [true], subscribed: [{ userVisibleOnly: true, key: publicKey }] });
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL)).toBe(`${URL_BASE}/sw.js`);
});

test('the confirm button of the add dialog asks for the permission, and the button that opens it does not', async ({ page }) => {
  await stubPush(page);
  await openSeries(page, 3);
  await addIn(page.getByRole('main')).click();
  const dialog = page.getByRole('dialog', { name: 'Add new series' });
  await dialog.getByRole('table', { name: 'Seasons' }).getByText('Season 1', { exact: true }).click();
  expect(await asked(page)).toEqual([]);
  const subscription = saved(page);
  await addIn(dialog).click();
  await expect.poll(() => asked(page)).toEqual([true]);
  expect((await subscription).status()).toBe(204);
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'true');
});

test('a series poster asks for the permission, and the add of a movie does not', async ({ page }) => {
  await stubPush(page);
  await page.goto(`${URL_BASE}/catalog/movie/2`);
  // The posters of the recommendations have an Add of their own.
  await addIn(page.getByRole('main')).and(page.locator('button:not(a button)')).click();
  await expect(bell(page)).toBeVisible();
  expect(await calls(page)).toEqual({ asked: [], subscribed: [] });
  await stack.call('DELETE', '/library/movie:2');

  await addPoster(page, 'Movie', /Movie Name/);
  expect(await calls(page)).toEqual({ asked: [], subscribed: [] });

  const subscription = saved(page);
  await addPoster(page, 'Show', /Show Name/);
  await expect.poll(() => asked(page)).toEqual([true]);
  expect((await subscription).status()).toBe(204);
});

for (const [name, stub, expected] of [
  ['the user refuses the permission', { answer: 'denied' }, [true]],
  ['the user makes no choice', { answer: 'none' }, [true]],
  ['the browser has the permission', { permission: 'granted' }, []],
  ['the browser blocks notifications', { permission: 'denied' }, []],
  ['the browser has no push support', { unsupported: true }, []],
] as const) {
  test(`a series is added, and nothing is subscribed, when ${name}`, async ({ page }) => {
    await stubPush(page, stub);
    await openSeries(page, 1);
    await addIn(page.getByRole('main')).click();
    await expect(bell(page)).toHaveAttribute('aria-pressed', 'true');
    // Time for a subscription that must not come.
    await page.waitForTimeout(500);
    expect(await calls(page)).toEqual({ asked: expected, subscribed: [] });
  });
}

test('a subscription that fails shows an alert, and the series stays added', async ({ page }) => {
  await stubPush(page, { broken: true });
  await openSeries(page, 1);
  await addIn(page.getByRole('main')).click();
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('The request did not complete.', { exact: true })).toBeVisible();
});

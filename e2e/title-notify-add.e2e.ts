import type { Locator, Page, Route } from '@playwright/test';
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
// Each test starts with these titles outside the library, and with no subscription on the server.
test.afterEach(async () => {
  for (const key of ['movie:2', 'tv:1', 'tv:3']) await stack.call('DELETE', `/library/${key}`);
  await stack.call('DELETE', '/push/subscriptions', { endpoint: ENDPOINT });
});

// `permission` is the state before the page asks. `answer` is the choice of the user, or "none" while there is no choice.
// `userAgent` and `brave` change the kind of the browser.
type Stub = { permission?: NotificationPermission; answer?: NotificationPermission | 'none'; broken?: boolean; unsupported?: boolean; userAgent?: string; brave?: boolean };
type Calls = { asked: boolean[]; subscribed: { userVisibleOnly?: boolean; key: string }[] };

// A browser that can take notices, with no push service.
async function stubPush(page: Page, stub: Stub = {}) {
  await page.addInitScript(({ permission = 'default', answer = 'granted', broken, unsupported, userAgent, brave, endpoint }) => {
    if (userAgent) Object.defineProperty(navigator, 'userAgent', { get: () => userAgent });
    if (brave) Object.defineProperty(navigator, 'brave', { value: { isBrave: async () => true } });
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
    const bytesOf = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
    // As in a browser, the subscription stays after a reload, and it has the key of the server.
    const current = () => {
      const serverKey = localStorage.getItem('subscription');
      if (serverKey === null) return null;
      const keys = { p256dh: base64url(new Uint8Array(65).fill(4)), auth: base64url(new Uint8Array(16).fill(1)) };
      return {
        endpoint,
        options: { applicationServerKey: bytesOf(serverKey).buffer },
        toJSON: () => ({ endpoint, expirationTime: null, keys }),
        unsubscribe: async () => (localStorage.removeItem('subscription'), true),
      } as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async () => current();
    PushManager.prototype.subscribe = async (options) => {
      const key = options!.applicationServerKey!;
      const serverKey = typeof key === 'string' ? key : base64url(new Uint8Array(key as ArrayBuffer));
      calls.subscribed.push({ userVisibleOnly: options!.userVisibleOnly, key: serverKey });
      if (broken) throw new DOMException('No push service.', 'AbortError');
      localStorage.setItem('subscription', serverKey);
      return current()!;
    };
  }, { ...stub, endpoint: ENDPOINT });
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: Calls }).calls);
const asked = async (page: Page) => (await calls(page)).asked;
const answered = (page: Page, method: string) => page.waitForResponse((res) => res.request().method() === method && res.url().endsWith('/api/push/subscriptions'), { timeout: 15_000 });
const saved = (page: Page) => answered(page, 'POST');
const addIn = (scope: Locator) => scope.getByRole('button', { name: 'Add', exact: true });
const bell = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Notify', exact: true });

const TYPES = ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted', 'ratio_held', 'ratio_released', 'ratio_error', 'freeleech_ending'];
const checkbox = (page: Page, name: string) => page.getByRole('region', { name: 'Send notification when...', exact: true }).getByRole('checkbox', { name, exact: true });

// The state of "Notify this browser", and then of each type.
async function expectChecked(page: Page, ...checked: [boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean]) {
  for (const [index, name] of ['Notify this browser', 'A title is stuck', 'Completed', 'Title with bell downloaded', 'A title is upgraded', 'A torrent is deleted and needs a replacement', 'Ratio hold', 'Ratio release', 'Ratio error', 'Freeleech end'].entries()) {
    await expect(checkbox(page, name), name).toBeChecked({ checked: checked[index]! });
  }
}

// The checkboxes that are off. An open dialog hides the page from the roles, so this reads the attribute.
const unchecked = (page: Page) => page.getByRole('region', { name: 'Send notification when...', exact: true, includeHidden: true }).locator('[role="checkbox"][aria-checked="false"]');
// The dialog that opens before the first type of this browser goes on.
const enableDialog = (page: Page) => page.getByRole('dialog', { name: 'Before you enable notifications', exact: true });
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });

// The methods of the requests that change the subscriptions of the server.
function changes(page: Page) {
  const methods: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/push/subscriptions')) methods.push(request.method());
  });
  return methods;
}

// Clicks a checkbox while no type is on: a dialog opens, and its "Enable" saves. Returns the answer to the save.
async function enable(page: Page, name: string) {
  await checkbox(page, name).click();
  const dialog = enableDialog(page);
  await expect(dialog).toBeVisible();
  const response = saved(page);
  await button(dialog, 'Enable').click();
  await expect(dialog).toHaveCount(0);
  return (await response).json();
}

// Clicks a checkbox while one or more types are on: the click saves, with no dialog. Returns the answer to the save.
async function choose(page: Page, name: string) {
  const response = saved(page);
  await checkbox(page, name).click();
  const body = await (await response).json();
  await expect(enableDialog(page)).toHaveCount(0);
  return body;
}

// Clicks the checkbox that clears the last type: the server and the browser remove the subscription.
async function clear(page: Page, name: string) {
  const response = answered(page, 'DELETE');
  await checkbox(page, name).click();
  expect((await response).status()).toBe(204);
  await expect(enableDialog(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('subscription'))).toBeNull();
}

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
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ endpoint: ENDPOINT });
  expect(await response.json()).toEqual({ events: ['title_downloaded'] });
  await expect(bell(page)).toHaveAttribute('aria-pressed', 'true');
  const { publicKey } = (await stack.call('GET', '/push')).body;
  expect(await calls(page)).toEqual({ asked: [true], subscribed: [{ userVisibleOnly: true, key: publicKey }] });
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL)).toBe(`${URL_BASE}/sw.js`);
  await page.goto(`${URL_BASE}/settings`);
  await expectChecked(page, false, false, false, true, false, false, false, false, false, false);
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
  expect((await subscription).status()).toBe(200);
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
  expect((await subscription).status()).toBe(200);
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

test('each type of the settings changes the selection, which stays after a reload', async ({ page }) => {
  await stubPush(page);
  await page.goto(`${URL_BASE}/settings`);
  await expectChecked(page, false, false, false, false, false, false, false, false, false, false);

  // The first type subscribes the browser, with that type only.
  expect(await enable(page, 'Completed')).toEqual({ events: ['available'] });
  await expectChecked(page, false, false, true, false, false, false, false, false, false, false);
  const { asked: inClick, subscribed } = await calls(page);
  expect([inClick, subscribed.length]).toEqual([[true], 1]);

  expect(await choose(page, 'A title is stuck')).toEqual({ events: ['stuck', 'available'] });
  await page.reload();
  await expectChecked(page, false, true, true, false, false, false, false, false, false, false);

  expect(await choose(page, 'Title with bell downloaded')).toEqual({ events: ['stuck', 'available', 'title_downloaded'] });
  await expectChecked(page, false, true, true, true, false, false, false, false, false, false);
  expect(await choose(page, 'A title is upgraded')).toEqual({ events: ['stuck', 'available', 'title_downloaded', 'upgraded'] });
  await expectChecked(page, false, true, true, true, true, false, false, false, false, false);
  expect(await choose(page, 'A torrent is deleted and needs a replacement')).toEqual({ events: ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted'] });
  await expectChecked(page, false, true, true, true, true, true, false, false, false, false);
  expect(await choose(page, 'Ratio hold')).toEqual({ events: ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted', 'ratio_held'] });
  await expectChecked(page, false, true, true, true, true, true, true, false, false, false);
  expect(await choose(page, 'Ratio release')).toEqual({ events: ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted', 'ratio_held', 'ratio_released'] });
  await expectChecked(page, false, true, true, true, true, true, true, true, false, false);
  expect(await choose(page, 'Ratio error')).toEqual({ events: ['stuck', 'available', 'title_downloaded', 'upgraded', 'torrent_deleted', 'ratio_held', 'ratio_released', 'ratio_error'] });
  await expectChecked(page, false, true, true, true, true, true, true, true, true, false);
  expect(await choose(page, 'Freeleech end')).toEqual({ events: TYPES });
  await expectChecked(page, true, true, true, true, true, true, true, true, true, true);
  expect(await choose(page, 'A title is stuck')).toEqual({ events: ['available', 'title_downloaded', 'upgraded', 'torrent_deleted', 'ratio_held', 'ratio_released', 'ratio_error', 'freeleech_ending'] });
  await expectChecked(page, false, false, true, true, true, true, true, true, true, true);
  expect(await choose(page, 'A title is upgraded')).toEqual({ events: ['available', 'title_downloaded', 'torrent_deleted', 'ratio_held', 'ratio_released', 'ratio_error', 'freeleech_ending'] });
  expect(await choose(page, 'A torrent is deleted and needs a replacement')).toEqual({ events: ['available', 'title_downloaded', 'ratio_held', 'ratio_released', 'ratio_error', 'freeleech_ending'] });
  expect(await choose(page, 'Ratio hold')).toEqual({ events: ['available', 'title_downloaded', 'ratio_released', 'ratio_error', 'freeleech_ending'] });
  expect(await choose(page, 'Ratio release')).toEqual({ events: ['available', 'title_downloaded', 'ratio_error', 'freeleech_ending'] });
  expect(await choose(page, 'Ratio error')).toEqual({ events: ['available', 'title_downloaded', 'freeleech_ending'] });
  expect(await choose(page, 'Freeleech end')).toEqual({ events: ['available', 'title_downloaded'] });
  await expectChecked(page, false, false, true, true, false, false, false, false, false, false);
  expect(await choose(page, 'Completed')).toEqual({ events: ['title_downloaded'] });
  await expectChecked(page, false, false, false, true, false, false, false, false, false, false);
  await clear(page, 'Title with bell downloaded');
  await expectChecked(page, false, false, false, false, false, false, false, false, false, false);
});

test('"Notify this browser" selects every type, and clears every type', async ({ page }) => {
  await stubPush(page);
  await page.goto(`${URL_BASE}/settings`);

  expect(await enable(page, 'Notify this browser')).toEqual({ events: TYPES });
  await expectChecked(page, true, true, true, true, true, true, true, true, true, true);
  expect((await calls(page)).subscribed).toHaveLength(1);
  await page.reload();
  await expectChecked(page, true, true, true, true, true, true, true, true, true, true);
  await clear(page, 'Notify this browser');
  await expectChecked(page, false, false, false, false, false, false, false, false, false, false);

  // With only a part of the types, a click selects the rest.
  expect(await enable(page, 'A title is stuck')).toEqual({ events: ['stuck'] });
  await expectChecked(page, false, true, false, false, false, false, false, false, false, false);
  expect(await choose(page, 'Notify this browser')).toEqual({ events: TYPES });
  await expectChecked(page, true, true, true, true, true, true, true, true, true, true);
});

for (const [name, close] of [['Completed', 'Cancel'], ['Notify this browser', 'Close']] as const) {
  test(`with no type on, "${name}" opens a dialog, and "${close}" leaves the browser as it was`, async ({ page }) => {
    await stubPush(page);
    const sent = changes(page);
    await page.goto(`${URL_BASE}/settings`);
    await expect(unchecked(page)).toHaveCount(10);
    await checkbox(page, name).click();
    const dialog = enableDialog(page);
    await expect(dialog).toBeVisible();
    // Time for a request that must not come.
    await page.waitForTimeout(500);
    await expect(unchecked(page)).toHaveCount(10);
    expect(await calls(page)).toEqual({ asked: [], subscribed: [] });
    expect(sent).toEqual([]);

    await button(dialog, close).click();
    await expect(dialog).toHaveCount(0);
    await page.waitForTimeout(500);
    await expectChecked(page, false, false, false, false, false, false, false, false, false, false);
    expect(await calls(page)).toEqual({ asked: [], subscribed: [] });
    expect(sent).toEqual([]);
  });
}

test('"Enable" asks for the permission in its click, and saves only the types of the click that opened the dialog', async ({ page }) => {
  await stubPush(page);
  await page.goto(`${URL_BASE}/settings`);
  // The types of a dialog that was cancelled do not stay.
  await checkbox(page, 'Notify this browser').click();
  await expect(enableDialog(page)).toBeVisible();
  await button(enableDialog(page), 'Cancel').click();
  await expect(enableDialog(page)).toHaveCount(0);

  expect(await enable(page, 'Completed')).toEqual({ events: ['available'] });
  const { publicKey } = (await stack.call('GET', '/push')).body;
  expect(await calls(page)).toEqual({ asked: [true], subscribed: [{ userVisibleOnly: true, key: publicKey }] });
  await expectChecked(page, false, false, true, false, false, false, false, false, false, false);
});

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const appleMobile = (device: string) => `Mozilla/5.0 (${device}; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1`;

const numbered = (steps: readonly string[]) => steps.map((step, index) => `${index + 1}. ${step}`);
const LAST_STEPS = ['Select "Enable".', 'When the browser asks for permission, select "Allow".'];
const BRAVE_STEPS = ['Type brave://settings/privacy in the address bar.', 'Turn on "Use Google services for push messaging".', 'Restart Brave.', 'Open this window again.', ...LAST_STEPS];
const SAFARI_STEPS = ['Select Safari > Settings > Websites > Notifications.', 'Make sure that "Allow websites to ask for permission to send notifications" is selected.', ...LAST_STEPS];

for (const [browser, stub, steps] of [
  ['Brave', { userAgent: CHROME, brave: true }, BRAVE_STEPS],
  ['Safari on a Mac', { userAgent: SAFARI }, SAFARI_STEPS],
  ['Chrome', { userAgent: CHROME }, LAST_STEPS],
  ['Edge', { userAgent: `${CHROME} Edg/140.0.0.0` }, LAST_STEPS],
  ['Firefox', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0' }, LAST_STEPS],
  ['Safari on an iPhone', { userAgent: appleMobile('iPhone') }, LAST_STEPS],
  ['Safari on an iPad', { userAgent: appleMobile('iPad') }, LAST_STEPS],
  ['Safari on an iPod', { userAgent: appleMobile('iPod') }, LAST_STEPS],
  ['an unknown browser', { userAgent: 'Unknown/1.0' }, LAST_STEPS],
] as const) {
  test(`the dialog shows the steps for ${browser}`, async ({ page }) => {
    await stubPush(page, stub);
    await page.goto(`${URL_BASE}/settings`);
    await checkbox(page, 'Completed').click();
    const dialog = enableDialog(page);
    await expect(dialog.getByRole('listitem')).toHaveText(numbered(steps));
    await expect(dialog.getByRole('button')).toHaveCount(3);
    for (const name of ['Close', 'Cancel', 'Enable']) await expect(button(dialog, name)).toBeVisible();
  });
}

for (const [browser, stub, steps] of [
  ['Brave', { userAgent: CHROME, brave: true }, [
    'Escribe brave://settings/privacy en la barra de direcciones.',
    'Activa "Usar servicios de Google para mensajes de inserción".',
    'Reinicia Brave.',
    'Vuelve a abrir esta ventana.',
    'Selecciona "Activar".',
    'Cuando el navegador pida permiso, selecciona "Permitir".',
  ]],
  ['Safari on a Mac', { userAgent: SAFARI }, [
    'Selecciona Safari > Configuración > Sitios web > Notificaciones.',
    'Asegúrate de que "Permitir que los sitios web soliciten autorización para enviar notificaciones" esté seleccionado.',
    'Selecciona "Activar".',
    'Cuando el navegador pida permiso, selecciona "Permitir".',
  ]],
] as const) {
  test(`the dialog shows the Spanish steps for ${browser}`, async ({ page }) => {
    expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
    try {
      await stubPush(page, stub);
      await page.goto(`${URL_BASE}/settings`);
      const section = page.getByRole('region', { name: 'Enviar notificación cuando...', exact: true });
      await section.getByRole('checkbox', { name: 'Avisar en este navegador', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Antes de activar las notificaciones', exact: true });
      await expect(dialog.getByRole('listitem')).toHaveText(numbered(steps));
      for (const name of ['Cancelar', 'Activar']) await expect(button(dialog, name)).toBeVisible();
    } finally {
      await stack.call('PATCH', '/settings', { language: 'en' });
    }
  });
}

const FAILURE = 'The request did not complete. Try again.';

// The server does not save the subscription.
const failSave = (page: Page) =>
  page.route('**/api/push/subscriptions', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'internal' } }) : route.fallback()));

// Holds each save, so the test gives its answer.
async function holdSaves(page: Page) {
  const held: Route[] = [];
  await page.route('**/api/push/subscriptions', (route) => (route.request().method() === 'POST' ? void held.push(route) : route.fallback()));
  return held;
}

// Opens the dialog from the settings.
async function openDialog(page: Page) {
  await checkbox(page, 'Completed').click();
  const dialog = enableDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

// "Enable" has a spinner and is off. The buttons that close the dialog stay on, there is no message, and no checkbox changes.
async function expectWaiting(page: Page) {
  const dialog = enableDialog(page);
  await expect(button(dialog, 'Enable')).toHaveAttribute('aria-busy', 'true');
  await expect(button(dialog, 'Enable')).toBeDisabled();
  await expect(button(dialog, 'Cancel')).toBeEnabled();
  await expect(button(dialog, 'Close')).toBeEnabled();
  await expect(dialog.getByText(FAILURE)).toHaveCount(0);
  await expect(unchecked(page)).toHaveCount(10);
}

// The message is at the bottom left of the dialog, in the row of the buttons and to the left of them.
async function expectInButtonRow(dialog: Locator, cancel: string) {
  const [message, first, title] = await Promise.all([dialog.getByRole('alert'), button(dialog, cancel), dialog.getByRole('heading')].map(async (item) => (await item.boundingBox())!));
  const middle = message!.y + message!.height / 2;
  expect(middle, 'below the top of the buttons').toBeGreaterThan(first!.y);
  expect(middle, 'above the bottom of the buttons').toBeLessThan(first!.y + first!.height);
  expect(message!.x + message!.width, 'left of the buttons').toBeLessThanOrEqual(first!.x);
  expect(Math.abs(message!.x - title!.x), 'gap to the left edge of the content').toBeLessThan(8);
}

test('"Enable" waits in the dialog while the server saves, and a new try removes the old message', async ({ page }) => {
  await stubPush(page);
  const held = await holdSaves(page);
  await page.goto(`${URL_BASE}/settings`);
  const dialog = await openDialog(page);

  await button(dialog, 'Enable').click();
  await expect.poll(() => held.length).toBe(1);
  await expectWaiting(page);
  await held[0]!.fulfill({ status: 500, json: { error: 'internal' } });
  await expect(dialog.getByRole('alert')).toHaveText(FAILURE);

  await button(dialog, 'Enable').click();
  await expect.poll(() => held.length).toBe(2);
  await expectWaiting(page);
  await held[1]!.continue();
  await expect(dialog).toHaveCount(0);
  await expectChecked(page, false, false, true, false, false, false, false, false, false, false);
  await expect(page.getByText(FAILURE)).toHaveCount(0);
});

for (const close of ['Cancel', 'Close']) {
  test(`while "Enable" waits for the permission, "${close}" closes the dialog`, async ({ page }) => {
    await stubPush(page, { answer: 'none' });
    await page.goto(`${URL_BASE}/settings`);
    const dialog = await openDialog(page);
    await button(dialog, 'Enable').click();
    await expect.poll(() => asked(page)).toEqual([true]);
    await expectWaiting(page);
    await button(dialog, close).click();
    await expect(dialog).toHaveCount(0);
    await expectChecked(page, false, false, false, false, false, false, false, false, false, false);
    expect((await calls(page)).subscribed).toEqual([]);
  });

  test(`after a failure and "${close}", the next dialog has no message`, async ({ page }) => {
    await stubPush(page);
    await failSave(page);
    await page.goto(`${URL_BASE}/settings`);
    const dialog = await openDialog(page);
    await button(dialog, 'Enable').click();
    await expect(dialog.getByRole('alert')).toHaveText(FAILURE);
    await button(dialog, close).click();
    await expect(dialog).toHaveCount(0);
    await openDialog(page);
    await expect(dialog.getByText(FAILURE)).toHaveCount(0);
    await expect(button(dialog, 'Enable')).toBeEnabled();
  });
}

for (const [failure, stub, saveFails] of [
  ['the subscription throws', { broken: true }, false],
  ['the server does not save the subscription', {}, true],
  ['the user refuses the permission', { answer: 'denied' }, false],
  ['the user dismisses the permission', { answer: 'default' }, false],
] as const) {
  test(`the dialog stays open with a message, and no toast, when ${failure}`, async ({ page }) => {
    await stubPush(page, stub);
    if (saveFails) await failSave(page);
    await page.goto(`${URL_BASE}/settings`);
    const dialog = await openDialog(page);
    await expect(dialog.getByText(FAILURE)).toHaveCount(0);

    // "Enable" can be clicked again, and each try asks in its click.
    for (const tries of [1, 2]) {
      await button(dialog, 'Enable').click();
      await expect.poll(() => asked(page)).toEqual(Array(tries).fill(true));
      await expect(dialog.getByRole('alert')).toHaveText(FAILURE);
      await expect(button(dialog, 'Enable')).toBeEnabled();
    }
    // A toast holds the text too, also while it waits under the dialog.
    await expect(page.getByText(FAILURE)).toHaveCount(1);
    await expect(unchecked(page)).toHaveCount(10);
    await expectInButtonRow(dialog, 'Cancel');

    await button(dialog, 'Cancel').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(FAILURE)).toHaveCount(0);
  });
}

test('the dialog shows the message of a failure in Spanish', async ({ page }) => {
  expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
  try {
    await stubPush(page, { broken: true });
    await page.goto(`${URL_BASE}/settings`);
    const section = page.getByRole('region', { name: 'Enviar notificación cuando...', exact: true });
    await section.getByRole('checkbox', { name: 'Avisar en este navegador', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Antes de activar las notificaciones', exact: true });
    await button(dialog, 'Activar').click();
    await expect(dialog.getByRole('alert')).toHaveText('La solicitud no se completó. Inténtalo de nuevo.');
    await expectInButtonRow(dialog, 'Cancelar');
  } finally {
    await stack.call('PATCH', '/settings', { language: 'en' });
  }
});

test('a save with no dialog that fails shows a toast, and keeps the types', async ({ page }) => {
  await stubPush(page);
  await page.goto(`${URL_BASE}/settings`);
  expect(await enable(page, 'Completed')).toEqual({ events: ['available'] });
  await failSave(page);
  await checkbox(page, 'A title is stuck').click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText(FAILURE, { exact: true })).toBeVisible();
  await expect(enableDialog(page)).toHaveCount(0);
  await expectChecked(page, false, false, true, false, false, false, false, false, false, false);
});

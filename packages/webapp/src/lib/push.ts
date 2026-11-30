import { alert } from 'nebula';
import { t } from '../i18n/index.ts';
import { api } from './api.ts';
import { describeError } from './format.ts';

// The browser has these only with HTTPS or on localhost.
export const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export const save = (subscription: PushSubscription) => api('/push/subscriptions', { method: 'POST', body: subscription.toJSON() });

// Asks for the permission, and subscribes this browser when the user allows it. It must start in a click, because the
// browser asks only then. Returns the answer of the user.
export async function subscribe(publicKey?: string) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission;
  const applicationServerKey = publicKey ?? (await api<{ publicKey: string }>('/push')).publicKey;
  await navigator.serviceWorker.register(new URL('sw.js', document.baseURI));
  const registration = await navigator.serviceWorker.ready;
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  await save(await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }));
  return permission;
}

// An add of a series turns its bell on, so the page asks then. A user who answered before is not asked again.
export function askNotifications() {
  if (!supported() || Notification.permission !== 'default') return;
  subscribe().catch((error) => alert.danger(t('The request did not complete.'), describeError(error), { timeout: 0 }));
}

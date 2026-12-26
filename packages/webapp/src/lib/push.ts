import type { WebhookEventType } from '@ladarr/shared/enums';
import { alert } from 'nebula';
import { t } from '../i18n/index.ts';
import { api } from './api.ts';
import { describeError } from './format.ts';

// The browser has these only with HTTPS or on localhost.
export const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// With no events, the server keeps the types that it has, or it takes the titles with the bell.
export const save = (subscription: PushSubscription, events?: WebhookEventType[]) =>
  api<{ events: WebhookEventType[] }>('/push/subscriptions', { method: 'POST', body: { ...subscription.toJSON(), events } });

// Asks for the permission, and subscribes this browser when the user allows it. It must start in a click, because the
// browser asks only then. Returns the answer of the user.
export async function subscribe(publicKey?: string, events?: WebhookEventType[]) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission;
  const applicationServerKey = publicKey ?? (await api<{ publicKey: string }>('/push')).publicKey;
  await navigator.serviceWorker.register(new URL('sw.js', document.baseURI));
  const registration = await navigator.serviceWorker.ready;
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  await save(await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }), events);
  return permission;
}

// An add of a series turns its bell on, so the page asks then. A user who answered before is not asked again.
export function askNotifications() {
  if (!supported() || Notification.permission !== 'default') return;
  subscribe().catch((error) => alert.danger(t('The request did not complete.'), describeError(error), { timeout: 0 }));
}

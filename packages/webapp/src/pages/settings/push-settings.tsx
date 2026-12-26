import type { WebhookEventType } from '@ladarr/shared/enums';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Checkbox, Section } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { save, subscribe, supported } from '../../lib/push.ts';
import { EVENT_LABELS } from './webhook-settings.tsx';

const LABELS: Record<WebhookEventType, string> = {
  ...EVENT_LABELS,
  stuck: 'A title is stuck',
  upgraded: 'A title is upgraded',
  torrent_deleted: 'A torrent is deleted and needs a replacement',
};
const DESCRIPTIONS: Record<WebhookEventType, string> = {
  stuck: 'A problem stops the search, the download, or the import of a title.',
  available: 'ladarr adds a downloaded file of any title to the library.',
  title_downloaded: 'ladarr downloads a movie, or a new episode of a series, that has the bell on.',
  upgraded: 'ladarr replaces a file in the library with a better file.',
  torrent_deleted: 'The tracker deletes a torrent, and ladarr searches for a replacement.',
};
const TYPES = Object.keys(LABELS) as WebhookEventType[];

const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();

// The key of a subscription, as the server writes its own.
const keyOf = (subscription: PushSubscription) =>
  btoa(String.fromCharCode(...new Uint8Array(subscription.options.applicationServerKey!)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

// The types of notice that this browser receives. The browser has a subscription while one or more are on.
export function PushSettings() {
  const { data, error, refetch: reload } = useQuery<{ publicKey: string }>({ queryKey: ['/push'] });
  const [events, setEvents] = useState<WebhookEventType[]>([]);
  const [blocked, setBlocked] = useState(() => supported() && Notification.permission === 'denied');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const publicKey = data?.publicKey;

  // A restore or a reset changes the data of the server. A subscription with its key goes to it again, and one with an
  // old key is of no use.
  useEffect(() => {
    if (!publicKey || !supported()) return;
    void (async () => {
      const subscription = await current();
      if (!subscription) return;
      if (keyOf(subscription) !== publicKey) return void (await subscription.unsubscribe());
      setEvents((await save(subscription)).events);
    })().catch(() => setFailed(true));
  }, [publicKey]);

  async function disable() {
    const subscription = await current();
    if (subscription) {
      await api('/push/subscriptions', { method: 'DELETE', body: { endpoint: subscription.endpoint } });
      await subscription.unsubscribe();
    }
    setEvents([]);
  }

  async function enable(next: WebhookEventType[]) {
    // With no type on, nothing can wait before subscribe: the browser asks for the permission only in a click.
    const subscription = events.length ? await current() : undefined;
    if (subscription) await save(subscription, next);
    else {
      const permission = await subscribe(publicKey, next);
      if (permission !== 'granted') return setBlocked(permission === 'denied');
    }
    setEvents(next);
  }

  async function change(next: WebhookEventType[]) {
    setFailed(false);
    setPending(true);
    try {
      await (next.length ? enable(next) : disable());
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  const disabled = !publicKey || !supported() || blocked || pending;

  return (
    <Section
      title={t('Send notification when...')}
      action={<Checkbox aria-label={t('Notify this browser')} checked={TYPES.every((type) => events.includes(type))} disabled={disabled} onCheckedChange={(on) => void change(on ? TYPES : [])} />}
    >
      {failed && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
      {error && !data ? (
        <LoadFailed onRetry={reload} />
      ) : (
        TYPES.map((type) => (
          <Checkbox
            key={type}
            label={t(LABELS[type])}
            description={t(DESCRIPTIONS[type])}
            checked={events.includes(type)}
            disabled={disabled}
            onCheckedChange={(on) => void change(TYPES.filter((item) => (item === type ? on : events.includes(item))))}
          />
        ))
      )}
    </Section>
  );
}

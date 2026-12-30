import type { WebhookEventType } from '@ladarr/shared/enums';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button, Checkbox, List, Modal, Row, Section, Text } from 'nebula';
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
  available: 'ladarr adds a downloaded movie, or a complete series, to the library.',
  title_downloaded: 'ladarr downloads a movie, or a new episode of a series, that has the bell on.',
  upgraded: 'ladarr replaces a file in the library with a better file.',
  torrent_deleted: 'The tracker deletes a torrent, and ladarr searches for a replacement.',
  ratio_held: 'A ratio rule holds downloads.',
  ratio_released: 'ladarr releases held downloads.',
  ratio_error: 'An action of the ratio fails, or a download client stops to answer or answers again.',
  freeleech_ending: 'A freeleech ends in one hour.',
};
const TYPES = Object.keys(LABELS) as WebhookEventType[];

const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();

// The key of a subscription, as the server writes its own.
const keyOf = (subscription: PushSubscription) =>
  btoa(String.fromCharCode(...new Uint8Array(subscription.options.applicationServerKey!)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

// What the user does to let the browser receive notices. Some browsers block them until a setting changes.
function steps() {
  const enableStep = t('Select "Enable".');
  const allow = t('When the browser asks for permission, select "Allow".');
  if ('brave' in navigator) {
    return [t('Type brave://settings/privacy in the address bar.'), t('Turn on "Use Google services for push messaging".'), t('Restart Brave.'), t('Open this window again.'), enableStep, allow];
  }
  const agent = navigator.userAgent;
  if (/Safari\//.test(agent) && !/Chrome\/|iPhone|iPad|iPod/.test(agent)) {
    return [t('Select Safari > Settings > Websites > Notifications.'), t('Make sure that "Allow websites to ask for permission to send notifications" is selected.'), enableStep, allow];
  }
  return [enableStep, allow];
}

// The types of notice that this browser receives. The browser has a subscription while one or more are on.
export function PushSettings() {
  const { data, error, refetch: reload } = useQuery<{ publicKey: string }>({ queryKey: ['/push'] });
  const [events, setEvents] = useState<WebhookEventType[]>([]);
  const [blocked, setBlocked] = useState(() => supported() && Notification.permission === 'denied');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // The types that wait while the user reads the steps.
  const [asking, setAsking] = useState<WebhookEventType[]>();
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
      if (permission !== 'granted') {
        setBlocked(permission === 'denied');
        return setFailed(true);
      }
    }
    setEvents(next);
    setAsking(undefined);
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

  // The first type subscribes the browser, so the user reads the steps before that.
  const select = (next: WebhookEventType[]) => (next.length && !events.length ? setAsking(next) : void change(next));

  function close() {
    setAsking(undefined);
    setFailed(false);
  }

  const disabled = !publicKey || !supported() || blocked || pending;

  return (
    <Section
      title={t('Send notification when...')}
      action={<Checkbox aria-label={t('Notify this browser')} checked={TYPES.every((type) => events.includes(type))} disabled={disabled} onCheckedChange={(on) => select(on ? TYPES : [])} />}
    >
      {failed && !asking && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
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
            onCheckedChange={(on) => select(TYPES.filter((item) => (item === type ? on : events.includes(item))))}
          />
        ))
      )}
      <Modal
        open={!!asking}
        onOpenChange={(open) => !open && close()}
        title={t('Before you enable notifications')}
        startActions={
          failed && (
            <div role="alert">
              <Text>{t('The request did not complete. Try again.')}</Text>
            </div>
          )
        }
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              {t('Cancel')}
            </Button>
            {/* The button still takes a click while the modal closes, when asking is gone. */}
            <Button pending={pending} onClick={() => asking && void change(asking)}>
              {t('Enable')}
            </Button>
          </>
        }
      >
        <List>
          {steps().map((step, index) => (
            <Row key={step}>{`${index + 1}. ${step}`}</Row>
          ))}
        </List>
      </Modal>
    </Section>
  );
}

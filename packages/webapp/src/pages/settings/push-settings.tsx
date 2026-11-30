import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Checkbox, Section } from 'nebula';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/load-failed.tsx';
import { t } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { save, subscribe, supported } from '../../lib/push.ts';

const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();

// The key of a subscription, as the server writes its own.
const keyOf = (subscription: PushSubscription) =>
  btoa(String.fromCharCode(...new Uint8Array(subscription.options.applicationServerKey!)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

// The notices of the titles with the bell in this browser. The control is on when the browser has a subscription.
export function PushSettings() {
  const { data, error, refetch: reload } = useQuery<{ publicKey: string }>({ queryKey: ['/push'] });
  const [subscribed, setSubscribed] = useState(false);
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
      await save(subscription);
      setSubscribed(true);
    })().catch(() => setFailed(true));
  }, [publicKey]);

  async function enable() {
    const permission = await subscribe(publicKey);
    if (permission !== 'granted') return setBlocked(permission === 'denied');
    setSubscribed(true);
  }

  async function disable() {
    const subscription = await current();
    if (subscription) {
      await api('/push/subscriptions', { method: 'DELETE', body: { endpoint: subscription.endpoint } });
      await subscription.unsubscribe();
    }
    setSubscribed(false);
  }

  async function change(on: boolean) {
    setFailed(false);
    setPending(true);
    try {
      await (on ? enable() : disable());
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <Section title={t('Browser notifications')}>
      {failed && <Alert tone="danger">{t('The request did not complete. Try again.')}</Alert>}
      {error && !data ? (
        <LoadFailed onRetry={reload} />
      ) : (
        <Checkbox label={t('Notify this browser')} checked={subscribed} disabled={!publicKey || !supported() || blocked || pending} onCheckedChange={(on) => void change(on)} />
      )}
    </Section>
  );
}

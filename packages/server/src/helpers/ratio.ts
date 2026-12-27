import type { RatioPurchase } from '@ladarr/shared/types';
import type { RatioRule } from '../types.ts';

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_NAME = 100;
const MAX_FREELEECH_HOURS = 720;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// A domain, or the domain of a pasted announce address, so a passkey is never stored. Null when the text is neither.
export function toDomain(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim().toLowerCase();
  if (text.includes('/')) {
    try {
      text = new URL(text).hostname;
    } catch {
      return null;
    }
  }
  return DOMAIN.test(text) ? text : null;
}

export function parseDomains(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const domains = value.map(toDomain);
  return domains.includes(null) ? null : [...new Set(domains as string[])];
}

// The fields of a rule. A change has some of them only, and the other fields come from the rule.
export function parseRule(body: unknown, existing?: RatioRule): { rule: Omit<RatioRule, 'id' | 'state'> } | { invalid: string } {
  if (!isObject(body)) return { invalid: 'name' };
  const input: Record<string, unknown> = { byBuffer: false, action: 'throttle', enabled: true, ...existing, ...body };
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > MAX_NAME) return { invalid: 'name' };
  const domains = parseDomains(input.domains);
  if (!domains) return { invalid: 'domains' };
  const { holdBelow, releaseAbove, byBuffer, action, enabled } = input;
  if (typeof holdBelow !== 'number' || !Number.isFinite(holdBelow) || holdBelow <= 0) return { invalid: 'holdBelow' };
  if (typeof releaseAbove !== 'number' || !Number.isFinite(releaseAbove) || releaseAbove <= holdBelow) return { invalid: 'releaseAbove' };
  if (typeof byBuffer !== 'boolean') return { invalid: 'byBuffer' };
  if (action !== 'throttle' && action !== 'stop') return { invalid: 'action' };
  if (typeof enabled !== 'boolean') return { invalid: 'enabled' };
  return { rule: { name, domains, holdBelow, releaseAbove, byBuffer, action, enabled } };
}

// The first domain that is equal to, under, or over a domain of one of the rules.
export const takenDomain = (domains: string[], rules: RatioRule[]) =>
  domains.find((domain) => rules.some((rule) => rule.domains.some((own) => domain === own || domain.endsWith(`.${own}`) || own.endsWith(`.${domain}`))));

export type QuotaChange = { addPurchases: Omit<RatioPurchase, 'at'>[]; deletePurchases: string[]; freeleechHours?: number | null };

export function parseQuota(body: unknown): { change: QuotaChange } | { invalid: string } {
  const input = isObject(body) ? body : {};
  const { addPurchases = [], deletePurchases = [], freeleechHours } = input;
  const purchase = (item: unknown) => isObject(item) && typeof item.id === 'string' && item.id !== '' && Number.isSafeInteger(item.bytes) && item.bytes !== 0;
  if (!Array.isArray(addPurchases) || !addPurchases.every(purchase)) return { invalid: 'addPurchases' };
  if (!Array.isArray(deletePurchases) || !deletePurchases.every((id) => typeof id === 'string')) return { invalid: 'deletePurchases' };
  const hours = freeleechHours === undefined || freeleechHours === null || (Number.isInteger(freeleechHours) && (freeleechHours as number) >= 1 && (freeleechHours as number) <= MAX_FREELEECH_HOURS);
  if (!hours) return { invalid: 'freeleechHours' };
  const added = (addPurchases as Omit<RatioPurchase, 'at'>[]).map(({ id, bytes }) => ({ id, bytes }));
  return { change: { addPurchases: added, deletePurchases: deletePurchases as string[], freeleechHours: freeleechHours as number | null | undefined } };
}

// The purchases after a change. A purchase with an ID that is there already is not added again, so a second send is safe.
export function changePurchases(purchases: RatioPurchase[], { addPurchases, deletePurchases }: QuotaChange, at: number) {
  const next = purchases.filter((purchase) => !deletePurchases.includes(purchase.id));
  for (const purchase of addPurchases) if (!next.some((item) => item.id === purchase.id)) next.push({ ...purchase, at });
  return next;
}

import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { log } from '../../../../core/log.ts';
import { changePurchases, parseQuota, toDomain } from '../../../../helpers/ratio.ts';
import type { RatioService } from '../../../../types.ts';

const HOUR_MS = 3_600_000;

// The purchases and the freeleech of one tracker change in one operation.
export function ratioTrackerUpdate(ratio: RatioService): RequestHandler<{ domain: string }> {
  return async (req, res) => {
    const invalid = (field: string) => void res.status(400).json({ error: 'invalid_quota', field });
    const domain = toDomain(req.params.domain);
    if (!domain) return invalid('domain');
    const result = parseQuota(req.body);
    if ('invalid' in result) return invalid(result.invalid);
    const at = Date.now();
    const current = db.data.ratio.trackers[domain] ?? { purchases: [], freeleech: null };
    const purchases = changePurchases(current.purchases, result.change, at);
    if (purchases.reduce((sum, purchase) => sum + purchase.bytes, 0) < 0) return invalid('purchases');
    const { freeleechHours } = result.change;
    const freeleech = freeleechHours === undefined ? current.freeleech : freeleechHours === null ? null : { from: at, until: at + freeleechHours * HOUR_MS };
    const tracker = (db.data.ratio.trackers[domain] = { purchases, freeleech });
    await db.write();
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.json({ tracker });
  };
}

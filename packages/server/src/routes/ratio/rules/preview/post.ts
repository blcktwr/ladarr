import type { RequestHandler } from 'express';
import { parseDomains } from '../../../../helpers/ratio.ts';
import type { RatioService } from '../../../../types.ts';

export function ratioRulePreview(ratio: RatioService): RequestHandler {
  return (req, res) => {
    const domains = parseDomains(req.body?.domains);
    if (!domains) return void res.status(400).json({ error: 'invalid_rule', field: 'domains' });
    res.json(ratio.preview(domains));
  };
}

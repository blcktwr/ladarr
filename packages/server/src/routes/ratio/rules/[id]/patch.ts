import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { log } from '../../../../core/log.ts';
import { parseRule, takenDomain } from '../../../../helpers/ratio.ts';
import type { RatioService } from '../../../../types.ts';

export function ratioRuleUpdate(ratio: RatioService): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const rule = db.data.ratio.rules.find((item) => item.id === req.params.id);
    if (!rule) return void res.status(404).json({ error: 'not_found' });
    const result = parseRule(req.body, rule);
    if ('invalid' in result) return void res.status(400).json({ error: 'invalid_rule', field: result.invalid });
    const domain = takenDomain(result.rule.domains, db.data.ratio.rules.filter((item) => item !== rule));
    if (domain) return void res.status(409).json({ error: 'domain_taken', domain });
    Object.assign(rule, result.rule);
    await db.write();
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.json({ rule });
  };
}

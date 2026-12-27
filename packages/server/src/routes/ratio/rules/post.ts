import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { db } from '../../../core/db.ts';
import { log } from '../../../core/log.ts';
import { parseRule, takenDomain } from '../../../helpers/ratio.ts';
import type { RatioRule, RatioService } from '../../../types.ts';

export function ratioRuleCreate(ratio: RatioService): RequestHandler {
  return async (req, res) => {
    const result = parseRule(req.body);
    if ('invalid' in result) return void res.status(400).json({ error: 'invalid_rule', field: result.invalid });
    const domain = takenDomain(result.rule.domains, db.data.ratio.rules);
    if (domain) return void res.status(409).json({ error: 'domain_taken', domain });
    const rule: RatioRule = { id: randomUUID(), ...result.rule, state: 'ok' };
    db.data.ratio.rules.push(rule);
    await db.write();
    void ratio.evaluate().catch((error) => log.error('ratio evaluation failed', { error }));
    res.status(201).json({ rule });
  };
}

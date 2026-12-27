import type { RequestHandler } from 'express';
import type { RatioService } from '../../types.ts';

export function ratioGet(ratio: RatioService): RequestHandler {
  return (_req, res) => void res.json(ratio.view());
}

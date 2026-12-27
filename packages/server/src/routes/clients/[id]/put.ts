import { db } from '../../../core/db.ts';
import type { RequestHandler } from 'express';
import { parse, view } from '../../../helpers/clients.ts';
import { clientUrl } from '../../../library/downloads/qbittorrent.ts';
import type { RatioService } from '../../../types.ts';

export function clientsUpdate({ onChange = () => {}, ratio }: { onChange?: () => void; ratio?: RatioService } = {}): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const config = db.data.downloadClients.find((item) => item.id === req.params.id);
    if (!config) return void res.status(404).json({ error: 'not_found' });
    const result = parse(req.body, config);
    if ('invalid' in result) return void res.status(400).json({ error: 'invalid_setting', field: result.invalid });
    const change = async () => {
      Object.assign(config, result.config);
      await db.write();
    };
    // A client that goes off or moves releases its torrents first.
    const leaves = (config.enabled && !result.config.enabled) || clientUrl(config) !== clientUrl(result.config);
    await (ratio && leaves ? ratio.suspend(config.id, change) : change());
    onChange();
    res.json({ client: view(config) });
  };
}

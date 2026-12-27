import { db } from '../../../core/db.ts';
import type { RequestHandler } from 'express';
import type { RatioService } from '../../../types.ts';

// The downloads of a client that is gone stay in the queue. The poller marks their numbers as old, as it does for a client that is off.
export function clientsDelete({ onChange = () => {}, ratio }: { onChange?: () => void; ratio?: RatioService } = {}): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const { id } = req.params;
    if (!db.data.downloadClients.some((item) => item.id === id)) return void res.status(404).json({ error: 'not_found' });
    const remove = async () => {
      db.data.downloadClients = db.data.downloadClients.filter((item) => item.id !== id);
      await db.write();
    };
    // The ratio releases the torrents of the client while ladarr still has it.
    await (ratio ? ratio.suspend(id, remove) : remove());
    onChange();
    res.status(204).end();
  };
}

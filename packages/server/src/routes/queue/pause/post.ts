import type { RequestHandler } from 'express';
import { db } from '../../../core/db.ts';
import { isActive } from '../../../library/downloads/queue.ts';
import * as steps from '../../../library/downloads/steps.ts';
import type { Queue } from '../../../types.ts';

// The user pauses the queue, or starts it again. Running work ends, and no new work starts.
export function queuePausePost(queue: Queue): RequestHandler {
  return (req, res) => {
    const paused = (req.body ?? {}).paused;
    if (typeof paused !== 'boolean') return void res.status(400).json({ error: 'invalid_request' });
    if (paused !== db.data.queuePaused) steps.writeAll(Object.values(db.data.queue).filter(isActive), paused ? steps.byUser.pausedQueue() : steps.byUser.resumedQueue());
    queue.setPaused(paused);
    res.json({ paused });
  };
}

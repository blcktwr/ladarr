import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { subtitlesSearchJob } from '../../../../jobs/subtitles-search.ts';
import type { EnqueueInput, Job, Title } from '../../../../types.ts';

// A search that the user asks for runs before the automatic ones.
export function librarySubtitlesSearch({ enqueue }: { enqueue: (input: EnqueueInput) => Job }): RequestHandler<{ key: string }> {
  return (_req, res) => {
    const title: Title = res.locals.title;
    const files = Object.values(db.data.files).filter((file) => file.titleKey === title.key && !file.missing);
    for (const file of files) enqueue({ ...subtitlesSearchJob(file.id), priority: true });
    res.status(202).json({ targets: files.length });
  };
}

import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';

// A profile that a title or a default uses stays: the search would change its languages without a word.
export function languageProfileDelete(): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const id = req.params.id;
    if (!Object.hasOwn(db.data.languageProfiles, id)) return void res.status(404).json({ error: 'not_found' });
    const titles = Object.values(db.data.titles).filter((title) => title.languageProfile === id).length;
    if (titles) return void res.status(409).json({ error: 'profile_in_use', titles });
    if (Object.values(db.data.settings.subtitles.defaultProfiles).includes(id)) return void res.status(409).json({ error: 'profile_is_default' });
    delete db.data.languageProfiles[id];
    await db.write();
    res.status(204).end();
  };
}

import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { parseLanguageProfile } from '../../../../helpers/subtitles.ts';

export function languageProfileUpdate(): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const id = req.params.id;
    if (!Object.hasOwn(db.data.languageProfiles, id)) return void res.status(404).json({ error: 'not_found' });
    const profile = parseLanguageProfile(req.body);
    if ('invalid' in profile) return void res.status(400).json({ error: 'invalid_profile', field: profile.invalid });
    db.data.languageProfiles[id] = { id, ...profile };
    await db.write();
    res.json({ profile: db.data.languageProfiles[id] });
  };
}

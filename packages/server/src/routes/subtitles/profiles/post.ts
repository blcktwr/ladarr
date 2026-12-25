import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { db } from '../../../core/db.ts';
import { parseLanguageProfile } from '../../../helpers/subtitles.ts';

export function languageProfileCreate(): RequestHandler {
  return async (req, res) => {
    const profile = parseLanguageProfile(req.body);
    if ('invalid' in profile) return void res.status(400).json({ error: 'invalid_profile', field: profile.invalid });
    const id = randomUUID();
    db.data.languageProfiles[id] = { id, ...profile };
    await db.write();
    res.status(201).json({ profile: db.data.languageProfiles[id] });
  };
}

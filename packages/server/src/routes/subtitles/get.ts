import type { SubtitlesResponse } from '@ladarr/shared/types';
import type { RequestHandler } from 'express';
import { db } from '../../core/db.ts';
import { providerView } from '../../helpers/subtitles.ts';
import { providers } from '../../subtitles/providers/index.ts';

export function subtitlesGet(): RequestHandler {
  return (_req, res) => {
    res.json({
      profiles: Object.values(db.data.languageProfiles),
      providers: Object.keys(db.data.subtitleProviders).map(providerView),
      kinds: providers.map(({ id, name, media, fields }) => ({ id, name, media, fields })),
    } satisfies SubtitlesResponse);
  };
}

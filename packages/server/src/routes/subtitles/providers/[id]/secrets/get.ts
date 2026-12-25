import type { RequestHandler } from 'express';
import { db } from '../../../../../core/db.ts';
import { providerView } from '../../../../../helpers/subtitles.ts';

// The edit form shows the saved secrets of a provider. The list and the answers to a change never hold them.
export function subtitleProviderSecretsGet(): RequestHandler<{ id: string }> {
  return (req, res) => {
    const { id } = req.params;
    if (!Object.hasOwn(db.data.subtitleProviders, id)) return void res.status(404).json({ error: 'not_found' });
    const saved = db.data.subtitleProviders[id]!;
    res.json(Object.fromEntries(providerView(id).secrets.map((key) => [key, saved[key]])));
  };
}

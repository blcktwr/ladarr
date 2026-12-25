import type { RequestHandler } from 'express';
import { db } from '../../../../core/db.ts';
import { isObject } from '../../../../helpers/library.ts';
import { providerView } from '../../../../helpers/subtitles.ts';
import { providers } from '../../../../subtitles/providers/index.ts';

// Adds a provider, or changes its values.
export function subtitleProviderUpdate(): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const provider = providers.find((item) => item.id === req.params.id);
    if (!provider) return void res.status(404).json({ error: 'not_found' });
    if (!isObject(req.body)) return void res.status(400).json({ error: 'invalid_provider' });
    const values = { ...db.data.subtitleProviders[provider.id] };
    for (const [key, value] of Object.entries(req.body)) {
      const field = provider.fields.find((item) => item.key === key);
      if (!field || typeof value !== (field.type === 'switch' ? 'boolean' : 'string')) return void res.status(400).json({ error: 'invalid_provider', field: key });
      // The page never has a saved secret, so an empty one keeps it.
      if (!field.secret || value !== '') values[key] = value as string | boolean;
    }
    db.data.subtitleProviders[provider.id] = values;
    await db.write();
    res.json({ provider: providerView(provider.id) });
  };
}

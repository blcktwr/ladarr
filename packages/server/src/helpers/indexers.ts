import type { IndexerTestResult } from '@ladarr/shared/types';
import { DEFAULT_RELEASE_DAY_MINUTES, DEFAULT_RSS_MINUTES, validReleaseDayMinutes, validRssMinutes } from '@ladarr/shared/indexers';
import type { Response } from 'express';
import { DEFAULT_DELAY_SECONDS, MAX_DELAY_SECONDS, identity, isCategoryList, isLanguageList, isObject, newHealth, parsePush } from '../library/grab/indexers.ts';
import { IndexerError } from '../library/grab/torznab.ts';
import { db } from '../core/db.ts';
import type { IndexerApp } from '@ladarr/shared/enums';
import type { Db, Finder, Indexer, IndexerService, Parsed } from '../types.ts';

export const invalidSetting = (res: Response, field: string) => void res.status(400).json({ error: 'invalid_setting', field });
export const exists = (parsed: Parsed, id?: number) =>
  Object.values(db.data.indexers).some((item) => item.id !== id && identity(item.baseUrl, item.apiPath) === identity(parsed.baseUrl, parsed.apiPath));

// The form of Settings. An indexer that the user adds serves both apps. The categories are the ones that the user selects, and no categories means every category.
// An indexer that exists keeps its key when the body leaves the key out, because the list does not hold the key.
export function parseManual(body: unknown, existing?: Indexer): { parsed: Record<IndexerApp, Parsed>; delaySeconds: number; releaseDayMinutes: number; rssMinutes: number; preferredLanguages: string[]; rejectZeroSeeders: boolean } | { invalid: string } {
  if (!isObject(body)) return { invalid: 'body' };
  // Torznab is the only type for now. Newznab is Usenet, and ladarr does not use Usenet.
  if (body.type !== 'torznab') return { invalid: 'type' };
  const delaySeconds = body.delaySeconds ?? existing?.delaySeconds ?? DEFAULT_DELAY_SECONDS;
  if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds < 0 || delaySeconds > MAX_DELAY_SECONDS) return { invalid: 'delaySeconds' };
  const releaseDayMinutes = body.releaseDayMinutes === undefined ? existing?.releaseDayMinutes ?? DEFAULT_RELEASE_DAY_MINUTES : body.releaseDayMinutes;
  if (!validReleaseDayMinutes(releaseDayMinutes)) return { invalid: 'releaseDayMinutes' };
  const rssMinutes = body.rssMinutes === undefined ? existing?.rssMinutes ?? DEFAULT_RSS_MINUTES : body.rssMinutes;
  if (!validRssMinutes(rssMinutes)) return { invalid: 'rssMinutes' };
  const rejectZeroSeeders = body.rejectZeroSeeders ?? existing?.rejectZeroSeeders ?? false;
  if (typeof rejectZeroSeeders !== 'boolean') return { invalid: 'rejectZeroSeeders' };
  const languages = body.preferredLanguages === undefined ? (existing?.preferredLanguages ?? []) : body.preferredLanguages;
  if (!isLanguageList(languages)) return { invalid: 'preferredLanguages' };
  const categories = body.categories ?? [];
  if (!isCategoryList(categories)) return { invalid: 'categories' };
  for (const flag of ['enableRss', 'enableAutomaticSearch', 'enableInteractiveSearch']) if (body[flag] !== undefined && typeof body[flag] !== 'boolean') return { invalid: flag };
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!apiKey && !existing) return { invalid: 'apiKey' };
  const parsed = {} as Record<IndexerApp, Parsed>;
  for (const app of ['sonarr', 'radarr'] as const) {
    const result = parsePush(app, {
      implementation: 'Torznab',
      name: typeof body.name === 'string' ? body.name.trim() : body.name,
      enableRss: body.enableRss,
      enableAutomaticSearch: body.enableAutomaticSearch,
      enableInteractiveSearch: body.enableInteractiveSearch,
      fields: [
        { name: 'baseUrl', value: body.baseUrl },
        { name: 'apiKey', value: apiKey },
        { name: 'categories', value: categories },
        { name: 'animeCategories', value: [] },
      ],
    });
    if ('errors' in result) return { invalid: result.errors[0]!.propertyName };
    parsed[app] = result;
  }
  return { parsed, delaySeconds, releaseDayMinutes, rssMinutes, preferredLanguages: [...new Set(languages)], rejectZeroSeeders };
}

// A longer delay counts from the start of the last request, so the next request moves back.
export function setDelay(indexer: Indexer, delaySeconds: number) {
  if (delaySeconds > indexer.delaySeconds && indexer.nextRequestAt > 0) indexer.nextRequestAt += (delaySeconds - indexer.delaySeconds) * 1000;
  indexer.delaySeconds = delaySeconds;
}

export function setReleaseDayMinutes(indexer: Indexer, minutes: number, reschedule?: Finder['rescheduleReleaseDay']) {
  const previous = indexer.releaseDayMinutes ?? DEFAULT_RELEASE_DAY_MINUTES;
  indexer.releaseDayMinutes = minutes;
  if (previous !== minutes) reschedule?.(indexer);
}

// Asks the indexer for its capabilities. It saves nothing.
export async function probe(service: IndexerService, indexer: Indexer): Promise<IndexerTestResult> {
  try {
    const caps = await service.test(indexer);
    return { ok: true as const, categories: caps.categories };
  } catch (error) {
    if (!(error instanceof IndexerError)) throw error;
    return { ok: false as const, code: error.code };
  }
}

// A record that is not saved. Its ID is 0, so the limiter does not hold the request.
export const draft = (parsed: Parsed, apiKey: string): Indexer => ({ id: 0, baseUrl: parsed.baseUrl, apiPath: parsed.apiPath, apiKey, delaySeconds: 0, preferredLanguages: [], nextRequestAt: 0, push: {}, caps: null, capsAt: 0, health: newHealth() });

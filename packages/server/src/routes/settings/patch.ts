import { db } from '../../core/db.ts';
import { COUNTRIES } from '@ladarr/shared/countries';
import type { SettingsSaved } from '@ladarr/shared/types';
import type { RequestHandler } from 'express';
import { isBanned } from '../../helpers/banned.ts';
import { templateProblem } from '../../library/naming.ts';
import type { Db, Settings } from '../../types.ts';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isSwitch = (value: unknown) => typeof value === 'boolean';
const isPositive = (value: unknown) => isNumber(value) && value > 0;

// The values that each parameter of a sync tool takes.
const SYNC_PARAMETERS: Record<'alass' | 'ffsubsync' | 'lapse', Record<string, (value: unknown) => boolean>> = {
  alass: { splitPenalty: (value) => isNumber(value) && value >= 0 && value <= 1000, noSplit: isSwitch, fixFramerate: isSwitch },
  ffsubsync: { maxOffsetSeconds: isPositive, fixFramerate: isSwitch, gss: isSwitch },
  lapse: { confidence: isPositive, minShiftMs: (value) => isNumber(value) && value >= 0, snap: isSwitch },
};

// Returns the changes to apply, or the name of the first field that is not valid.
function parseChanges(body: unknown): Partial<Settings> | { invalid: string } {
  if (!isObject(body)) return { invalid: 'body' };
  const changes: Partial<Settings> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'language' && (value === 'en' || value === 'es')) changes.language = value;
    else if (key === 'theme' && (value === 'dark' || value === 'light')) changes.theme = value;
    else if (key === 'timeZone' && isTimeZone(value)) changes.timeZone = value;
    else if (key === 'autoUpdate' && typeof value === 'boolean') changes.autoUpdate = value;
    else if (key === 'naming' && isObject(value) && !templateProblem('movie', value.movie) && !templateProblem('episode', value.episode)) {
      changes.naming = { movie: (value.movie as string).trim(), episode: (value.episode as string).trim() };
    } else if (key === 'audio' && value === null) changes.audio = null;
    else if (
      key === 'audio' &&
      isObject(value) &&
      typeof value.language === 'string' &&
      /^[a-z]{2,3}$/.test(value.language) &&
      typeof value.strict === 'boolean'
    ) {
      changes.audio = { language: value.language, strict: value.strict };
    } else if (key === 'cache' && isObject(value) && Object.entries(value).every(([kind, on]) => (kind === 'images' || kind === 'data') && typeof on === 'boolean')) {
      changes.cache = { ...db.data.settings.cache, ...(value as Partial<Settings['cache']>) };
    } else if (key === 'autoUpgrade' && isObject(value) && Object.entries(value).every(([name, on]) => Object.hasOwn(db.data.settings.autoUpgrade, name) && typeof on === 'boolean')) {
      changes.autoUpgrade = { ...db.data.settings.autoUpgrade, ...(value as Partial<Settings['autoUpgrade']>) };
    } else if (key === 'bannedLanguages' && Array.isArray(value) && value.every((code) => typeof code === 'string' && /^[a-z]{2}$/.test(code))) {
      changes.bannedLanguages = value;
    } else if (key === 'languageCountries' && Array.isArray(value) && value.every((code) => typeof code === 'string' && Object.hasOwn(COUNTRIES, code))) {
      changes.languageCountries = value;
    } else if (key === 'defaultRoots' && isObject(value)) {
      const roots = { ...db.data.settings.defaultRoots };
      for (const type of ['movie', 'tv'] as const) {
        if (!(type in value)) continue;
        const id = value[type];
        // A default must be a saved folder for the same media type.
        if (id !== null && (typeof id !== 'string' || db.data.roots[id]?.mediaType !== type)) return { invalid: `defaultRoots.${type}` };
        roots[type] = id;
      }
      changes.defaultRoots = roots;
    } else if (key === 'subtitles' && isObject(value)) {
      const next = structuredClone(db.data.settings.subtitles);
      for (const [field, item] of Object.entries(value)) {
        if (field === 'sync' && (item === 'alass' || item === 'ffsubsync' || item === 'lapse' || item === 'none')) next.sync = item;
        else if (field === 'utf8' && typeof item === 'boolean') next.utf8 = item;
        else if (field === 'defaultProfiles' && isObject(item)) {
          for (const type of ['movie', 'tv'] as const) {
            if (!(type in item)) continue;
            const id = item[type];
            if (id !== null && (typeof id !== 'string' || !Object.hasOwn(db.data.languageProfiles, id))) return { invalid: `subtitles.defaultProfiles.${type}` };
            next.defaultProfiles[type] = id;
          }
        } else if (Object.hasOwn(SYNC_PARAMETERS, field) && isObject(item)) {
          const tool = field as keyof typeof SYNC_PARAMETERS;
          for (const [name, parameter] of Object.entries(item)) {
            if (!Object.hasOwn(SYNC_PARAMETERS[tool], name) || !SYNC_PARAMETERS[tool][name]!(parameter)) return { invalid: `subtitles.${tool}.${name}` };
            Object.assign(next[tool], { [name]: parameter });
          }
        } else return { invalid: `subtitles.${field}` };
      }
      changes.subtitles = next;
    } else return { invalid: key };
  }
  return changes;
}

export function settingsPatch(): RequestHandler {
  return async (req, res) => {
    const changes = parseChanges(req.body);
    if ('invalid' in changes) return void res.status(400).json({ error: 'invalid_setting', field: changes.invalid });
    Object.assign(db.data.settings, changes);
    // A country with no banned language leaves the list.
    db.data.settings.languageCountries = db.data.settings.languageCountries.filter((country) => COUNTRIES[country]?.some(isBanned));
    await db.write();
    res.json({ settings: db.data.settings } satisfies SettingsSaved);
  };
}

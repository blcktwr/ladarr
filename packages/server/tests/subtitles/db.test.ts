import type { SubtitleSettings } from '@ladarr/shared/types';
import { describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';

const DEFAULTS = {
  sync: 'alass',
  utf8: true,
  defaultProfiles: { movie: null, tv: null },
  alass: { splitPenalty: 7, noSplit: false, fixFramerate: true },
  ffsubsync: { maxOffsetSeconds: 60, fixFramerate: true, gss: false },
  lapse: { confidence: 8, minShiftMs: 0, snap: false },
};

describe('the subtitle data of an older file', () => {
  it('starts with no profile, no provider, and the default settings', () => {
    const data = emptyData();
    const old = data as unknown as Record<string, unknown>;
    delete old.languageProfiles;
    delete old.subtitleProviders;
    delete (data.settings as unknown as Record<string, unknown>).subtitles;
    const next = withDefaults(data);
    expect(next.languageProfiles).toEqual({});
    expect(next.subtitleProviders).toEqual({});
    expect(next.settings.subtitles).toEqual(DEFAULTS);
  });

  it('gives the parameters of the sync tools to a saved setting that has none', () => {
    const data = emptyData();
    const saved = { sync: 'lapse', utf8: false, defaultProfiles: { movie: 'es', tv: null } };
    data.settings.subtitles = structuredClone(saved) as SubtitleSettings;
    expect(withDefaults(data).settings.subtitles).toEqual({ ...DEFAULTS, ...saved });
  });

  it('keeps the saved subtitle data', () => {
    const data = emptyData();
    data.languageProfiles = { es: { id: 'es', name: 'Spanish', languages: ['es'] } };
    data.subtitleProviders = { subdl: { api_key: 'key' } };
    data.settings.subtitles = { ...DEFAULTS, sync: 'none', utf8: false, defaultProfiles: { movie: 'es', tv: null }, lapse: { confidence: 5, minShiftMs: 200, snap: true } };
    const next = withDefaults(structuredClone(data));
    expect(next.languageProfiles).toEqual(data.languageProfiles);
    expect(next.subtitleProviders).toEqual(data.subtitleProviders);
    expect(next.settings.subtitles).toEqual(data.settings.subtitles);
  });
});

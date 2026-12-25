import { releasePoint, normalizeNumbering } from '@ladarr/shared/numbering';
import type { LanguageProfile, ProviderView, SubtitleRow, TitleSubtitles } from '@ladarr/shared/types';
import { db } from '../core/db.ts';
import { languageCode } from '../subtitles/files.ts';
import { providers } from '../subtitles/providers/index.ts';
import { profileOf, subtitleRows } from '../subtitles/records.ts';
import type { Title } from '../types.ts';
import { isObject } from './library.ts';

// The profile of a request body, or the name of the first field that is not valid.
export function parseLanguageProfile(body: unknown): Omit<LanguageProfile, 'id'> | { invalid: 'name' | 'languages' } {
  const { name, languages } = isObject(body) ? body : {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) return { invalid: 'name' };
  const codes = Array.isArray(languages) && languages.every((code) => typeof code === 'string' && languageCode(code) === code) ? (languages as string[]) : [];
  if (!codes.length || new Set(codes).size !== codes.length) return { invalid: 'languages' };
  return { name: name.trim(), languages: codes };
}

// The saved values of a provider. A secret never leaves the server.
export function providerView(id: string): ProviderView {
  const fields = providers.find((provider) => provider.id === id)?.fields ?? [];
  const secret = (key: string) => fields.some((field) => field.key === key && field.secret);
  const saved = Object.entries(db.data.subtitleProviders[id] ?? {});
  return {
    id,
    values: Object.fromEntries(saved.filter(([key]) => !secret(key))),
    secrets: saved.flatMap(([key, value]) => (secret(key) && value ? [key] : [])),
  };
}

// The languages of each file that the search read, and the ones of the profile that it lacks.
export function subtitlesOf(title: Title): TitleSubtitles | null {
  const profile = profileOf(title);
  const files = Object.values(db.data.files).filter((file) => file.titleKey === title.key && !file.missing && file.subtitles);
  if (!profile || !files.length) return null;
  const numbering = normalizeNumbering(title.numbering);
  const rows = files.flatMap((file) => {
    const episode = file.episodes[0];
    const point = episode ? (releasePoint(numbering, episode) ?? episode) : null;
    const at = { season: point?.season ?? null, number: point?.number ?? null };
    return subtitleRows(file, profile).map((row): SubtitleRow => ({ ...at, ...row }));
  });
  return { languages: profile.languages, rows };
}

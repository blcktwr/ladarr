import type { FileSubtitleRow, LanguageProfile } from '@ladarr/shared/types';
import { db } from '../core/db.ts';
import type { MediaFile, Title } from '../types.ts';

export const profileOf = (title: Title) => db.data.languageProfiles[title.languageProfile ?? db.data.settings.subtitles.defaultProfiles[title.mediaType] ?? ''];

// The stage of each search that runs now, by file. A restart forgets it, and the job waits again.
export const subtitlePhases = new Map<string, 'searching' | 'downloading' | 'importing'>();

// The subtitle files that ladarr wrote for a video. Only these move or go with the video.
export const writtenSubtitles = (file: MediaFile) => (file.subtitles ?? []).flatMap((item) => (item.path && item.source !== 'file' ? [item.path] : []));

// The languages of a file that the search read, then the ones of the profile that it lacks.
export function subtitleRows(file: MediaFile, profile: LanguageProfile): FileSubtitleRow[] {
  const found = (file.subtitles ?? []).map(({ language, source, sync }): FileSubtitleRow => ({ language, source, sync: sync ?? null }));
  return [...found, ...profile.languages.filter((language) => !found.some((row) => row.language === language)).map((language): FileSubtitleRow => ({ language, source: null, sync: null }))];
}

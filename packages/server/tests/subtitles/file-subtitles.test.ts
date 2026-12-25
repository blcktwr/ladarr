import type { TimingSync } from '@ladarr/shared/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emptyData } from '../../src/core/db.ts';
import { subtitlesOf } from '../../src/helpers/subtitles.ts';
import { fileRow } from '../../src/library/tools/files.ts';
import type { MediaFile, Title } from '../../src/types.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.close());
beforeEach(() => {
  Object.assign(app.db.data, { languageProfiles: {}, titles: {}, files: {} });
  app.db.data.settings.subtitles = emptyData().settings.subtitles;
});

const file = (extra: Partial<MediaFile> = {}): MediaFile => ({ id: 'film', titleKey: 'movie:2', path: 'film.mkv', sizeBytes: 1, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, ...extra });
const row = (language: string, source: string | null = null, sync: TimingSync | null = null) => ({ language, source, sync });
const profile = (languages: string[], id = `profile-${Object.keys(app.db.data.languageProfiles).length}`) => {
  app.db.data.languageProfiles[id] = { id, name: id, languages };
  return id;
};
const addMovie = (extra: Partial<Title> = {}) => {
  app.db.data.titles['movie:2'] = movie({ rootId: 'movie', ...extra });
};

describe('the subtitles of a file row', () => {
  it('is null when the title does not exist', () => {
    app.db.data.settings.subtitles.defaultProfiles = { movie: profile(['es']), tv: profile(['es']) };
    expect(fileRow(file({ titleKey: 'movie:99', subtitles: [{ language: 'es', source: 'embedded' }] })).subtitles).toBeNull();
    expect(fileRow(file({ titleKey: 'movie:99', subtitles: [] })).subtitles).toBeNull();
  });

  it('is null when the title has no language profile', () => {
    addMovie();
    const read = file({ subtitles: [{ language: 'es', source: 'embedded' }] });
    expect(fileRow(read).subtitles).toBeNull();
    // The default of the other media type does not count.
    app.db.data.settings.subtitles.defaultProfiles = { movie: null, tv: profile(['es']) };
    expect(fileRow(read).subtitles).toBeNull();
    expect(fileRow(file({ subtitles: [] })).subtitles).toBeNull();
  });

  it('is null when no search read the file, with the profile of the title or the default', () => {
    addMovie({ languageProfile: profile(['es']) });
    expect(fileRow(file()).subtitles).toBeNull();
    addMovie({ languageProfile: null });
    app.db.data.settings.subtitles.defaultProfiles = { movie: profile(['es']), tv: null };
    expect(fileRow(file()).subtitles).toBeNull();
  });

  it('gives a row for each item of the file in its order, then a row for each language of the profile that no item has', () => {
    addMovie({ languageProfile: profile(['de', 'en', 'es', 'ja']) });
    const read = file({
      subtitles: [
        { language: 'fr', source: 'file', path: 'film.fr.srt' },
        { language: 'es', source: 'opensubtitlescom', path: 'film.es.srt', sync: 'match' },
        { language: 'en', source: 'embedded' },
        { language: 'it', source: 'subdl', path: 'film.it.srt', sync: 'synced' },
        { language: 'pt', source: 'subdl', path: 'film.pt.srt', sync: 'none' },
      ],
    });
    // A row has the language, the source, and the sync. It has no path.
    expect(fileRow(read).subtitles).toEqual([
      row('fr', 'file'),
      row('es', 'opensubtitlescom', 'match'),
      row('en', 'embedded'),
      row('it', 'subdl', 'synced'),
      row('pt', 'subdl', 'none'),
      row('de'),
      row('ja'),
    ]);
  });

  it('gives each language of the profile, in the order of the profile, when the list of the file is empty', () => {
    addMovie({ languageProfile: profile(['fr', 'es', 'en']) });
    expect(fileRow(file({ subtitles: [] })).subtitles).toEqual([row('fr'), row('es'), row('en')]);
  });

  it('gives no row for a language of the profile that an item has', () => {
    addMovie({ languageProfile: profile(['es', 'en']) });
    expect(fileRow(file({ subtitles: [{ language: 'en', source: 'embedded' }, { language: 'es', source: 'file' }] })).subtitles).toEqual([row('en', 'embedded'), row('es', 'file')]);
  });

  it('uses the profile of the title over the default of its media type', () => {
    app.db.data.settings.subtitles.defaultProfiles = { movie: profile(['es']), tv: profile(['ja']) };
    addMovie();
    expect(fileRow(file({ subtitles: [] })).subtitles).toEqual([row('es')]);
    app.db.data.titles['movie:2']!.languageProfile = profile(['de']);
    expect(fileRow(file({ subtitles: [] })).subtitles).toEqual([row('de')]);

    app.db.data.titles['tv:1'] = title({ rootId: 'tv', episodes: [episode(1, 1)] });
    expect(fileRow(file({ id: 'one', titleKey: 'tv:1', episodes: [{ season: 1, number: 1 }], subtitles: [] })).subtitles).toEqual([row('ja')]);
  });

  it('is the same when the file is missing', () => {
    addMovie({ languageProfile: profile(['es', 'en']) });
    const read = fileRow(file({ missing: true, subtitles: [{ language: 'es', source: 'embedded' }] }));
    expect(read).toMatchObject({ missing: true, subtitles: [row('es', 'embedded'), row('en')] });
    expect(fileRow(file({ missing: true, subtitles: [] })).subtitles).toEqual([row('es'), row('en')]);
    expect(fileRow(file({ missing: true })).subtitles).toBeNull();
  });
});

describe('subtitlesOf', () => {
  it('gives the same languages and rows as before, with the episode of each row', () => {
    app.db.data.titles['tv:1'] = title({ rootId: 'tv', languageProfile: profile(['es', 'en']), episodes: [episode(1, 1), episode(1, 2), episode(1, 3), episode(1, 4)] });
    app.db.data.files = {
      one: file({ id: 'one', titleKey: 'tv:1', episodes: [{ season: 1, number: 1 }], subtitles: [{ language: 'en', source: 'embedded' }, { language: 'es', source: 'opensubtitlescom', path: 'one.es.srt', sync: 'match' }] }),
      two: file({ id: 'two', titleKey: 'tv:1', episodes: [{ season: 1, number: 2 }], subtitles: [] }),
      // The search did not read this file, and this file is missing.
      three: file({ id: 'three', titleKey: 'tv:1', episodes: [{ season: 1, number: 3 }] }),
      four: file({ id: 'four', titleKey: 'tv:1', episodes: [{ season: 1, number: 4 }], missing: true, subtitles: [{ language: 'es', source: 'embedded' }] }),
    };
    const found = subtitlesOf(app.db.data.titles['tv:1']!)!;
    expect(found.languages).toEqual(['es', 'en']);
    expect([...found.rows].sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || a.language.localeCompare(b.language))).toEqual([
      { season: 1, number: 1, language: 'en', source: 'embedded', sync: null },
      { season: 1, number: 1, language: 'es', source: 'opensubtitlescom', sync: 'match' },
      { season: 1, number: 2, language: 'en', source: null, sync: null },
      { season: 1, number: 2, language: 'es', source: null, sync: null },
    ]);
  });

  it('is null when no file was read, or when the title has no profile', () => {
    addMovie({ languageProfile: profile(['es']) });
    app.db.data.files.film = file();
    expect(subtitlesOf(app.db.data.titles['movie:2']!)).toBeNull();
    app.db.data.files.film = file({ subtitles: [{ language: 'es', source: 'embedded' }] });
    expect(subtitlesOf(app.db.data.titles['movie:2']!)).toEqual({ languages: ['es'], rows: [{ season: null, number: null, language: 'es', source: 'embedded', sync: null }] });
    app.db.data.titles['movie:2']!.languageProfile = null;
    expect(subtitlesOf(app.db.data.titles['movie:2']!)).toBeNull();
  });
});

describe('the file routes', () => {
  const setup = () => {
    addMovie({ languageProfile: profile(['es', 'en']) });
    app.db.data.files = {
      a: file({ id: 'a', path: 'a.mkv', subtitles: [{ language: 'es', source: 'opensubtitlescom', path: 'a.es.srt', sync: 'match' }] }),
      b: file({ id: 'b', path: 'b.mkv' }),
      c: file({ id: 'c', path: 'c.mkv', missing: true, subtitles: [] }),
    };
  };
  const read = [row('es', 'opensubtitlescom', 'match'), row('en')];

  it('gives the field in each file row of the list', async () => {
    setup();
    const { status, body } = await app.get('/library/movie:2/files');
    expect(status).toBe(200);
    expect(body.files.map(({ id, subtitles }: { id: string; subtitles: unknown }) => ({ id, subtitles }))).toEqual([
      { id: 'a', subtitles: read },
      { id: 'b', subtitles: null },
      { id: 'c', subtitles: [row('es'), row('en')] },
    ]);
  });

  it('gives the field in the file rows of the list of an episode', async () => {
    app.db.data.titles['tv:1'] = title({ rootId: 'tv', languageProfile: profile(['es']), episodes: [episode(1, 1), episode(1, 2)] });
    app.db.data.files = {
      one: file({ id: 'one', titleKey: 'tv:1', path: 'one.mkv', episodes: [{ season: 1, number: 1 }], subtitles: [{ language: 'es', source: 'embedded' }] }),
      two: file({ id: 'two', titleKey: 'tv:1', path: 'two.mkv', episodes: [{ season: 1, number: 2 }] }),
    };
    expect((await app.get('/library/tv:1/files?season=1&number=1')).body.files).toMatchObject([{ id: 'one', subtitles: [row('es', 'embedded')] }]);
    expect((await app.get('/library/tv:1/files?season=1&number=2')).body.files).toMatchObject([{ id: 'two', subtitles: null }]);
  });

  it('gives the field in the file of the details', async () => {
    setup();
    const seen = await app.get('/library/movie:2/files/a');
    expect(seen.status).toBe(200);
    expect(seen.body.file).toMatchObject({ id: 'a', subtitles: read });
    expect((await app.get('/library/movie:2/files/b')).body.file.subtitles).toBeNull();
    expect((await app.get('/library/movie:2/files/c')).body.file.subtitles).toEqual([row('es'), row('en')]);
  });
});

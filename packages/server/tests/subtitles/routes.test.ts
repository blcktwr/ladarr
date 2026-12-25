import type { ProviderKind, SubtitleRow } from '@ladarr/shared/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emptyData } from '../../src/core/db.ts';
import type { MediaFile } from '../../src/types.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { episode, movie, title } from '../helpers/test-fixtures.ts';

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.close());
beforeEach(() => {
  Object.assign(app.db.data, { languageProfiles: {}, subtitleProviders: {}, titles: {}, files: {} });
  app.db.data.settings.subtitles = emptyData().settings.subtitles;
});

const put = (path: string, body: unknown) => app.fetchJson('PUT', path, body);
const subtitles = async () => (await app.get('/subtitles')).body;
const settings = async () => (await app.get('/settings')).body.settings.subtitles;
const profile = async (languages: string[], name = 'Profile') => (await app.post('/subtitles/profiles', { name, languages })).body.profile.id as string;

describe('access', () => {
  it('needs the owner or the API key', async () => {
    expect((await fetch(`${app.base}/subtitles`)).status).toBe(401);
    const { apiKey } = (await app.get('/auth/api-key')).body;
    expect((await fetch(`${app.base}/subtitles`, { headers: { 'x-api-key': apiKey } })).status).toBe(200);
  });

  it('starts with no profile and no provider, and lists the 12 kinds of provider', async () => {
    const body = await subtitles();
    expect(body.profiles).toEqual([]);
    expect(body.providers).toEqual([]);
    expect(body.kinds.map((kind: ProviderKind) => kind.id).sort()).toEqual([
      'addic7ed', 'opensubtitlescom', 'subdl', 'subf2m', 'subsource', 'subtis', 'subtitlecat', 'subtitulamostv', 'subx', 'supersubtitles', 'tvsubtitles', 'yifysubtitles',
    ]);
    expect(body.kinds.find((kind: ProviderKind) => kind.id === 'opensubtitlescom')).toMatchObject({
      name: 'OpenSubtitles.com',
      media: ['movie', 'tv'],
      fields: expect.arrayContaining([expect.objectContaining({ key: 'api_key', secret: true }), expect.objectContaining({ key: 'use_hash', type: 'switch', default: true })]),
    });
  });
});

describe('language profiles', () => {
  it('adds, changes, and removes a profile', async () => {
    const created = await app.post('/subtitles/profiles', { name: 'Spanish and English', languages: ['es', 'en'] });
    expect(created.status).toBe(201);
    const { id } = created.body.profile;
    expect(created.body.profile).toEqual({ id: expect.any(String), name: 'Spanish and English', languages: ['es', 'en'] });
    expect((await subtitles()).profiles).toEqual([created.body.profile]);

    const changed = await put(`/subtitles/profiles/${id}`, { name: 'French', languages: ['fr'] });
    expect(changed).toMatchObject({ status: 200, body: { profile: { id, name: 'French', languages: ['fr'] } } });
    expect((await subtitles()).profiles).toEqual([{ id, name: 'French', languages: ['fr'] }]);

    expect((await app.del(`/subtitles/profiles/${id}`)).status).toBe(204);
    expect((await subtitles()).profiles).toEqual([]);
    expect(await app.del(`/subtitles/profiles/${id}`)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(await put(`/subtitles/profiles/${id}`, { name: 'French', languages: ['fr'] })).toMatchObject({ status: 404, body: { error: 'not_found' } });
  });

  it('takes a name of 60 characters', async () => {
    expect((await app.post('/subtitles/profiles', { name: 'a'.repeat(60), languages: ['es'] })).status).toBe(201);
  });

  it.each([
    ['name', { name: '', languages: ['es'] }],
    ['name', { name: 'a'.repeat(61), languages: ['es'] }],
    ['name', { languages: ['es'] }],
    ['name', { name: 5, languages: ['es'] }],
    ['languages', { name: 'x', languages: [] }],
    ['languages', { name: 'x', languages: ['es', 'es'] }],
    ['languages', { name: 'x', languages: ['spa'] }],
    ['languages', { name: 'x', languages: 'es' }],
    ['languages', { name: 'x' }],
  ])('refuses a profile with a bad %s: %j', async (field, body) => {
    expect(await app.post('/subtitles/profiles', body)).toMatchObject({ status: 400, body: { error: 'invalid_profile', field } });
    const id = await profile(['es'], 'Kept');
    expect(await put(`/subtitles/profiles/${id}`, body)).toMatchObject({ status: 400, body: { error: 'invalid_profile', field } });
    expect((await subtitles()).profiles).toEqual([{ id, name: 'Kept', languages: ['es'] }]);
  });

  it('keeps a profile that titles use', async () => {
    const id = await profile(['es']);
    app.db.data.titles = { 'movie:2': movie({ languageProfile: id }), 'tv:1': title({ languageProfile: id }) };
    expect(await app.del(`/subtitles/profiles/${id}`)).toMatchObject({ status: 409, body: { error: 'profile_in_use', titles: 2 } });
    expect((await subtitles()).profiles).toHaveLength(1);
  });

  it.each(['movie', 'tv'] as const)('keeps the default profile for %s', async (type) => {
    const id = await profile(['es']);
    app.db.data.settings.subtitles.defaultProfiles[type] = id;
    expect(await app.del(`/subtitles/profiles/${id}`)).toMatchObject({ status: 409, body: { error: 'profile_is_default' } });
    expect((await subtitles()).profiles).toHaveLength(1);
  });
});

describe('providers', () => {
  const login = { api_key: 'secret-key-value', username: 'me', password: 'secret-pass-value', use_hash: false };
  const hidden = (body: unknown) => {
    expect(JSON.stringify(body)).not.toContain('secret-');
  };

  it('adds a provider and never answers its secrets', async () => {
    const added = await put('/subtitles/providers/opensubtitlescom', login);
    expect(added.status).toBe(200);
    expect(added.body.provider).toMatchObject({ id: 'opensubtitlescom', values: { username: 'me', use_hash: false } });
    expect([...added.body.provider.secrets].sort()).toEqual(['api_key', 'password']);
    expect(Object.keys(added.body.provider.values)).not.toContain('api_key');
    expect(Object.keys(added.body.provider.values)).not.toContain('password');
    expect(app.db.data.subtitleProviders.opensubtitlescom).toMatchObject(login);
    hidden(added.body);
    hidden(await subtitles());
    hidden((await app.get('/settings')).body);
    expect((await subtitles()).providers).toEqual([added.body.provider]);
  });

  it('keeps a secret that the body leaves out or sends empty, and replaces one that it sends', async () => {
    await put('/subtitles/providers/opensubtitlescom', login);
    await put('/subtitles/providers/opensubtitlescom', { username: 'other', use_hash: false });
    expect(app.db.data.subtitleProviders.opensubtitlescom).toMatchObject({ ...login, username: 'other' });
    await put('/subtitles/providers/opensubtitlescom', { api_key: '', username: 'other', password: '', use_hash: true });
    expect(app.db.data.subtitleProviders.opensubtitlescom).toMatchObject({ api_key: login.api_key, password: login.password, use_hash: true });
    const changed = await put('/subtitles/providers/opensubtitlescom', { password: 'secret-new-value', username: 'other', use_hash: true });
    expect(app.db.data.subtitleProviders.opensubtitlescom).toMatchObject({ api_key: login.api_key, password: 'secret-new-value' });
    hidden(changed.body);
  });

  it('adds a provider with no field, and keeps the order in which the providers came', async () => {
    expect((await put('/subtitles/providers/yifysubtitles', {})).status).toBe(200);
    await put('/subtitles/providers/subtitlecat', {});
    await put('/subtitles/providers/yifysubtitles', {});
    expect(Object.keys(app.db.data.subtitleProviders)).toEqual(['yifysubtitles', 'subtitlecat']);
    expect((await subtitles()).providers.map((provider: { id: string }) => provider.id)).toEqual(['yifysubtitles', 'subtitlecat']);
  });

  it('removes a provider', async () => {
    await put('/subtitles/providers/yifysubtitles', {});
    expect((await app.del('/subtitles/providers/yifysubtitles')).status).toBe(204);
    expect(app.db.data.subtitleProviders).toEqual({});
    expect(await app.del('/subtitles/providers/yifysubtitles')).toMatchObject({ status: 404, body: { error: 'not_found' } });
  });

  it('refuses a provider that does not exist', async () => {
    expect(await put('/subtitles/providers/nothing', {})).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(app.db.data.subtitleProviders).toEqual({});
  });

  it.each([
    ['nope', { nope: 'x' }],
    ['use_hash', { use_hash: 'yes' }],
    ['username', { username: 5 }],
    ['password', { password: true }],
  ])('refuses a bad field %s', async (field, body) => {
    expect(await put('/subtitles/providers/opensubtitlescom', body)).toMatchObject({ status: 400, body: { error: 'invalid_provider', field } });
    expect(app.db.data.subtitleProviders).toEqual({});
  });

  const secrets = (id: string) => app.get(`/subtitles/providers/${id}/secrets`);

  it('answers the saved secrets of a provider, and no other field', async () => {
    await put('/subtitles/providers/opensubtitlescom', login);
    expect(await secrets('opensubtitlescom')).toMatchObject({ status: 200 });
    expect((await secrets('opensubtitlescom')).body).toEqual({ api_key: login.api_key, password: login.password });
    hidden(await subtitles());
  });

  it('leaves out a secret that has no value', async () => {
    await put('/subtitles/providers/opensubtitlescom', { api_key: login.api_key, password: '', username: 'me' });
    expect((await secrets('opensubtitlescom')).body).toEqual({ api_key: login.api_key });
    app.db.data.subtitleProviders.opensubtitlescom = { api_key: '', password: login.password };
    expect((await secrets('opensubtitlescom')).body).toEqual({ password: login.password });
  });

  it.each([
    ['opensubtitlescom', { username: 'me' }],
    ['yifysubtitles', {}],
  ])('answers no secret for %s when none is saved', async (id, body) => {
    await put(`/subtitles/providers/${id}`, body);
    expect(await secrets(id)).toMatchObject({ status: 200 });
    expect((await secrets(id)).body).toEqual({});
  });

  it.each(['nothing', 'constructor', 'opensubtitlescom'])('has no secrets for %s, which is not added', async (id) => {
    expect(await secrets(id)).toMatchObject({ status: 404, body: { error: 'not_found' } });
  });

  it('gives the secrets to the owner or the API key only', async () => {
    await put('/subtitles/providers/opensubtitlescom', login);
    const url = `${app.base}/subtitles/providers/opensubtitlescom/secrets`;
    const refused = await fetch(url);
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain('secret-');
    const { apiKey } = (await app.get('/auth/api-key')).body;
    const allowed = await fetch(url, { headers: { 'x-api-key': apiKey } });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ api_key: login.api_key, password: login.password });
  });
});

describe('subtitle settings', () => {
  const tools = {
    alass: { splitPenalty: 7, noSplit: false, fixFramerate: true },
    ffsubsync: { maxOffsetSeconds: 60, fixFramerate: true, gss: false },
    lapse: { confidence: 8, minShiftMs: 0, snap: false },
  };

  it('merges a change into the saved settings', async () => {
    const id = await profile(['es']);
    expect((await app.patch('/settings', { subtitles: { sync: 'lapse' } })).body.settings.subtitles).toEqual({ ...tools, sync: 'lapse', utf8: true, defaultProfiles: { movie: null, tv: null } });
    await app.patch('/settings', { subtitles: { utf8: false } });
    await app.patch('/settings', { subtitles: { defaultProfiles: { movie: id } } });
    await app.patch('/settings', { subtitles: { defaultProfiles: { tv: id } } });
    expect(await settings()).toEqual({ ...tools, sync: 'lapse', utf8: false, defaultProfiles: { movie: id, tv: id } });
    await app.patch('/settings', { subtitles: { defaultProfiles: { movie: null } } });
    expect(await settings()).toEqual({ ...tools, sync: 'lapse', utf8: false, defaultProfiles: { movie: null, tv: id } });
  });

  it('changes only the given parameters of a sync tool', async () => {
    expect((await app.patch('/settings', { subtitles: { alass: { splitPenalty: 10 } } })).body.settings.subtitles.alass).toEqual({ ...tools.alass, splitPenalty: 10 });
    await app.patch('/settings', { subtitles: { ffsubsync: { gss: true }, lapse: { minShiftMs: 200, snap: true } } });
    expect(await settings()).toEqual({
      sync: 'alass',
      utf8: true,
      defaultProfiles: { movie: null, tv: null },
      alass: { ...tools.alass, splitPenalty: 10 },
      ffsubsync: { ...tools.ffsubsync, gss: true },
      lapse: { ...tools.lapse, minShiftMs: 200, snap: true },
    });
  });

  it.each([0, 1000])('takes a split penalty of %s', async (splitPenalty) => {
    expect((await app.patch('/settings', { subtitles: { alass: { splitPenalty } } })).status).toBe(200);
    expect((await settings()).alass.splitPenalty).toBe(splitPenalty);
  });

  it.each(['alass', 'ffsubsync', 'lapse', 'none'])('takes the sync tool %s', async (sync) => {
    expect((await app.patch('/settings', { subtitles: { sync } })).status).toBe(200);
    expect((await settings()).sync).toBe(sync);
  });

  it.each([
    ['subtitles.sync', { sync: 'other' }],
    ['subtitles.utf8', { utf8: 'yes' }],
    ['subtitles.defaultProfiles.movie', { defaultProfiles: { movie: 'missing' } }],
    ['subtitles.defaultProfiles.tv', { defaultProfiles: { tv: 3 } }],
    ['subtitles.alass', { alass: 'fast' }],
    ['subtitles.lapse', { lapse: null }],
    ['subtitles.alass.other', { alass: { other: true } }],
    ['subtitles.alass.splitPenalty', { alass: { splitPenalty: -1 } }],
    ['subtitles.alass.splitPenalty', { alass: { splitPenalty: 1001 } }],
    ['subtitles.alass.splitPenalty', { alass: { splitPenalty: '7' } }],
    ['subtitles.alass.noSplit', { alass: { noSplit: 'yes' } }],
    ['subtitles.ffsubsync.maxOffsetSeconds', { ffsubsync: { maxOffsetSeconds: 0 } }],
    ['subtitles.ffsubsync.gss', { ffsubsync: { gss: 1 } }],
    ['subtitles.lapse.confidence', { lapse: { confidence: 0 } }],
    ['subtitles.lapse.minShiftMs', { lapse: { minShiftMs: -1 } }],
    ['subtitles.lapse.snap', { lapse: { snap: null } }],
  ])('refuses a bad %s and changes nothing', async (field, change) => {
    const before = await settings();
    expect(await app.patch('/settings', { subtitles: change })).toMatchObject({ status: 400, body: { error: 'invalid_setting', field } });
    expect(await settings()).toEqual(before);
  });
});

describe('the profile of a title', () => {
  it('saves a profile and goes back to the default', async () => {
    const id = await profile(['es']);
    app.db.data.titles['movie:2'] = movie({ rootId: 'movie' });
    // A title from before this feature has no field.
    expect((await app.get('/library/movie:2')).body.title.languageProfile).toBeNull();
    expect(await app.patch('/library/movie:2', { languageProfile: id })).toMatchObject({ status: 200, body: { title: { languageProfile: id } } });
    expect(app.db.data.titles['movie:2']!.languageProfile).toBe(id);
    expect((await app.get('/library/movie:2')).body.title.languageProfile).toBe(id);
    expect((await app.patch('/library/movie:2', { languageProfile: null })).body.title.languageProfile).toBeNull();
    expect(app.db.data.titles['movie:2']!.languageProfile).toBeNull();
  });

  it.each(['missing', 5])('refuses the profile %j', async (value) => {
    app.db.data.titles['movie:2'] = movie({ rootId: 'movie' });
    expect(await app.patch('/library/movie:2', { languageProfile: value })).toMatchObject({ status: 400, body: { error: 'invalid_title_change', field: 'languageProfile' } });
    expect(app.db.data.titles['movie:2']!.languageProfile ?? null).toBeNull();
  });
});

describe('the subtitles of a title', () => {
  const file = (id: string, titleKey: string, extra: Partial<MediaFile> = {}): MediaFile => ({ id, titleKey, path: `${id}.mkv`, sizeBytes: 1, mtimeMs: 0, episodes: [], missing: false, addedAt: 0, ...extra });
  const addMovie = (extra: Partial<MediaFile> = {}) => {
    app.db.data.titles['movie:2'] = movie({ rootId: 'movie', fileId: 'film' });
    app.db.data.files.film = file('film', 'movie:2', extra);
  };
  const defaults = async (movieLanguages: string[] | null, tvLanguages: string[] | null = null) => {
    app.db.data.settings.subtitles.defaultProfiles = {
      movie: movieLanguages ? await profile(movieLanguages, 'Movies') : null,
      tv: tvLanguages ? await profile(tvLanguages, 'Series') : null,
    };
  };
  const answer = async (key = 'movie:2') => (await app.get(`/library/${key}`)).body.title.subtitles;
  const sorted = (rows: SubtitleRow[]) => [...rows].sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || a.language.localeCompare(b.language));

  it('gives a row for each language of the file, and for each language that is missing', async () => {
    addMovie({
      subtitles: [
        { language: 'en', source: 'embedded' },
        { language: 'es', source: 'opensubtitlescom', path: 'film.es.srt', sync: 'match' },
        { language: 'fr', source: 'file', path: 'film.fr.srt' },
      ],
    });
    await defaults(['es', 'en', 'de']);
    const found = await answer();
    expect(found.languages).toEqual(['es', 'en', 'de']);
    expect(sorted(found.rows)).toEqual([
      { season: null, number: null, language: 'de', source: null, sync: null },
      { season: null, number: null, language: 'en', source: 'embedded', sync: null },
      { season: null, number: null, language: 'es', source: 'opensubtitlescom', sync: 'match' },
      { season: null, number: null, language: 'fr', source: 'file', sync: null },
    ]);
  });

  it('is nothing when the search did not read the file', async () => {
    addMovie();
    await defaults(['es']);
    expect(await answer()).toBeNull();
  });

  it('is nothing when the only file that the search read is missing', async () => {
    addMovie({ missing: true, subtitles: [] });
    await defaults(['es']);
    expect(await answer()).toBeNull();
  });

  it('is nothing when the title has no profile', async () => {
    addMovie({ subtitles: [{ language: 'es', source: 'embedded' }] });
    await defaults(null, ['es']);
    expect(await answer()).toBeNull();
  });

  it('uses the profile of the title over the default', async () => {
    addMovie({ subtitles: [] });
    await defaults(['es']);
    app.db.data.titles['movie:2']!.languageProfile = await profile(['ja']);
    expect(await answer()).toEqual({ languages: ['ja'], rows: [{ season: null, number: null, language: 'ja', source: null, sync: null }] });
  });

  it('uses the default of the series, and names the episode of each row', async () => {
    app.db.data.titles['tv:1'] = title({
      rootId: 'tv',
      episodes: [episode(1, 1, '2020-01-01', { fileId: 'one' }), episode(1, 2, '2020-01-02', { fileId: 'two' }), episode(1, 3, '2020-01-03', { fileId: 'three' })],
    });
    app.db.data.files = {
      one: file('one', 'tv:1', { episodes: [{ season: 1, number: 1 }], subtitles: [{ language: 'es', source: 'embedded' }] }),
      two: file('two', 'tv:1', { episodes: [{ season: 1, number: 2 }], subtitles: [] }),
      // The search did not read this file, so it has no row.
      three: file('three', 'tv:1', { episodes: [{ season: 1, number: 3 }] }),
    };
    await defaults(['ja'], ['es']);
    const found = await answer('tv:1');
    expect(found.languages).toEqual(['es']);
    expect(sorted(found.rows)).toEqual([
      { season: 1, number: 1, language: 'es', source: 'embedded', sync: null },
      { season: 1, number: 2, language: 'es', source: null, sync: null },
    ]);
  });

  it('queues a priority search for each file of the title that is not missing', async () => {
    app.db.data.jobs = {};
    app.db.data.titles = { 'tv:1': title({ rootId: 'tv' }), 'movie:2': movie({ rootId: 'movie' }) };
    app.db.data.files = { one: file('one', 'tv:1'), two: file('two', 'tv:1'), gone: file('gone', 'tv:1', { missing: true }), film: file('film', 'movie:2') };
    expect(await app.fetchJson('POST', '/library/tv:1/subtitles')).toEqual({ status: 202, body: { targets: 2 } });
    const jobs = Object.values(app.db.data.jobs).sort((a, b) => a.dedupeKey!.localeCompare(b.dedupeKey!));
    expect(jobs).toMatchObject([
      { type: 'subtitles.search', payload: { fileId: 'one' }, dedupeKey: 'subtitles:one', priority: expect.any(Number) },
      { type: 'subtitles.search', payload: { fileId: 'two' }, dedupeKey: 'subtitles:two', priority: expect.any(Number) },
    ]);
  });

  it('does not search for an unknown title, or without a session', async () => {
    addMovie();
    expect(await app.fetchJson('POST', '/library/movie:9/subtitles')).toEqual({ status: 404, body: { error: 'not_found' } });
    expect((await fetch(`${app.base}/library/movie:2/subtitles`, { method: 'POST' })).status).toBe(401);
  });
});

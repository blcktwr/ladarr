import { expect, test } from 'vitest';
// The index first: it has QuotaError, and it imports the providers.
import { QuotaError } from '../../../src/subtitles/providers/index.ts';
import { opensubtitlescom } from '../../../src/subtitles/providers/opensubtitlescom.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { carries, context, episode, fakeFetch, file, found, json, kind, load, movedTo, movie, read, subtitle, subtitles, type Call } from './fake.ts';

const BOTH = ['en', 'es'];
const RESET = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();

const quota = () => json({ requests: 21, remaining: -1, message: 'You have downloaded your allowed 20 subtitles.', reset_time: '3 hours', reset_time_utc: RESET }, 406);
const link = () => json(load('opensubtitlescom/download.json'));

// The search filters as the API does it, with the defaults of its reference.
function answer(path: string, params: URLSearchParams) {
  const data = load<{ data: any[] }>(`opensubtitlescom/${path}`);
  const languages = params.get('languages')?.split(',');
  data.data = data.data.filter(
    ({ attributes }) =>
      (!languages || languages.includes(attributes.language.toLowerCase())) &&
      !(attributes.ai_translated && params.get('ai_translated') === 'exclude') &&
      !(attributes.machine_translated && params.get('machine_translated') !== 'include') &&
      !(attributes.foreign_parts_only && params.get('foreign_parts_only') === 'exclude'),
  );
  for (const { attributes } of data.data) attributes.moviehash_match &&= params.has('moviehash');
  return json(data);
}

function api({ host, path, url, method }: Call, download = link) {
  if (path.startsWith('/download/fixture/')) return file(read('opensubtitlescom/subtitle.srt'));
  if (!['api.opensubtitles.com', 'vip-api.opensubtitles.com', '127.0.0.1'].includes(host)) return;
  if (path === '/api/v1/login' && method === 'POST') return json(load('opensubtitlescom/login.json'));
  if (path === '/api/v1/subtitles') {
    const series = url.searchParams.has('parent_imdb_id') || url.searchParams.has('season_number');
    return answer(series ? 'episode.json' : 'movie.json', url.searchParams);
  }
  if (path === '/api/v1/download' && method === 'POST') return download();
}

// Each search has its own account, so that a provider that keeps its token logs in again.
let accounts = 0;
const newAccount = () => ({ api_key: 'fixture-key', username: `user${accounts++}`, password: 'fixture-password' });

async function search(query: SubtitleQuery, settings: Record<string, string | boolean> = {}, { download = link, baseUrl = '' } = {}) {
  const web = fakeFetch((call) => api(call, download));
  const results = await opensubtitlescom.search(query, context(web.fetch, { ...newAccount(), ...settings }, baseUrl));
  return { web, results };
}

const searched = (web: ReturnType<typeof fakeFetch>) => web.calls.find((call) => call.path === '/api/v1/subtitles')!.url.searchParams;
const releases = (results: { release: string }[]) => results.map((result) => result.release).sort();
const apiCalls = (web: ReturnType<typeof fakeFetch>) => web.calls.filter((call) => call.path.startsWith('/api/v1/'));

const PLAIN = [
  'The.Matrix.1999.1080p.BluRay.x264-CASTILIAN',
  'The.Matrix.1999.1080p.BluRay.x264-SPARKS',
  'The.Matrix.1999.1080p.WEB-DL.x264-LATAM',
  'The.Matrix.1999.2160p.WEB-DL.DDP5.1-FLUX',
  'The.Matrix.1999.720p.BluRay.x264-SiNNERS',
];

test('declares what it needs', () => {
  expect(kind(opensubtitlescom)).toEqual({
    id: 'opensubtitlescom',
    name: 'OpenSubtitles.com',
    media: ['movie', 'tv'],
    interval: 250,
    fields: ['api_key secret', 'include_ai_translated switch', 'include_machine_translated switch', 'password secret', 'use_hash switch on', 'username'],
  });
});

test('searches a movie by its IMDb id, its hash, and the languages', async () => {
  const { web, results } = await search(movie({ languages: BOTH }));
  const params = searched(web);

  expect(params.get('imdb_id')).toBe('133093');
  expect(params.get('moviehash')).toBe('8e245d9679d31e12');
  expect(params.get('languages')).toBe('ea,en,es,sp');
  for (const call of apiCalls(web)) {
    expect(call.headers.get('api-key')).toBe('fixture-key');
    expect(call.headers.get('user-agent')).toBeTruthy();
  }
  expect(releases(results)).toEqual(PLAIN);
});

test('reads the language, the hash match, and the hearing impaired mark, with no forced subtitle', async () => {
  const { results } = await search(movie({ languages: BOTH }));

  expect(found(results, 'SPARKS')).toMatchObject({ language: 'en', hashMatch: true, hearingImpaired: false, machine: false });
  expect(found(results, 'SiNNERS')).toMatchObject({ language: 'en', hashMatch: false, hearingImpaired: true, machine: false });
  expect(found(results, 'FLUX')).toMatchObject({ language: 'es', hashMatch: false, hearingImpaired: false, machine: false });
});

test('asks for the codes of the service, in lower case and in order', async () => {
  const { web } = await search(movie({ languages: ['zh', 'pt', 'fr', 'es'] }));

  expect(searched(web).get('languages')).toBe('ea,es,fr,pm,pt-br,pt-pt,sp,zh-ca,zh-cn,zh-tw');
});

test('gives the language of the query for each code of the service', async () => {
  const { results } = await search(movie({ languages: ['es', 'pt', 'zh'] }));
  const language = (release: string) => found(results, release).language;

  expect(['FLUX', 'LATAM', 'CASTILIAN'].map(language)).toEqual(['es', 'es', 'es']);
  expect(['BRAZIL', 'LISBON'].map(language)).toEqual(['pt', 'pt']);
  expect(language('BEIJING')).toBe('zh');
});

test('searches an episode by the IMDb id of the series', async () => {
  const { web, results } = await search(episode());
  const params = searched(web);

  expect(params.get('parent_imdb_id')).toBe('903747');
  expect(params.get('season_number')).toBe('1');
  expect(params.get('episode_number')).toBe('1');
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'en', release: 'Breaking.Bad.S01E01.720p.HDTV.x264-CTU', season: 1, episode: 1 });
});

test('sends no hash when the hash search is off', async () => {
  const { web, results } = await search(movie(), { use_hash: false });

  expect(searched(web).has('moviehash')).toBe(false);
  expect(results.some((result) => result.hashMatch)).toBe(false);
});

test('gives AI translations only when the option is on', async () => {
  const { results } = await search(movie(), { include_ai_translated: true });

  expect(found(results, 'AITEXT').machine).toBe(true);
  expect(releases(results).some((release) => release.includes('MACHINE'))).toBe(false);
});

test('gives machine translations only when the option is on', async () => {
  const { results } = await search(movie(), { include_machine_translated: true });

  expect(found(results, 'MACHINE').machine).toBe(true);
  expect(releases(results).some((release) => release.includes('AITEXT'))).toBe(false);
});

test('logs in and downloads with the token, from the address that the login gives', async () => {
  const { web, results } = await search(movie({ languages: BOTH }));
  const bytes = await found(results, 'SPARKS').download();

  const login = web.calls.find((call) => call.path === '/api/v1/login')!;
  expect(JSON.parse(login.body)).toMatchObject({ username: expect.stringMatching(/^user\d+$/), password: 'fixture-password' });
  const download = web.calls.find((call) => call.path === '/api/v1/download')!;
  expect(download.host).toBe('vip-api.opensubtitles.com');
  expect(download.headers.get('authorization')).toBe('Bearer fixture-token');
  expect(download.headers.get('api-key')).toBe('fixture-key');
  expect(JSON.parse(download.body)).toMatchObject({ file_id: 101, sub_format: 'srt' });
  expect(subtitles(bytes)).toContain(subtitle('opensubtitlescom/subtitle.srt'));
});

test('reports a quota error until the time that the service gives', async () => {
  const { results } = await search(movie(), {}, { download: quota });
  const error = await results[0].download().then(() => null, (reason) => reason);

  expect(error).toBeInstanceOf(QuotaError);
  expect(error.until).toBe(Date.parse(RESET));
});

test('replaces the address of the API and the address of the login with the base URL', async () => {
  const { web, results } = await search(movie(), {}, { baseUrl: 'http://127.0.0.1:4010/api/v1' });
  await results[0].download();

  expect(apiCalls(web).map((call) => call.path)).toEqual(expect.arrayContaining(['/api/v1/login', '/api/v1/subtitles', '/api/v1/download']));
  for (const call of apiCalls(web)) expect(call.url.host).toBe('127.0.0.1:4010');
});

// The request of each step. A 307 keeps the method and the body, so it can take the most.
const STEPS = [['search', '/api/v1/subtitles'], ['login', '/api/v1/login'], ['download', '/api/v1/download']];

test.each(STEPS)('sends no secret to another origin when the %s is redirected there', async (_step, path) => {
  const web = fakeFetch(movedTo(api, 'https://elsewhere.example', (call) => call.path === path, 307));
  const account = newAccount();
  // The provider can follow with no secret, or it can fail.
  await opensubtitlescom.search(movie(), context(web.fetch, account)).then((results) => results[0]?.download()).catch(() => {});

  expect(web.calls.some((call) => call.path === path)).toBe(true);
  const secrets = [...Object.values(account), 'fixture-token'];
  const elsewhere = web.calls.filter((call) => call.host === 'elsewhere.example');
  expect(elsewhere.flatMap((call) => secrets.filter((secret) => carries(call, secret)))).toEqual([]);
});

test.each(STEPS)('keeps the secrets when the %s is redirected on the same origin', async (_step, path) => {
  const web = fakeFetch(movedTo(api, null, (call) => call.path === path, 307));
  const results = await opensubtitlescom.search(movie(), context(web.fetch, newAccount()));
  const bytes = await results[0].download();

  const first = web.calls.find((call) => call.path === path)!;
  const followed = web.calls.find((call) => call.path === `/moved${path}`)!;
  expect(followed.headers.get('api-key')).toBe('fixture-key');
  expect(followed.headers.get('authorization')).toBe(first.headers.get('authorization'));
  expect(followed.body).toBe(first.body);
  expect(subtitles(bytes)).toContain(subtitle('opensubtitlescom/subtitle.srt'));
});

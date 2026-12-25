import { expect, test } from 'vitest';
import { subtis } from '../../../src/subtitles/providers/subtis.ts';
import type { SubtitleQuery } from '../../../src/types.ts';
import { context, fakeFetch, file, json, kind, load, movie, read, redirect, subtitle, subtitles, type Call } from './fake.ts';

const HASH = '8e245d9679d31e12';
const STORE = 'yelhsmnvfyyjuamxbobs.supabase.co';

function api({ host, path }: Call) {
  if (host === STORE) return file(read('subtis/subtitle.srt'), 'text/plain');
  if (host !== 'api.subt.is') return;
  if (path === '/v1/subtitle/link/4029') return redirect(`https://${STORE}/storage/v1/object/public/subtitles/the-matrix.srt`);
  const [, kindOfSearch, value] = /^\/v1\/subtitle(?:\/find)?\/file\/(hash|name|alternative|bytes)\/(.+)$/.exec(path) ?? [];
  if (kindOfSearch === 'hash' && value === HASH) return json(load('subtis/subtitle.json'));
  if (kindOfSearch === 'name' || kindOfSearch === 'alternative') {
    // As the service: a name with no video extension is not valid.
    if (!/\.(mkv|mp4|avi|m4v|mov|ts|wmv)$/i.test(value)) return json({ success: false, error: [{ message: 'File extension not supported' }] }, 400);
    if (value.includes('The.Matrix.1999')) return json(load('subtis/subtitle.json'));
  }
  return json({ message: 'Subtitle not found' }, 404);
}

async function search(over: Partial<SubtitleQuery> = {}) {
  const web = fakeFetch(api);
  return { web, results: await subtis.search(movie({ languages: ['es'], ...over }), context(web.fetch)) };
}

test('declares what it needs', () => {
  expect(kind(subtis)).toEqual({ id: 'subtis', name: 'Subtis', media: ['movie'], interval: 1000, fields: [] });
});

test('marks a subtitle that it finds by the hash of the video', async () => {
  const { web, results } = await search();

  expect(web.calls.some((call) => call.path.endsWith(`/file/hash/${HASH}`))).toBe(true);
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    language: 'es',
    release: expect.stringContaining('BrRip.x264.YIFY'),
    hashMatch: true,
    hearingImpaired: false,
    machine: false,
  });
});

test('searches by the name of the file when the hash is not known to the service', async () => {
  const { results } = await search({ hash: 'ffffffffffffffff' });

  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ language: 'es', hashMatch: false });
});

test('searches by the name of the file when the video has no hash', async () => {
  const { web, results } = await search({ hash: null });

  expect(web.calls.some((call) => call.path.includes('/file/hash/'))).toBe(false);
  expect(results).toHaveLength(1);
  expect(results[0].hashMatch).toBe(false);
});

test('gives Spanish only', async () => {
  const { results } = await search({ languages: ['en'] });

  expect(results).toEqual([]);
});

test('gives nothing for a file that the service does not know', async () => {
  const { results } = await search({ title: 'Unknown Film', fileName: 'Unknown.Film.2000.1080p.BluRay.x264-GROUP', hash: 'ffffffffffffffff', size: 1 });

  expect(results).toEqual([]);
});

test('downloads from the link of the answer', async () => {
  const { web, results } = await search();
  const bytes = await results[0].download();

  expect(web.calls.map((call) => call.path)).toContain('/v1/subtitle/link/4029');
  expect(subtitles(bytes)).toContain(subtitle('subtis/subtitle.srt'));
});

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decode, encode, languageCode, readSubtitle, sidecars, subtitlePath } from '../../src/subtitles/files.ts';
import { srt } from '../helpers/test-subtitles.ts';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const utf16le = (text: string) => Uint8Array.from([0xff, 0xfe, ...Buffer.from(text, 'utf16le')]);
const utf16be = (text: string) => Uint8Array.from([0xfe, 0xff, ...Buffer.from(text, 'utf16le').swap16()]);

describe('decode', () => {
  it('reads the byte order mark first, and leaves it out of the text', () => {
    expect(decode(Uint8Array.from([0xef, 0xbb, 0xbf, ...strToU8('año')]), 'es')).toEqual({ text: 'año', encoding: 'utf-8' });
    expect(decode(utf16le('año'), 'es')).toEqual({ text: 'año', encoding: 'utf-16le' });
    expect(decode(utf16be('año'), 'es')).toEqual({ text: 'año', encoding: 'utf-16be' });
  });

  it('reads valid UTF-8 as UTF-8, also for a language with a code page', () => {
    expect(decode(strToU8('Привет año'), 'ru')).toEqual({ text: 'Привет año', encoding: 'utf-8' });
  });

  it.each([
    ['es', 'windows-1252', '61f16f2092', 'año ’'],
    ['en', 'windows-1252', '61f16f2092', 'año ’'],
    ['pl', 'windows-1250', 'bff3b3e6', 'żółć'],
    ['cs', 'windows-1250', 'f8e8', 'řč'],
    ['ru', 'windows-1251', 'cff0e8e2e5f2', 'Привет'],
    ['el', 'windows-1253', 'e1e2e3', 'αβγ'],
    ['tr', 'windows-1254', 'fdfef0', 'ışğ'],
    ['he', 'windows-1255', 'f9ece5ed', 'שלום'],
  ])('reads other bytes of %s with %s, and writes them back', (language, encoding, source, text) => {
    expect(decode(bytes(source), language)).toEqual({ text, encoding });
    expect(hex(encode(text, encoding))).toBe(source);
  });
});

describe('encode', () => {
  it('writes UTF-8 with no byte order mark', () => {
    expect(hex(encode('año', 'utf-8'))).toBe(hex(strToU8('año')));
  });

  it('writes UTF-16 with its byte order mark', () => {
    expect(hex(encode('año', 'utf-16le'))).toBe(hex(utf16le('año')));
    expect(hex(encode('año', 'utf-16be'))).toBe(hex(utf16be('año')));
  });
});

describe('the subtitle inside a download', () => {
  const movie = { season: null, episode: null };
  const second = { season: 1, episode: 2 };
  const pack = {
    'Show.Name.S01E01.srt': strToU8(srt('one')),
    'Show.Name.S01E02.srt': strToU8(srt('two')),
    'Show.Name.S01E03.srt': strToU8(srt('three')),
  };

  it('is the file itself for an SRT, in any encoding', async () => {
    for (const source of [strToU8(srt('text')), Uint8Array.from([...strToU8('1\r\n00:00:01,000 --> 00:00:02,000\r\n'), 0x61, 0xf1, 0x6f]), utf16le(srt('text'))]) {
      const found = await readSubtitle(source, movie);
      expect(hex(found!)).toBe(hex(source));
    }
  });

  it('is the .srt of a ZIP', async () => {
    const zip = zipSync({ 'readme.txt': strToU8('read me'), 'Movie Name.srt': strToU8(srt('zip')) });
    expect(hex((await readSubtitle(zip, movie))!)).toBe(hex(strToU8(srt('zip'))));
  });

  it('does not read an entry of more than 10 MB', async () => {
    const normal = zipSync({ 'Movie Name.srt': strToU8(srt('zip')) });
    expect(hex((await readSubtitle(normal, movie))!)).toBe(hex(strToU8(srt('zip'))));

    const big = zipSync({ 'Movie Name.srt': strToU8(srt('x'.repeat(11 * 1024 * 1024))) });
    // The length, so that a failure does not print 11 MB.
    expect((await readSubtitle(big, movie))?.length ?? null).toBeNull();
  });

  it('is the file of the episode in a ZIP with a whole season', async () => {
    expect(hex((await readSubtitle(zipSync(pack), second))!)).toBe(hex(strToU8(srt('two'))));
  });

  it('is nothing when the ZIP has other episodes only', async () => {
    expect(await readSubtitle(zipSync(pack), { season: 1, episode: 9 })).toBeNull();
  });

  it('is nothing for a ZIP with no .srt', async () => {
    expect(await readSubtitle(zipSync({ 'readme.txt': strToU8('read me') }), movie)).toBeNull();
  });

  it.each([
    ['a web page', strToU8('<!DOCTYPE html><html><!-- header --><body>Download limit</body></html>')],
    ['a plain text', strToU8('File not found')],
    ['no content', new Uint8Array()],
    ['a broken ZIP', Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6])],
  ])('is nothing for %s', async (_name, source) => {
    expect(await readSubtitle(source, movie)).toBeNull();
  });
});

describe('the files next to a video', () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-sidecars-')));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('names the subtitle after the video and the language', () => {
    expect(subtitlePath('a/Movie (2019).mkv', 'es')).toBe('a/Movie (2019).es.srt');
    expect(subtitlePath('a/Show.Name.S01E01.1080p.mp4', 'en')).toBe('a/Show.Name.S01E01.1080p.en.srt');
  });

  it('lists the .srt files of the video that have a language code', async () => {
    const write = (name: string) => writeFileSync(join(dir, name), srt(name));
    for (const name of [
      'Movie (2019).mkv',
      'Movie (2019).es.srt',
      'Movie (2019).spa.srt',
      'Movie (2019).en.hi.srt',
      'Movie (2019).es-419.srt',
      'Movie (2019).fre.srt',
      // None of these counts.
      'Movie (2019).de.forced.srt',
      'Movie (2019).srt',
      'Movie (2019).it.sub',
      'Movie (2019) - 2160p.pt.srt',
      'Other.ja.srt',
    ]) write(name);

    const found = await sidecars(join(dir, 'Movie (2019).mkv'));
    expect(found.sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [
        { language: 'en', path: join(dir, 'Movie (2019).en.hi.srt') },
        { language: 'es', path: join(dir, 'Movie (2019).es-419.srt') },
        { language: 'es', path: join(dir, 'Movie (2019).es.srt') },
        { language: 'fr', path: join(dir, 'Movie (2019).fre.srt') },
        { language: 'es', path: join(dir, 'Movie (2019).spa.srt') },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
  });

  it.each([
    ['es', 'es'],
    ['spa', 'es'],
    ['es-419', 'es'],
    ['fre', 'fr'],
    ['ger', 'de'],
    ['eng', 'en'],
  ])('reads the language %s as %s', (value, code) => {
    expect(languageCode(value)).toBe(code);
  });

  it.each(['und', 'qqq', 'forced', '!!', ''])('has no language for %j', (value) => {
    expect(languageCode(value)).toBeNull();
  });
});

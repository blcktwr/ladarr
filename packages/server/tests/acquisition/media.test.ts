import { describe, expect, it } from 'vitest';
import { mediaOfProbe, parseMediaInfo } from '../../src/library/grab/media.ts';
import type { ProbeRaw } from '../../src/types.ts';

const description = (...blocks: string[][]) => ['Animation, Adventure', ...blocks.map((block) => block.join('\n'))].join('\n\n').replace('\n\n', '\n');
const sorted = (media: ReturnType<typeof parseMediaInfo>) => media && { ...media, audio: [...media.audio].sort() };

// Shortened MediaInfo texts of real releases.
const GENERAL = ['General', 'Format                                   : Matroska'];
const SDR_VIDEO = ['Video', 'Format                                   : HEVC', 'Language                                 : Japanese', 'Color primaries                          : BT.709', 'Transfer characteristics                 : BT.709'];
const audio = (language: string | null, channels = 6, title = 'Track') => [
  'Audio #1',
  'Format                                   : E-AC-3',
  `Channel(s)                               : ${channels} channels`,
  `Title                                    : ${title}`,
  ...(language === null ? [] : [`Language                                 : ${language}`]),
];
const TEXT = ['Text #1', 'Format                                   : ASS', 'Title                                    : French [ASS]', 'Language                                 : French (FR)'];

// Speed Racer 2160p. The indexer sends this one with CRLF line ends.
const HDR_RELEASE = [
  'Action, Family',
  'General', 'Format                                   : Matroska', '',
  'Video', 'Format                                   : AV1',
  'HDR format                               : Dolby Vision, Version 1.0, Profile 10.1, dav1.10.06, BL+RPU, no metadata compression, HDR10 compatible / SMPTE ST 2086, Version HDR10, HDR10 compatible',
  'Color primaries                          : BT.2020', 'Transfer characteristics                 : PQ', '',
  'Audio #1', 'Format                                   : AC-3', 'Channel(s)                               : 6 channels', 'Title                                    : Español Latino', 'Language                                 : Spanish (Latin America)', '',
  'Audio #2', 'Format                                   : MLP FBA 16-ch', 'Channel(s)                               : 8 channels', 'Title                                    : English', 'Language                                 : English', '',
  'Text #1', 'Format                                   : PGS', 'Language                                 : Spanish (Latin America)',
].join('\r\n');

describe('parseMediaInfo', () => {
  it('reads the languages, the channels and the HDR of a release', () => {
    expect(sorted(parseMediaInfo(HDR_RELEASE))).toEqual({ audio: ['en', 'es-419'], channels: 8, hdr: true });
  });

  it('reads the audio sections only, with one key for each language', () => {
    // Drifting Home: the video and the subtitles name a language too.
    const text = description(GENERAL, SDR_VIDEO, audio('Japanese'), audio('English'), audio('Spanish (ES)'), audio('Spanish (Latin America)'), audio('Spanish (Latin America)', 2), TEXT);
    expect(sorted(parseMediaInfo(text))).toEqual({ audio: ['en', 'es-419', 'es-es', 'ja'], channels: 6, hdr: false });
  });

  it.each([
    ['English (US)', 'en'],
    ['Japanese (JP)', 'ja'],
    ['German (DE)', 'de'],
    ['French (CA)', 'fr'],
    ['Korean', 'ko'],
    ['Chinese (Traditional)', 'zh'],
    ['Spanish', 'es'],
    ['Spanish (ES)', 'es-es'],
    ['Spanish (Latin America)', 'es-419'],
    ['Portuguese', 'pt'],
    ['Portuguese (BR)', 'pt-br'],
    ['Portuguese (PT)', 'pt-pt'],
  ])('gives the key of the language %s', (language, key) => {
    expect(parseMediaInfo(description(GENERAL, SDR_VIDEO, audio(language)))?.audio).toEqual([key]);
  });

  it('ignores a commentary track for the languages and the channels', () => {
    const text = description(GENERAL, SDR_VIDEO, audio('English', 2), audio('French (FR)', 8, 'Director Commentary'));
    expect(parseMediaInfo(text)).toEqual({ audio: ['en'], channels: 2, hdr: false });
  });

  it('counts the channels of a track with no language, and gives it no key', () => {
    expect(parseMediaInfo(description(GENERAL, SDR_VIDEO, audio('English', 2), audio(null, 6)))).toEqual({ audio: ['en'], channels: 6, hdr: false });
  });

  it.each(['PQ', 'HLG'])('says HDR for the transfer characteristics %s', (transfer) => {
    const video = ['Video', 'Format                                   : HEVC', `Transfer characteristics                 : ${transfer}`];
    expect(parseMediaInfo(description(GENERAL, video, audio('English')))?.hdr).toBe(true);
  });

  it('says HDR for an HDR format line', () => {
    const video = ['Video', 'Format                                   : HEVC', 'HDR format                               : SMPTE ST 2086, HDR10 compatible'];
    expect(parseMediaInfo(description(GENERAL, video, audio('English')))?.hdr).toBe(true);
  });

  it.each([
    ['an empty text', ''],
    ['the genres only', 'Action, Drama'],
    ['a plain text', 'Action, Drama\nA film about a video and its audio.'],
    ['no video section', description(GENERAL, audio('English'))],
    ['no audio section', description(GENERAL, SDR_VIDEO, TEXT)],
  ])('gives null for %s', (_name, text) => {
    expect(parseMediaInfo(text)).toBeNull();
  });
});

type Stream = Record<string, unknown>;
const video = (extra: Stream = {}): Stream => ({ codec_type: 'video', codec_name: 'hevc', color_transfer: 'bt709', ...extra });
const track = (language: string | undefined, channels = 6, title?: string): Stream => ({
  codec_type: 'audio', channels, tags: { ...(language === undefined ? {} : { language }), ...(title === undefined ? {} : { title }) },
});
const probe = (...streams: Stream[]) => mediaOfProbe({ streams } as ProbeRaw);

describe('mediaOfProbe', () => {
  it.each([
    ['eng', undefined, 'en'],
    ['jpn', undefined, 'ja'],
    ['ger', undefined, 'de'],
    ['deu', undefined, 'de'],
    ['fre', undefined, 'fr'],
    ['fra', undefined, 'fr'],
    ['por', undefined, 'pt'],
    ['spa', undefined, 'es'],
    ['spa', 'Latin American', 'es-419'],
    ['spa', 'Español Latino', 'es-419'],
    ['spa', 'Castellano', 'es-es'],
    ['spa', 'Spanish (Spain)', 'es-es'],
    ['spa', 'European Spanish', 'es-es'],
  ])('gives the key of a track with the language %s and the title %s', (language, title, key) => {
    expect(probe(video(), track(language, 6, title)).audio).toEqual([key]);
  });

  it('gives one key for each language, and the largest channel count', () => {
    const media = probe(video(), track('eng', 2), track('eng', 8), track('jpn', 6), { codec_type: 'subtitle', tags: { language: 'fre' } });
    expect({ ...media, audio: [...media.audio].sort() }).toEqual({ audio: ['en', 'ja'], channels: 8, hdr: false });
  });

  it('ignores a commentary track, and a track with no language or und in the languages', () => {
    expect(probe(video(), track('eng', 2), track('fre', 8, 'Commentary by the director'), track('und', 6), track(undefined, 6)))
      .toEqual({ audio: ['en'], channels: 6, hdr: false });
    expect(probe(video(), track('eng', 2), track('eng', 8, 'Audio Commentary')).channels).toBe(2);
  });

  it.each([
    ['the PQ transfer', { color_transfer: 'smpte2084' }],
    ['the HLG transfer', { color_transfer: 'arib-std-b67' }],
    ['Dolby Vision side data', { color_transfer: undefined, side_data_list: [{ side_data_type: 'DOVI configuration record' }] }],
  ])('says HDR for %s', (_name, extra) => {
    expect(probe(video(extra), track('eng')).hdr).toBe(true);
  });

  it('says no HDR for a BT.709 video', () => {
    expect(probe(video(), track('eng')).hdr).toBe(false);
  });
});

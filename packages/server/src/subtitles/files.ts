import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { createExtractorFromData } from 'node-unrar-js';
import { parseRelease } from '../library/grab/release.ts';
import { languageCode } from '../library/languages.ts';
import { parseEpisodes } from '../library/parse.ts';

// The Windows code page of the languages that do not use windows-1252.
const CODE_PAGES: Record<string, string> = Object.fromEntries(
  Object.entries({
    'windows-1250': 'bs cs hr hu pl ro sk sl',
    'windows-1251': 'bg mk ru sr uk',
    'windows-1253': 'el',
    'windows-1254': 'tr',
    'windows-1255': 'he',
    'windows-1256': 'ar',
    'windows-1257': 'et lt lv',
    'windows-1258': 'vi',
    'windows-874': 'th',
    gbk: 'zh',
    shift_jis: 'ja',
    'euc-kr': 'ko',
  }).flatMap(([encoding, languages]) => languages.split(' ').map((language) => [language, encoding])),
);
const DOUBLE_BYTE = new Set(['gbk', 'shift_jis', 'euc-kr']);
const TIMING = /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}/;

export function decode(bytes: Uint8Array, language: string): { text: string; encoding: string } {
  const bom =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : null;
  // The decoder leaves the byte order mark out of the text.
  if (bom) return { text: new TextDecoder(bom).decode(bytes), encoding: bom };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    const encoding = CODE_PAGES[language] ?? 'windows-1252';
    return { text: new TextDecoder(encoding).decode(bytes), encoding };
  }
}

// Node has no encoder for the code pages, so the decoder gives the table in reverse.
const tables = new Map<string, Map<string, number[]>>();
function tableOf(encoding: string) {
  let table = tables.get(encoding);
  if (table) return table;
  table = new Map();
  const decoder = new TextDecoder(encoding);
  const add = (bytes: number[]) => {
    const char = decoder.decode(Uint8Array.from(bytes));
    if (char.length === 1 && char !== '\uFFFD' && !table.has(char)) table.set(char, bytes);
  };
  for (let byte = 0; byte < 256; byte++) add([byte]);
  if (DOUBLE_BYTE.has(encoding)) for (let lead = 0x81; lead <= 0xfe; lead++) for (let trail = 0x40; trail <= 0xfe; trail++) add([lead, trail]);
  tables.set(encoding, table);
  return table;
}

export function encode(text: string, encoding: string): Uint8Array {
  if (encoding === 'utf-8') return Buffer.from(text);
  if (encoding === 'utf-16le') return Buffer.from(`\uFEFF${text}`, 'utf16le');
  if (encoding === 'utf-16be') return Buffer.from(`\uFEFF${text}`, 'utf16le').swap16();
  const table = tableOf(encoding);
  return Uint8Array.from(Array.from(text).flatMap((char) => table.get(char) ?? [0x3f]));
}

export const subtitlePath = (videoPath: string, language: string) => `${videoPath.replace(/\.[^./]+$/, '')}.${language}.srt`;

export { languageCode };

export async function sidecars(videoPath: string): Promise<{ language: string; path: string }[]> {
  const folder = dirname(videoPath);
  const stem = `${basename(videoPath).replace(/\.[^.]+$/, '')}.`;
  return (await readdir(folder)).flatMap((name) => {
    if (!name.startsWith(stem) || !/\.srt$/i.test(name)) return [];
    // A forced file has the signs and the foreign lines only.
    const [code, ...flags] = name.slice(stem.length, -4).split('.');
    const language = flags.some((flag) => flag.toLowerCase() === 'forced') ? null : languageCode(code!);
    return language ? [{ language, path: join(folder, name) }] : [];
  });
}

type Entry = { name: string; bytes: () => Uint8Array };
type Want = { season: number | null; episode: number | null };

// The file of the video in an archive: the one of the episode, or else the biggest one.
function pick(entries: Entry[], { season, episode }: Want) {
  const files = entries.map((entry) => ({ ...entry, content: entry.bytes() })).sort((a, b) => b.content.length - a.content.length);
  if (episode === null) return files[0]?.content;
  // A single file with no marker in its name is the file of the episode.
  if (files.length === 1) {
    const parsed = parseRelease(files[0]!.name.split('/').at(-1)!.replace(/\.srt$/i, ''));
    const other = (parsed.episodes.length > 0 && !parsed.episodes.includes(episode)) || (parsed.season !== null && season !== null && parsed.season !== season);
    return other ? undefined : files[0]!.content;
  }
  return files.find((file) => {
    const parsed = parseEpisodes(file.name, season);
    return parsed?.season === season && parsed?.numbers.includes(episode);
  })?.content;
}

// An SRT is some hundreds of KiB. The limit stops an archive that expands to fill the memory.
const MAX_BYTES = 10 * 1024 * 1024;
const isSrt = (name: string, size: number) => /\.srt$/i.test(name) && !name.startsWith('__MACOSX/') && size <= MAX_BYTES;

async function entriesOf(bytes: Uint8Array): Promise<Entry[] | null> {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = unzipSync(bytes, { filter: (file) => isSrt(file.name, file.originalSize) });
    return Object.entries(files).map(([name, content]) => ({ name, bytes: () => content }));
  }
  if (Buffer.from(bytes.subarray(0, 4)).toString('latin1') === 'Rar!') {
    const extractor = await createExtractorFromData({ data: new Uint8Array(bytes).buffer });
    const files = extractor.extract({ files: (header) => !header.flags.directory && isSrt(header.name, header.unpSize) }).files;
    return Array.from(files, ({ fileHeader, extraction }) => ({ name: fileHeader.name, bytes: () => extraction ?? new Uint8Array() }));
  }
  return null;
}

// The SRT inside a download, or null when the download holds none. A service can answer a web page for a file.
export async function readSubtitle(bytes: Uint8Array, want: Want): Promise<Uint8Array | null> {
  let found: Uint8Array | undefined = bytes;
  try {
    const entries = await entriesOf(bytes);
    if (entries) found = pick(entries, want);
  } catch {
    return null;
  }
  return found && TIMING.test(decode(found, 'en').text) ? found : null;
}

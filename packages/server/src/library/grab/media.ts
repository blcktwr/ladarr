import { codeOf, languageCode } from '../languages.ts';
import type { Media, ProbeRaw } from '../../types.ts';

export type { Media };

const COMMENTARY = /commentary/i;
const HDR_TRANSFER = /^(PQ|HLG|smpte2084|arib-std-b67)$/;

// Only Spanish and Portuguese have a region in the key.
const baseOf = (key: string) => key.split('-')[0]!;

// A region of Spanish that is not Spain is Latin American.
function regionKey(code: string, region: string) {
  if (code === 'es') {
    if (/latin|latino|419/i.test(region)) return 'es-419';
    return /^ES$|castellano|spain|españa|european/i.test(region) ? 'es-es' : null;
  }
  if (code === 'pt') {
    if (/^BR$|brazil|brasil/i.test(region)) return 'pt-br';
    return /^PT$|portugal|european/i.test(region) ? 'pt-pt' : null;
  }
  return null;
}

// True when a list of languages has a language. A language with a region is new only when each track of that language
// states a different region.
export function hasLanguage(list: string[], key: string) {
  const same = list.filter((item) => baseOf(item) === baseOf(key));
  if (!same.length) return false;
  return !key.includes('-') || !same.every((item) => item.includes('-')) || same.includes(key);
}

// Reads the MediaInfo text that the indexer puts in the description. Null: the text has no video or no audio.
export function parseMediaInfo(description: string): Media | null {
  const sections: { kind: string; fields: Map<string, string> }[] = [];
  for (const line of description.split(/\r?\n/)) {
    const header = /^(General|Video|Audio|Text|Menu)(?: #\d+)?\s*$/.exec(line);
    if (header) sections.push({ kind: header[1]!, fields: new Map() });
    const field = /^(.+?)\s+:\s*(.*)$/.exec(line);
    if (field) sections.at(-1)?.fields.set(field[1]!, field[2]!.trim());
  }
  const videos = sections.filter((section) => section.kind === 'Video');
  const audios = sections.filter((section) => section.kind === 'Audio');
  if (!videos.length || !audios.length) return null;

  const tracks = audios.filter(({ fields }) => !COMMENTARY.test(fields.get('Title') ?? ''));
  const languages = tracks.flatMap(({ fields }) => {
    // "Spanish (Latin America)"
    const value = fields.get('Language') ?? '';
    const code = codeOf(value);
    const region = /\((.+)\)/.exec(value)?.[1];
    if (!code) return [];
    // A region that the list does not know, such as MX, is Latin American.
    return [region ? regionKey(code, region) ?? (code === 'es' ? 'es-419' : code) : code];
  });
  return {
    audio: [...new Set(languages)],
    channels: Math.max(0, ...tracks.map(({ fields }) => parseInt(fields.get('Channel(s)') ?? '', 10) || 0)),
    hdr: videos.some(({ fields }) => fields.has('HDR format') || HDR_TRANSFER.test(fields.get('Transfer characteristics') ?? '')),
  };
}

// The same facts for a file of the library, from what ffprobe printed.
export function mediaOfProbe(data: ProbeRaw): Media {
  const streams = data.streams ?? [];
  const tracks = streams.filter((stream) => stream.codec_type === 'audio' && !COMMENTARY.test(stream.tags?.title ?? ''));
  const languages = tracks.flatMap((stream) => {
    const code = languageCode(stream.tags?.language ?? '');
    return code ? [regionKey(code, stream.tags?.title ?? '') ?? code] : [];
  });
  return {
    audio: [...new Set(languages)],
    channels: Math.max(0, ...tracks.map((stream) => stream.channels ?? 0)),
    hdr: streams.some((stream) => stream.codec_type === 'video' &&
      (HDR_TRANSFER.test(stream.color_transfer ?? '') || Boolean(stream.side_data_list?.some((item) => /DOVI/i.test(item.side_data_type ?? ''))))),
  };
}

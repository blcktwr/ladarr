import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SubtitleContext, SubtitleProvider, SubtitleQuery, SubtitleResult } from '../../src/types.ts';

export const RELEASE = 'Movie.Name.2019.1080p.BluRay.x264-GRP';

export const srt = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;

// The path of the subtitle file of one language next to a video.
export const srtAt = (video: string, language: string) => video.replace(/\.[^./]+$/, `.${language}.srt`);

// Every file under a folder, relative to it, with the hidden ones.
export const tree = (base: string, dir = ''): string[] =>
  readdirSync(join(base, dir), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? tree(base, join(dir, entry.name)) : [join(dir, entry.name)]))
    .sort();

// A folder of fake programs at the front of PATH. `only` hides every program of the machine.
export function fakeTools({ only = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-bin-')));
  const path = process.env.PATH;
  process.env.PATH = only ? dir : `${dir}:${path}`;
  return {
    dir,
    // Writes a program. The body is a shell script. Each run records its arguments.
    add(name: string, body = '') {
      const file = join(dir, name);
      writeFileSync(file, `#!/bin/sh\nPATH=/usr/bin:/bin\nprintf '%s\\n' "$@" '::end::' >> '${file}.calls'\n${body}\n`);
      chmodSync(file, 0o755);
    },
    // The arguments of each run of a program.
    calls(name: string): string[][] {
      const file = join(dir, `${name}.calls`);
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8').split('::end::\n').slice(0, -1).map((run) => run.split('\n').slice(0, -1));
    },
    remove() {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The three sync tools. Each one adds a line with its name. alass and ffs add it to a copy of the input. LAPSE adds it
// to the file that it edits in place. LAPSE is not sure about a file that has the word UNSURE.
export function addSyncTools(tools: ReturnType<typeof fakeTools>) {
  const mark = (name: string, file: string) => `printf '\\nsynced by ${name}\\n' >> "${file}"`;
  const sync = (name: string, input: string, output: string) => `cat "${input}" > "${output}"; ${mark(name, output)}`;
  tools.add('alass', sync('alass', '$2', '$3'));
  tools.add('ffs', sync('ffs', '$3', '$5'));
  tools.add('lapse', `if grep -q UNSURE "$2"; then exit 3; fi\n${mark('lapse', '$2')}`);
}

export type FakeSubtitle = Partial<Omit<SubtitleResult, 'download'>> & {
  content?: string | Uint8Array | (() => Promise<Uint8Array>);
};

export type FakeProvider = SubtitleProvider & {
  searches: { query: SubtitleQuery; context: SubtitleContext }[];
  // The release name of each result that was downloaded.
  downloads: string[];
};

// A provider that gives the same results to every search. A result is a Spanish SRT file unless it says something else.
export function fakeProvider(id: string, items: FakeSubtitle[] = [], extra: Partial<SubtitleProvider> = {}): FakeProvider {
  const searches: FakeProvider['searches'] = [];
  const downloads: string[] = [];
  return {
    id,
    name: id,
    media: ['movie', 'tv'],
    fields: [],
    searches,
    downloads,
    async search(query, context) {
      searches.push({ query, context });
      return items.map(({ content = srt(`from ${id}`), release = RELEASE, language = 'es', ...rest }) => ({
        hashMatch: false,
        hearingImpaired: false,
        machine: false,
        ...rest,
        language,
        release,
        download: async () => {
          downloads.push(release);
          if (typeof content === 'function') return content();
          return typeof content === 'string' ? new TextEncoder().encode(content) : content;
        },
      }));
    },
    ...extra,
  };
}

// Bytes that are not the same at both ends, so the hash reads both.
export function videoBytes(size = 200 * 1024) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 9)) % 251;
  return bytes;
}

// The OpenSubtitles hash: the size plus the 64-bit words of the first and the last 64 KiB.
export function osHash(bytes: Buffer) {
  let sum = BigInt(bytes.length);
  for (const chunk of [bytes.subarray(0, 65_536), bytes.subarray(bytes.length - 65_536)]) {
    for (let at = 0; at < 65_536; at += 8) sum = (sum + chunk.readBigUInt64LE(at)) & 0xffffffffffffffffn;
  }
  return sum.toString(16).padStart(16, '0');
}

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { videoHash } from '../../src/subtitles/hash.ts';
import { osHash, videoBytes } from '../helpers/test-subtitles.ts';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ladarr-hash-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CHUNK = 64 * 1024;
let count = 0;
const hashOf = (bytes: Buffer) => {
  const path = join(dir, `video-${count++}.mkv`);
  writeFileSync(path, bytes);
  return videoHash(path);
};

describe('the hash of a video', () => {
  it('is the size for a file of zeros, with 16 digits', async () => {
    expect(await hashOf(Buffer.alloc(2 * CHUNK))).toBe('0000000000020000');
  });

  it('adds the little-endian words of the first and the last 64 KiB', async () => {
    const bytes = Buffer.alloc(3 * CHUNK);
    // The second byte of the first word counts 256, and the last word of the file counts 2.
    bytes[1] = 1;
    bytes[bytes.length - 8] = 2;
    expect(await hashOf(bytes)).toBe('0000000000030102');
  });

  it('drops the carry over 64 bits', async () => {
    const bytes = Buffer.alloc(2 * CHUNK);
    bytes.fill(0xff, 0, 8);
    bytes.fill(0xff, bytes.length - 8);
    expect(await hashOf(bytes)).toBe('000000000001fffe');
  });

  it('does not read the middle of the file', async () => {
    const bytes = videoBytes(3 * CHUNK);
    const before = await hashOf(bytes);
    bytes.fill(7, CHUNK, 2 * CHUNK);
    expect(await hashOf(bytes)).toBe(before);
  });

  it('matches the definition for a file with other content', async () => {
    const bytes = videoBytes(5 * CHUNK + 13);
    expect(await hashOf(bytes)).toBe(osHash(bytes));
  });

  it('has no hash for a file under 128 KiB', async () => {
    expect(await hashOf(Buffer.alloc(2 * CHUNK - 1))).toBeNull();
    expect(await hashOf(Buffer.alloc(0))).toBeNull();
  });
});

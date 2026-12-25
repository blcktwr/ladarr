import { open } from 'node:fs/promises';

const CHUNK = 64 * 1024;

// The hash of OpenSubtitles: the size of the file plus the 64-bit words of its first and last 64 KiB.
export async function videoHash(path: string): Promise<string | null> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size < 2 * CHUNK) return null;
    const buffer = Buffer.alloc(CHUNK);
    let sum = BigInt(size);
    for (const at of [0, size - CHUNK]) {
      await file.read(buffer, 0, CHUNK, at);
      for (let i = 0; i < CHUNK; i += 8) sum += buffer.readBigUInt64LE(i);
    }
    return BigInt.asUintN(64, sum).toString(16).padStart(16, '0');
  } finally {
    await file.close();
  }
}

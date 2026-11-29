import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'ladarr-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// An empty cache folder, so a TMDB client does not read the answers of another test.
export const tempCacheDir = () => mkdtempSync(join(root, 'cache-'));

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { emptyData } from '../src/core/db.ts';
import { until } from './helpers/test-pipeline.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ladarr-start-'));
afterAll(() => {
  if (existsSync(join(dir, 'locked'))) chmodSync(join(dir, 'locked'), 0o700);
  rmSync(dir, { recursive: true, force: true });
});

// Vitest sets NODE_ENV to "test", and then lowdb keeps the data in memory only.
const start = (configDir: string) => spawnSync(process.execPath, [entry], { env: { ...process.env, NODE_ENV: 'production', PORT: '0', LADARR_CONFIG_DIR: configDir, LADARR_TMDB_BASE_URL: 'http://127.0.0.1:1' }, encoding: 'utf8', timeout: 15_000 });

describe('start', () => {
  it('refuses a data file of a newer schema and leaves the file as it is', () => {
    const configDir = join(dir, 'newer');
    mkdirSync(configDir);
    const text = JSON.stringify({ ...emptyData(), schemaVersion: 99 });
    writeFileSync(join(configDir, 'db.json'), text);
    const result = start(configDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('schema version 99');
    expect(readFileSync(join(configDir, 'db.json'), 'utf8')).toBe(text);
  });

  it('keeps the log of each item, also of an item that is not in the queue', async () => {
    const configDir = join(dir, 'item-logs');
    const file = join(configDir, 'logs', 'items', 'movie_2.log');
    mkdirSync(join(configDir, 'logs', 'items'), { recursive: true });
    const line = `${JSON.stringify({ time: '2020-01-01T00:00:00.000Z', level: 'info', type: 'catalog', event: 'added', itemId: 'movie:2', message: 'Added' })}\n`;
    writeFileSync(file, line);
    const probe = createServer().listen(0);
    await once(probe, 'listening');
    const { port } = probe.address() as { port: number };
    probe.close();
    const child = spawn(process.execPath, [entry], { env: { ...process.env, NODE_ENV: 'production', PORT: String(port), LADARR_CONFIG_DIR: configDir, LADARR_COMPAT_PORTS: '0', LADARR_URL_BASE: '', LADARR_TMDB_BASE_URL: 'http://127.0.0.1:1' }, stdio: 'ignore' });
    const exit = once(child, 'exit');
    try {
      let ready = false;
      await until(() => {
        if (!ready) void fetch(`http://127.0.0.1:${port}/api/health`).then((res) => (ready = res.ok), () => {});
        return ready;
      });
      expect(readFileSync(file, 'utf8')).toBe(line);
    } finally {
      child.kill('SIGTERM');
      await exit;
    }
  }, 20_000);

  // Root can write to every folder, so this case has no meaning for root.
  it.skipIf(process.getuid?.() === 0)('says which path it cannot write to', () => {
    const configDir = join(dir, 'locked');
    mkdirSync(configDir);
    chmodSync(configDir, 0o500);
    const result = start(configDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Cannot write to ${configDir}`);
  });
});

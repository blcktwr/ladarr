// A restore and a factory reset release all torrents first. The server is the real one, in a process of its own.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyData } from '../../src/core/db.ts';
import { until } from '../helpers/test-pipeline.ts';
import { config, DL, KESTREL, key, seedBelowLimit, startQbit, stopRatios, TAG, type Qbit } from '../helpers/test-ratio.ts';
import type { Data } from '../../src/types.ts';

const entry = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

let dir: string;
let stop: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-ratio-')));
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  await stopRatios();
  rmSync(dir, { recursive: true, force: true });
});

// Starts the server with Kestrel below its limit, and a download with a limit of 5000 in the client.
async function install({ testMode }: { testMode: boolean }) {
  const qbit = await startQbit();
  seedBelowLimit(qbit, { dl_limit: 5000 });
  const saved = emptyData();
  saved.downloadClients = [config('a', qbit.port, { trackerSeconds: 1 })];
  Object.assign(saved.ratio, { testMode, rules: [structuredClone(KESTREL)] });
  writeFileSync(join(dir, 'db.json'), JSON.stringify(saved));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}/api`;
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), LADARR_CONFIG_DIR: dir, LADARR_COMPAT_PORTS: '0', LADARR_URL_BASE: '', LADARR_WEB_DIR: '', LADARR_DEV_ORIGIN: '', LADARR_TMDB_BASE_URL: 'http://127.0.0.1:1' },
    stdio: 'ignore',
  });
  const exit = once(child, 'exit');
  stop = async () => {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exit;
    clearTimeout(timer);
  };
  let ready = false;
  await until(() => {
    if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode}`);
    if (!ready) void fetch(`${base}/health`).then((res) => (ready = res.ok), () => {});
    return ready;
  });

  let headers: Record<string, string> = {};
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  async function session(path: '/auth/setup' | '/auth/login') {
    headers = {};
    const res = await call('POST', path, { password: 'correct horse' });
    const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
    headers = { cookie };
    headers = { cookie, 'x-csrf-token': (await (await call('GET', '/auth/status')).json()).csrfToken };
  }
  await session('/auth/setup');
  const data = (): Data => JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8'));
  return { qbit, call, session, data };
}

const isHeld = (qbit: Qbit) => {
  const { dl_limit, tags } = qbit.torrents.get(DL)!;
  return dl_limit === 1024 && tags === TAG;
};
const released = { dl_limit: 5000, tags: '' };

async function backup(call: Awaited<ReturnType<typeof install>>['call']) {
  const res = await call('POST', '/backups');
  expect(res.status).toBe(201);
  return (await res.json()).backup.name as string;
}

describe('a restore', () => {
  it('releases all torrents first', async () => {
    const { qbit, call } = await install({ testMode: true });
    // The backup is in test mode, so nothing holds again after the restore.
    const name = await backup(call);
    expect((await call('PATCH', '/ratio', { testMode: false })).status).toBe(200);
    await until(() => isHeld(qbit));

    const res = await call('POST', `/backups/${name}/restore`);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(qbit.torrents.get(DL)).toMatchObject(released);
    await delay(2_500);
    expect(qbit.torrents.get(DL)).toMatchObject(released);
  }, 30_000);

  it('compares each record of the backup with the client again', async () => {
    const { qbit, call, data } = await install({ testMode: false });
    await until(() => isHeld(qbit));
    await until(() => data().ratio.held[key(DL)]);
    const name = await backup(call);
    qbit.calls.length = 0;

    const res = await call('POST', `/backups/${name}/restore`);

    expect(res.status, await res.clone().text()).toBe(200);
    await until(() => qbit.calls.some(({ path }) => path === 'torrents/removeTags') && isHeld(qbit));
    await until(() => data().ratio.held[key(DL)]);
    expect(data().ratio.held[key(DL)]).toMatchObject({ dlLimit: 5000, recovered: false });
  }, 30_000);
});

describe('a factory reset', () => {
  it('releases all torrents first', async () => {
    const { qbit, call, data } = await install({ testMode: false });
    await until(() => isHeld(qbit));

    const res = await call('POST', '/system/reset', { confirm: true });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(qbit.torrents.get(DL)).toMatchObject(released);
    expect(data().ratio).toEqual(emptyData().ratio);
  }, 30_000);

  it('continues when a client does not answer', async () => {
    const { qbit, call, data } = await install({ testMode: false });
    await until(() => isHeld(qbit));
    qbit.control.down = true;

    const res = await call('POST', '/system/reset', { confirm: true });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(data().downloadClients).toEqual([]);
    // The tag stays, so the ratio finds the torrent when the client comes back.
    expect(isHeld(qbit)).toBe(true);
  }, 30_000);
});

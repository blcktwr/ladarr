import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { UPDATE_EXIT_CODE } from '../../src/system/exit.ts';
import { until } from '../helpers/test-pipeline.ts';

const server = fileURLToPath(new URL('../../', import.meta.url));
const base = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-update-command-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(base, 'case-'));

// Writes the name and the arguments of a call as one line, with tabs between them.
const record = (name: string) => `printf '%s' ${name} >> "$CALLS"; for arg in "$@"; do printf '\\t%s' "$arg" >> "$CALLS"; done; echo >> "$CALLS"`;

const stubs = {
  id: 'echo "$FAKE_UID"',
  // The fifth argument is the command. It runs here, so that the node stub gets what node would get.
  su: `${record('su')}\nexec sh -c "$5"`,
  node: `${record('node')}\n[ -z "$FAKE_VERSION" ] || echo "$FAKE_VERSION"\nexit "$FAKE_NODE_EXIT"`,
  pkill: record('pkill'),
  ln: record('ln'),
};

// The executables are made once for the file: macOS checks each new executable on its first run, and that is slow.
const bin = join(base, 'app', 'bin');
const path = join(base, 'stubs');
const script = join(bin, 'update');
const link = join(base, 'update');

function install() {
  mkdirSync(bin, { recursive: true });
  mkdirSync(path);
  copyFileSync(join(server, 'bin', 'update'), script);
  // Not executable: only `sh tools.sh` can run it.
  writeFileSync(join(bin, 'tools.sh'), `printf 'tools.sh\\t%s\\n' "$0" >> "$CALLS"\necho 'tools ran'\nexit "$FAKE_TOOLS_EXIT"\n`);
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(path, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  symlinkSync(script, link);
}

// Runs a copy of the real script, next to a fake tools.sh, with the stubs first in PATH.
function update({ uid = '0', version = '', nodeExit = '0', toolsExit = '0', symlink = false } = {}) {
  const dir = fresh();
  const log = join(dir, 'calls');
  writeFileSync(log, '');

  const result = spawnSync(symlink ? link : script, [], {
    cwd: dir,
    env: { PATH: `${path}:/usr/bin:/bin`, CALLS: log, FAKE_UID: uid, FAKE_VERSION: version, FAKE_NODE_EXIT: nodeExit, FAKE_TOOLS_EXIT: toolsExit },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));
  return { ...result, calls, names: calls.map((call) => call[0]) };
}

function expectToolsAndLink({ calls }: ReturnType<typeof update>) {
  expect(calls).toContainEqual(['tools.sh', join(bin, 'tools.sh')]);
  expect(calls).toContainEqual(['ln', '-sf', join(bin, 'update'), '/usr/local/bin/update']);
}

describe('update command', () => {
  beforeAll(install);

  it('is an executable sh script', () => {
    const real = join(server, 'bin', 'update');
    expect(statSync(real).mode & 0o111).not.toBe(0);
    expect(readFileSync(real, 'utf8').split('\n')[0]).toBe('#!/bin/sh');
  });

  it('refuses a user that is not root, and runs nothing', () => {
    const result = update({ uid: '1000' });
    expect(result.stderr).toContain('Run this command as root.');
    expect(result.status).toBeGreaterThan(0);
    expect(result.calls).toEqual([]);
  });

  it('finds its own folder when it runs through a symlink', () => {
    const result = update({ symlink: true });
    expect(result.status).toBe(0);
    expectToolsAndLink(result);
  });

  it('runs update.ts with node as the user node', () => {
    const { calls } = update();
    expect(calls[0]?.slice(0, 5)).toEqual(['su', 'node', '-s', '/bin/sh', '-c']);
    const file = calls.find(([name]) => name === 'node')?.at(-1);
    expect(resolve(file!)).toBe(join(bin, '..', 'src', 'system', 'update.ts'));
  });

  it('stops without a signal and without tools when the update fails', () => {
    const result = update({ nodeExit: '1' });
    expect(result.status).toBeGreaterThan(0);
    expect(result.names).toContain('node');
    expect(result.names).not.toContain('pkill');
    expect(result.names).not.toContain('tools.sh');
    expect(result.stdout).not.toContain('up to date');
  });

  it('signals the server, reports the new version, then installs the tools and the link', () => {
    const result = update({ version: '1.2.3' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('ladarr 1.2.3 is installed.\ntools ran\n');
    expect(result.names.slice(0, 3)).toEqual(['su', 'node', 'pkill']);
    const pkill = result.calls[2]!;
    expect(pkill.slice(0, 3)).toEqual(['pkill', '-HUP', '-f']);
    expect(pkill).toHaveLength(4);
    const pattern = new RegExp(pkill[3]!);
    expect('/usr/local/bin/node /app/packages/server/src/index.ts').toMatch(pattern);
    // A hang up of the supervisor would stop the container.
    expect('node packages/server/src/system/supervisor.ts').not.toMatch(pattern);
    expectToolsAndLink(result);
  });

  it('reports that it is up to date without a signal, then installs the tools and the link', () => {
    const result = update();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('ladarr is up to date.\ntools ran\n');
    expect(result.names).not.toContain('pkill');
    expectToolsAndLink(result);
  });

  it('fails when tools.sh fails', () => {
    const result = update({ toolsExit: '1' });
    expect(result.names).toContain('tools.sh');
    expect(result.status).toBeGreaterThan(0);
  });
});

describe('update.ts as the main module', () => {
  const RELEASE_URL = 'https://api.github.com/repos/blcktwr/ladarr/releases/latest';
  const BUNDLE = 'ladarr-9.9.9.tar.gz';
  const release = (tag: string) =>
    JSON.stringify({ tag_name: tag, html_url: 'https://github.test/release', assets: [BUNDLE, `${BUNDLE}.sha256`].map((name) => ({ name, browser_download_url: `https://downloads.test/${name}` })) });

  // The fake fetch records each url and answers from the file of answers.
  const preload = `
    import { appendFileSync, readFileSync } from 'node:fs';
    const answers = JSON.parse(readFileSync(new URL('answers.json', import.meta.url), 'utf8'));
    globalThis.fetch = async (input) => {
      appendFileSync(new URL('requests', import.meta.url), input + '\\n');
      const body = answers[String(input)];
      return body ? new Response(Buffer.from(body, 'base64')) : new Response('not found', { status: 404 });
    };
  `;

  // installUpdate() replaces the folder four levels above update.ts, so only a copy in a temporary tree may run.
  function copy(answers: Record<string, string | Buffer>) {
    const dir = fresh();
    const app = join(dir, 'app');
    const system = join(app, 'packages', 'server', 'src', 'system');
    mkdirSync(system, { recursive: true });
    for (const name of ['update.ts', 'version.ts']) copyFileSync(join(server, 'src', 'system', name), join(system, name));
    writeFileSync(join(app, 'package.json'), JSON.stringify({ type: 'module', version: '1.0.0' }));
    writeFileSync(join(dir, 'preload.mjs'), preload);
    writeFileSync(join(dir, 'answers.json'), JSON.stringify(Object.fromEntries(Object.entries(answers).map(([url, body]) => [url, Buffer.from(body).toString('base64')]))));
    const node = (...args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'preload.mjs')).href, ...args], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
    const requests = () => (existsSync(join(dir, 'requests')) ? readFileSync(join(dir, 'requests'), 'utf8').split('\n').filter(Boolean) : []);
    return { dir, app, file: join(system, 'update.ts'), node, requests };
  }

  it('installs the newer release and prints only its version', () => {
    const source = fresh();
    writeFileSync(join(source, 'marker.txt'), 'new');
    const archive = join(fresh(), BUNDLE);
    expect(spawnSync('tar', ['-czf', archive, '-C', source, '.']).status).toBe(0);
    const bytes = readFileSync(archive);
    const sha256 = spawnSync('shasum', ['-a', '256', archive], { encoding: 'utf8' }).stdout;
    const { app, file, node } = copy({ [RELEASE_URL]: release('v9.9.9'), [`https://downloads.test/${BUNDLE}`]: bytes, [`https://downloads.test/${BUNDLE}.sha256`]: sha256 });

    const result = node(file);
    expect(result.stdout.trim()).toBe('9.9.9');
    expect(result.status).toBe(0);
    expect(readFileSync(join(app, 'marker.txt'), 'utf8')).toBe('new');
  });

  it('prints nothing when there is no newer release, and does not run on import', () => {
    const { file, node, requests } = copy({ [RELEASE_URL]: release('v1.0.0') });

    expect(node('--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(file).href)})`).status).toBe(0);
    expect(requests()).toEqual([]);

    const result = node(file);
    expect(requests()).toEqual([RELEASE_URL]);
    expect(result.stdout).toBe('');
    expect(result.status).toBe(0);
  });

  it('writes any other error to stderr and exits with 1', () => {
    const { file, node } = copy({});

    const result = node(file);
    expect(result.stderr).toContain('GitHub answered with status 404.');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });
});

describe('hang up signal', () => {
  it('stops the real server cleanly with the exit code of an update', async () => {
    const configDir = fresh();
    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => done(port));
      });
    });
    // Vitest sets NODE_ENV to "test", and then lowdb keeps the data in memory only.
    const child = spawn(process.execPath, [join(server, 'src', 'index.ts')], { env: { ...process.env, NODE_ENV: 'production', PORT: String(port), LADARR_CONFIG_DIR: configDir, LADARR_COMPAT_PORTS: '0', LADARR_URL_BASE: '', LADARR_TMDB_BASE_URL: 'http://127.0.0.1:1' }, stdio: 'ignore' });
    onTestFinished(() => void child.kill('SIGKILL'));
    const exit = new Promise<number | null>((done) => child.once('exit', done));

    let ready = false;
    await until(() => {
      void fetch(`http://127.0.0.1:${port}/api/health`).then((res) => (ready = res.ok), () => {});
      return ready;
    });
    child.kill('SIGHUP');
    expect(await exit).toBe(UPDATE_EXIT_CODE);
    expect(readFileSync(join(configDir, 'logs', 'ladarr.log'), 'utf8')).toContain('server stopped');
  }, 20_000);
});

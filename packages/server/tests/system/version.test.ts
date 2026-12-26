import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { APP_VERSION, checkForUpdate, isNewerVersion, toolsOutdated } from '../../src/system/version.ts';

const URL_LATEST = 'https://api.github.com/repos/blcktwr/ladarr/releases/latest';
const HTML_URL = 'https://github.com/blcktwr/ladarr/releases/tag/v9.9.9';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The fake GitHub answers with a fixed response and records every request.
function fakeGithub(respond: () => Response | Promise<Response>) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const send = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), init });
    return respond();
  }) as typeof fetch;
  return { send, calls };
}

const dir = mkdtempSync(join(tmpdir(), 'ladarr-tools-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const missing = join(dir, 'missing');

// A file with the checksum of the installed tools, as sha256sum writes it.
function toolsFile(hex: string) {
  const file = join(dir, hex);
  writeFileSync(file, `${hex}  tools.sh\n`);
  return file;
}

const release = (tag: string, notes?: string) => json({ tag_name: tag, html_url: HTML_URL, ...(notes === undefined ? {} : { body: notes }) });

describe('installed version', () => {
  it('is the version in package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
  });
});

describe('check for update', () => {
  it('asks the GitHub releases endpoint with the accept and user-agent headers', async () => {
    const { send, calls } = fakeGithub(() => release('v9.9.9'));
    await checkForUpdate(send);

    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls;
    expect(url.href).toBe(URL_LATEST);
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('application/vnd.github+json');
    expect(headers.get('user-agent')).toBeTruthy();
  });

  it('reports a newer release with the tag without the leading v and its url', async () => {
    const { send } = fakeGithub(() => release('v9.9.9'));
    expect(await checkForUpdate(send)).toEqual({ available: true, latest: '9.9.9', url: HTML_URL, notes: null, needsCommand: false });
  });

  it('reports the notes of the release', async () => {
    const { send } = fakeGithub(() => release('v9.9.9', 'Full Changelog: https://github.com/blcktwr/ladarr/compare/1...2'));
    expect((await checkForUpdate(send)).notes).toBe('Full Changelog: https://github.com/blcktwr/ladarr/compare/1...2');
  });

  it('reports no notes when the release has none', async () => {
    const { send } = fakeGithub(() => release('v9.9.9', '   '));
    expect((await checkForUpdate(send)).notes).toBeNull();
  });

  it('reports no update for the installed version', async () => {
    const { send } = fakeGithub(() => release(`v${APP_VERSION}`));
    expect((await checkForUpdate(send)).available).toBe(false);
  });

  it('reports no update for an older release', async () => {
    const { send } = fakeGithub(() => release('v0.0.1'));
    expect((await checkForUpdate(send)).available).toBe(false);
  });

  it('throws on a response that is not ok', async () => {
    const { send } = fakeGithub(() => json({ message: 'Not Found' }, 404));
    await expect(checkForUpdate(send)).rejects.toThrow();
  });

  it('throws when the request fails', async () => {
    const { send } = fakeGithub(() => {
      throw new Error('offline');
    });
    await expect(checkForUpdate(send)).rejects.toThrow();
  });

  it('throws when the body has no tag_name', async () => {
    const { send } = fakeGithub(() => json({ html_url: HTML_URL }));
    await expect(checkForUpdate(send)).rejects.toThrow();
  });

  it('throws when the body has no html_url', async () => {
    const { send } = fakeGithub(() => json({ tag_name: 'v9.9.9' }));
    await expect(checkForUpdate(send)).rejects.toThrow();
  });
});

describe('update command that a release needs', () => {
  const INSTALLED = 'a'.repeat(64);
  const OTHER = 'b'.repeat(64);

  const asset = (name: string, digest: string | null) => ({ name, digest, browser_download_url: `https://downloads.test/${name}` });
  const bundle = asset('ladarr-9.9.9.tar.gz', `sha256:${OTHER}`);
  const tools = asset('tools.sh', `sha256:${INSTALLED}`);

  async function needsCommand(assets: unknown[] | undefined, file: string) {
    const { send } = fakeGithub(() => json({ tag_name: 'v9.9.9', html_url: HTML_URL, assets }));
    return (await checkForUpdate(send, file)).needsCommand;
  }

  it('is true when the installed tools have another checksum', async () => {
    // The checksum of the bundle does not count.
    expect(await needsCommand([bundle, tools], toolsFile(OTHER))).toBe(true);
  });

  it('is true when the file of the installed tools is missing', async () => {
    expect(await needsCommand([bundle, tools], missing)).toBe(true);
  });

  it('is false when the installed tools have the checksum of the release', async () => {
    expect(await needsCommand([bundle, tools], toolsFile(INSTALLED))).toBe(false);
  });

  it.each([
    ['has no tools.sh asset', [bundle]],
    ['has a tools.sh asset without a digest', [bundle, asset('tools.sh', null)]],
    ['has no assets', undefined],
  ])('is false when the release %s', async (_case, assets) => {
    expect(await needsCommand(assets, missing)).toBe(false);
  });
});

describe('installed tools', () => {
  const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const script = join(dir, 'tools.sh');
  writeFileSync(script, '#!/bin/sh\n');

  it('are outdated when the stamp has another checksum than the script', () => {
    expect(toolsOutdated(toolsFile('c'.repeat(64)), script)).toBe(true);
  });

  it('are outdated when the stamp is missing', () => {
    expect(toolsOutdated(missing, script)).toBe(true);
  });

  it('are not outdated when the stamp has the checksum of the script', () => {
    expect(toolsOutdated(toolsFile(sha256(script)), script)).toBe(false);
  });

  it('are compared with the script of the running build by default', () => {
    const real = fileURLToPath(new URL('../../bin/tools.sh', import.meta.url));
    expect(toolsOutdated(toolsFile(sha256(real)))).toBe(false);
  });
});

describe('version comparison', () => {
  it('follows dotted numeric order', () => {
    expect(isNewerVersion('0.2.0', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('V0.1.1', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.2.0')).toBe(false);
    expect(isNewerVersion('1.0', '0.9.9')).toBe(true);
    expect(isNewerVersion('1.0.0', '1')).toBe(false);
  });
});

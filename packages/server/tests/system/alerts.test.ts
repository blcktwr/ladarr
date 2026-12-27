import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectAlerts } from '../../src/system/alerts.ts';
import { startTestApp } from '../helpers/test-app.ts';

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeEach(async () => {
  app = await startTestApp();
});
afterEach(() => app.close());

const alerts = async () => (await app.get('/alerts')).body.alerts as { id: string; title: string; message: string; params?: Record<string, string | number> }[];

const link = { label: 'Open settings', to: '/settings' };
const problems = [
  { id: 'problem:indexers_missing', title: 'No indexer is set.', message: 'Add an indexer in Settings.', link },
  { id: 'problem:metadata_missing', title: 'No metadata provider is connected.', message: 'Build the image with a TMDB key.', link },
];

describe('alerts', () => {
  it('turns each problem into an alert, in the order of the problems', async () => {
    expect(await alerts()).toEqual(problems);
  });

  it('links the alert of a missing download client to the connections section', async () => {
    expect(await collectAlerts({ clientCheck: async () => 'unconfigured' })).toEqual([
      { id: 'problem:client_missing', title: 'No download client is set.', message: 'Add qBittorrent in Settings.', link: { label: 'Open settings', to: '/settings#connections' } },
      ...problems,
    ]);
  });

  it('gives only the alert of an update that is not complete the tone danger, and no link', async () => {
    expect(await collectAlerts({ toolsOutdated: () => true })).toEqual([
      ...problems,
      { id: 'problem:update_command', title: 'This update is not complete.', message: 'Run "update" in the terminal of the container.', tone: 'danger' },
    ]);
  });

  it('leaves out a stopped target', async () => {
    app.db.data.queue['movie:1'] = { id: 'movie:1', reason: { code: 'no_results' }, branch: null } as never;
    expect(await alerts()).toEqual(problems);
  });

  it('leaves out the problems of a library folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ladarr-alerts-'));
    const path = join(dir, 'movies');
    mkdirSync(path);
    try {
      const added = await app.post('/roots', { path, mediaType: 'movie' });
      rmSync(path, { recursive: true });
      // The folder problem stays in the status of the system.
      expect((await app.get('/system/status')).body.problems.map((problem: { id: string }) => problem.id)).toContain(`root_not_found:${added.body.id}`);
      expect(await alerts()).toEqual(problems);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('needs a session', async () => {
    expect((await fetch(`${app.base}/alerts`)).status).toBe(401);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { startTestApp } from '../helpers/test-app.ts';

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeEach(async () => {
  app = await startTestApp();
});
afterEach(() => app.close());

const settings = async () => (await app.get('/settings')).body.settings;

describe('the automatic update setting of the API', () => {
  it('is off by default', async () => {
    expect((await settings()).autoUpdate).toBe(false);
  });

  it('saves on and off', async () => {
    for (const autoUpdate of [true, false]) {
      expect((await app.patch('/settings', { autoUpdate })).status).toBe(200);
      expect((await settings()).autoUpdate).toBe(autoUpdate);
    }
  });

  it.each(['true', 'false', 1, 0, null, {}, [true]])('rejects %j and changes nothing', async (autoUpdate) => {
    expect((await app.patch('/settings', { autoUpdate: true })).status).toBe(200);
    const before = await settings();
    const res = await app.patch('/settings', { theme: 'light', autoUpdate });
    expect(res).toMatchObject({ status: 400, body: { error: 'invalid_setting', field: 'autoUpdate' } });
    expect(await settings()).toEqual(before);
  });
});

describe('the automatic update setting of an older file', () => {
  it('is off for a file without the setting', () => {
    const data = emptyData();
    delete (data.settings as unknown as Record<string, unknown>).autoUpdate;
    expect(withDefaults(data).settings).toMatchObject({ autoUpdate: false });
  });

  it('keeps the saved value', () => {
    const data = emptyData();
    Object.assign(data.settings, { autoUpdate: true });
    expect(withDefaults(data).settings).toMatchObject({ autoUpdate: true });
  });
});

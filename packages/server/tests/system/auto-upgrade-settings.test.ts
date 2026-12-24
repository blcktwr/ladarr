import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyData, withDefaults } from '../../src/core/db.ts';
import { startTestApp } from '../helpers/test-app.ts';

const OFF = { quality: false, audio: false, repack: false, hdr: false, channels: false, pack: false };

let app: Awaited<ReturnType<typeof startTestApp>>;
beforeEach(async () => {
  app = await startTestApp();
});
afterEach(() => app.close());

const settings = async () => (await app.get('/settings')).body.settings;

describe('the upgrade settings API', () => {
  it('has every upgrade off by default', async () => {
    expect((await settings()).autoUpgrade).toEqual(OFF);
  });

  it.each(Object.keys(OFF))('saves %s on and off, and keeps the other keys', async (key) => {
    expect((await app.patch('/settings', { autoUpgrade: { [key]: true } })).status).toBe(200);
    expect((await settings()).autoUpgrade).toEqual({ ...OFF, [key]: true });
    expect((await app.patch('/settings', { autoUpgrade: { [key]: false } })).status).toBe(200);
    expect((await settings()).autoUpgrade).toEqual(OFF);
  });

  it('merges the keys into the saved object', async () => {
    await app.patch('/settings', { autoUpgrade: { audio: true, pack: true } });
    const res = await app.patch('/settings', { autoUpgrade: { hdr: true, pack: false } });
    expect(res.body.settings.autoUpgrade).toEqual({ ...OFF, audio: true, hdr: true });
    expect((await settings()).autoUpgrade).toEqual({ ...OFF, audio: true, hdr: true });
  });

  it.each([
    { audio: 'yes' },
    { audio: 1 },
    { audio: null },
    { nope: true },
    { quality: true, nope: true },
    null,
    true,
    'audio',
    [true],
  ])('rejects %j and changes nothing', async (autoUpgrade) => {
    await app.patch('/settings', { autoUpgrade: { repack: true } });
    const before = await settings();
    const res = await app.patch('/settings', { theme: 'light', autoUpgrade });
    expect(res).toMatchObject({ status: 400, body: { error: 'invalid_setting', field: 'autoUpgrade' } });
    expect(await settings()).toEqual(before);
  });
});

describe('the upgrade settings of an older file', () => {
  const load = (autoUpgrade?: object) => {
    const data = emptyData();
    const saved = data.settings as unknown as Record<string, unknown>;
    if (autoUpgrade === undefined) delete saved.autoUpgrade;
    else saved.autoUpgrade = autoUpgrade;
    return withDefaults(data).settings as unknown as Record<string, unknown>;
  };

  it('gives every key off to a file without the setting', () => {
    expect(load().autoUpgrade).toEqual(OFF);
  });

  it('gives off to each absent key, and keeps the saved ones', () => {
    expect(load({ audio: true, pack: true }).autoUpgrade).toEqual({ ...OFF, audio: true, pack: true });
  });

  it('drops the old upgrades setting, which is another key', () => {
    const data = emptyData();
    Object.assign(data.settings, { upgrades: { enabled: true, stopAt: 'webdl-1080' } });
    const next = withDefaults(data).settings as unknown as Record<string, unknown>;
    expect(next).not.toHaveProperty('upgrades');
    expect(next.autoUpgrade).toEqual(OFF);
  });
});

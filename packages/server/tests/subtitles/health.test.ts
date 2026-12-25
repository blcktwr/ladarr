import { afterEach, describe, expect, it, vi } from 'vitest';
import { open } from '../../src/core/db.ts';
import { collectProblems } from '../../src/system/health.ts';
import type { Db, Sources } from '../../src/types.ts';
import { fakeTools } from '../helpers/test-subtitles.ts';
import { startPipeline } from '../helpers/test-pipeline.ts';

async function setup(sync: Db['data']['settings']['subtitles']['sync'], providers: Db['data']['subtitleProviders'] = { yifysubtitles: {} }) {
  const db = await open('unused.json');
  db.data.settings.subtitles.sync = sync;
  db.data.subtitleProviders = providers;
}

const missing = async (sources: Sources) => (await collectProblems(sources)).find((problem) => problem.id === 'sync_missing');

describe('the sync tool problem', () => {
  it.each(['alass', 'ffsubsync', 'lapse'] as const)('says that %s is not installed, with an action', async (tool) => {
    await setup(tool);
    const syncInstalled = vi.fn(async () => false);
    expect(await missing({ syncInstalled })).toEqual({
      id: 'sync_missing',
      message: 'The sync tool {name} is not installed.',
      action: 'Select a different sync tool in Settings.',
      params: { name: tool },
    });
    expect(syncInstalled).toHaveBeenCalledWith(tool);
  });

  it('has no problem when the tool is installed', async () => {
    await setup('alass');
    expect(await missing({ syncInstalled: async () => true })).toBeUndefined();
  });

  it('has no problem with no provider, or with no sync tool', async () => {
    const syncInstalled = async () => false;
    await setup('alass', {});
    expect(await missing({ syncInstalled })).toBeUndefined();
    await setup('none');
    expect(await missing({ syncInstalled })).toBeUndefined();
  });
});

describe('the status of the server', () => {
  let tools: ReturnType<typeof fakeTools> | undefined;
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    tools?.remove();
    await stop?.();
    tools = stop = undefined;
  });

  it('has the problem when the selected tool is not on PATH', async () => {
    const pipe = await startPipeline();
    const api = await pipe.api();
    stop = async () => {
      api.close();
      await pipe.stop();
    };
    pipe.db.data.subtitleProviders = { yifysubtitles: {} };
    pipe.db.data.settings.subtitles.sync = 'lapse';
    // An empty PATH, also on a machine that has the tool.
    tools = fakeTools({ only: true });
    const { problems } = (await api.get('/system/status')).body;
    expect(problems).toContainEqual(expect.objectContaining({ id: 'sync_missing', params: { name: 'lapse' } }));
  });
});

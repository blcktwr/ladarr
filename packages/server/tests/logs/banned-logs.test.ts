import { afterEach, describe, expect, it } from 'vitest';
import { catalog, closeLog, log, titleFields } from '../../src/core/log.ts';
import type { Title } from '../../src/types.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { addTitles, BANNED, film, show } from '../helpers/test-banned.ts';
import { startLogs } from '../helpers/test-logs.ts';

let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
let logs: ReturnType<typeof startLogs> | undefined;
afterEach(async () => {
  app?.close();
  await logs?.stop();
  app = logs = undefined;
});

// A line of an episode of a series.
const episodeFields = (title: Title) => ({ itemId: `${title.key}:1x1`, itemType: 'tv', titleKey: title.key, title: title.meta.title, target: 'S01E01' });

// Writes the lines of one title: the two kinds of item lines, and a system line for each field that can carry its key.
function write(title: Title) {
  const { key, meta: { title: name } } = title;
  catalog.info('added', `${name}: title line`, titleFields(title));
  if (title.mediaType === 'tv') catalog.info('search', `${name}: episode line`, episodeFields(title));
  log.info(`${name}: system line with key`, { key });
  log.warn(`${name}: system line with titleKey`, { titleKey: key });
  log.info(`${name}: system line with itemId`, { itemId: title.mediaType === 'tv' ? `${key}:1x1` : key });
}

async function start() {
  logs = startLogs();
  app = await startTestApp();
  const closed = [film(101, 'hi', 'Hindi Film'), show(201, 'zh', 'Chinese Show')];
  const open = [film(102, 'en', 'Open Movie'), show(202, '', 'Silent Show')];
  addTitles(app.db, ...closed, ...open);
  log.info('A line with no key', { port: 1 });
  // The lines of the banned titles are the newest ones.
  for (const title of [...open, ...closed]) write(title);
  // The lines reach the files, and nothing writes more lines.
  await closeLog();
  const read = async (query = '') => (await app!.get(`/system/logs${query}`)).body.entries.map((entry: { message: string }) => entry.message) as string[];
  const ban = async (bannedLanguages = BANNED) => expect((await app!.patch('/settings', { bannedLanguages })).status).toBe(200);
  return { read, ban };
}

const ofBanned = (message: string) => /^(Hindi Film|Chinese Show):/.test(message);

describe('banned titles in the system log', () => {
  it.each(['', '?type=catalog', '?type=system', '?itemType=movie', '?itemType=tv'])('leaves the lines of banned titles out of /system/logs%s until the ban goes', async (query) => {
    const { read, ban } = await start();
    const before = await read(query);
    const open = before.filter((message) => !ofBanned(message));
    await ban();
    expect(await read(query)).toEqual(open);
    await ban([]);
    expect(await read(query)).toEqual(before);
  });

  it('keeps the lines of open titles and the lines with no key', async () => {
    const { read, ban } = await start();
    await ban();
    expect(await read()).toEqual([
      'A line with no key',
      'Open Movie: title line',
      'Open Movie: system line with key',
      'Open Movie: system line with titleKey',
      'Open Movie: system line with itemId',
      'Silent Show: title line',
      'Silent Show: episode line',
      'Silent Show: system line with key',
      'Silent Show: system line with titleKey',
      'Silent Show: system line with itemId',
    ]);
  });

  it('fills the limit with the lines that show', async () => {
    const { read, ban } = await start();
    await ban();
    expect(await read('?limit=2')).toEqual(['Silent Show: system line with titleKey', 'Silent Show: system line with itemId']);
  });

  it.each([
    ['movie:101', 'movie:999', 'movie:102'],
    ['tv:201', 'tv:999', 'tv:202'],
    ['tv:201:1x1', 'tv:999:1x1', 'tv:202:1x1'],
  ])('answers the log of item %s like the log of an unknown item', async (banned, unknown, open) => {
    const { read, ban } = await start();
    await ban();
    expect(await read(`?itemId=${banned}`)).toEqual(await read(`?itemId=${unknown}`));
    expect(await read(`?itemId=${open}`)).not.toEqual([]);
  });
});

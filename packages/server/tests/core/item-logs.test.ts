import { move } from '../helpers/test-queue.ts';
import type { LogEntry } from '@ladarr/shared/types';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { open, withDefaults } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { catalog, closeLog, deleteItemLog, log, logToFile, recentLogs, titleFields } from '../../src/core/log.ts';
import { createQueue } from '../../src/library/downloads/queue.ts';
import { dropTargets, dropTitle } from '../../src/library/tools/remove.ts';
import { movie } from '../helpers/test-fixtures.ts';

const dir = mkdtempSync(join(tmpdir(), 'ladarr-item-logs-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => closeLog());

let cases = 0;
// A folder of its own for each test, so the files of one test do not count in the next.
const start = (maxBytes?: number) => {
  const file = join(dir, `case-${++cases}`, 'ladarr.log');
  logToFile(file, maxBytes);
  return file;
};

// The name of the per-item file: every run of characters outside [A-Za-z0-9] becomes one underscore.
const itemPath = (file: string, id: string) => join(dirname(file), 'items', `${id.replace(/[^A-Za-z0-9]+/g, '_')}.log`);
const files = (file: string) => readdirSync(join(dirname(file), 'items')).sort();

const itemEntries = (file: string, id: string): LogEntry[] =>
  readFileSync(itemPath(file, id), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry);

// A catalog log follows one target of a title.
const fields = (itemId: string, itemType: string, titleKey: string, target: string) => ({ itemId, itemType, titleKey, title: 'Title', target });
const movieFields = (id: string) => fields(id, 'movie', id, 'Movie');
const messages = async (itemId: string) => (await recentLogs(1_000, { itemId })).map((line) => line.message);

describe('item logs', () => {
  it('writes a catalog line to the file of its item and to the file of its title, in the queue or not', async () => {
    await open('unused.json');
    const file = start();

    catalog.info('search', 'Movie line', movieFields('movie:2'));
    catalog.info('search', 'Episode line', { ...fields('tv:1:1x2', 'tv', 'tv:1', 'S01E02'), episode: 'Pilot' });

    await closeLog();
    expect(files(file)).toEqual(['movie_2.log', 'tv_1.log', 'tv_1_1x2.log']);
    // A line whose item is its title goes to the file one time.
    expect(itemEntries(file, 'movie:2').map((line) => line.message)).toEqual(['Movie line']);
    const own = itemEntries(file, 'tv:1:1x2');
    expect(own).toMatchObject([{ type: 'catalog', event: 'search', message: 'Episode line', itemId: 'tv:1:1x2', target: 'S01E02' }]);
    expect(itemEntries(file, 'tv:1')).toEqual(own);
    // The line of the item file is the same line as the line of the app log.
    expect(own[0]).toEqual((await recentLogs(10)).at(-1));
  });

  it('gives the log of a title with the lines of its targets, and the log of a target with its own lines', async () => {
    await open('unused.json');
    start();

    catalog.info('metadata', 'Series line', fields('tv:1', 'tv', 'tv:1', 'Series'));
    catalog.info('search', 'First episode line', fields('tv:1:1x1', 'tv', 'tv:1', 'S01E01'));
    catalog.info('search', 'Second episode line', fields('tv:1:1x2', 'tv', 'tv:1', 'S01E02'));

    expect(await messages('tv:1')).toEqual(['Series line', 'First episode line', 'Second episode line']);
    expect(await messages('tv:1:1x1')).toEqual(['First episode line']);
  });

  it('reads the whole item file after the app log rotates, with no limit and with the filters', async () => {
    await open('unused.json');
    const file = start(500);

    const movie = movieFields('movie:1');
    catalog.info('search_started', 'First', movie, { requestId: 'req-1' });
    catalog.info('search', 'Second', movie);
    catalog.info('search_ended', 'Third', movie);
    // Enough entries to rotate the app log more than once, so the first one leaves the file and its backup.
    for (let i = 0; i < 300; i++) log.info('filler', { i });

    await closeLog();
    expect(readdirSync(dirname(file))).toContain('ladarr.log.1');
    expect((await recentLogs(1_000)).some((line) => line.event === 'search_started')).toBe(false);

    expect((await recentLogs(1, { itemId: 'movie:1' })).map((line) => line.message)).toEqual(['First', 'Second', 'Third']);
    expect(await recentLogs(1, { itemId: 'movie:1', type: 'catalog', itemType: 'movie' })).toHaveLength(3);
    expect(await recentLogs(1, { itemId: 'movie:1', type: 'system' })).toEqual([]);
    expect(await recentLogs(1, { itemId: 'movie:1', itemType: 'tv' })).toEqual([]);
    expect((await recentLogs(1, { itemId: 'movie:1', requestId: 'req-1' })).map((line) => line.message)).toEqual(['First']);
  });

  it('keeps a system log that names an item in the app log only', async () => {
    await open('unused.json');
    const file = start();

    log.info('Server started', { itemId: 'movie:1', itemType: 'movie' });

    await closeLog();
    expect(existsSync(itemPath(file, 'movie:1'))).toBe(false);
    expect(await recentLogs(10, { itemId: 'movie:1' })).toEqual([]);
    expect((await recentLogs(10)).map((line) => line.message)).toEqual(['Server started']);
  });

  it('shows the lines that came before the queue entry, and the old lines of the file', async () => {
    const db = await open('unused.json');
    const file = start();
    const film = movie({ addedAt: Date.now() - 60_000 });
    db.data.titles[film.key] = film;

    catalog.info('added', 'Added', titleFields(film));
    // A line that an older version wrote, also one before the title was added.
    const old = { time: '2020-01-01T00:00:00.000Z', level: 'info', type: 'catalog', event: 'moved', ...movieFields(film.key), message: 'Old line' };
    appendFileSync(itemPath(file, film.key), `${JSON.stringify(old)}\n`);
    createQueue(createEvents(), () => {}).ensure(film.key, null, null).createdAt = Date.now() + 60_000;

    expect((await messages(film.key)).slice(0, 2)).toEqual(['Added', 'Old line']);
  });

  it('keeps the file of an item that is available or cancelled', async () => {
    const db = await open('unused.json');
    const file = start();
    const queue = createQueue(createEvents(), () => {});
    const done = queue.ensure('movie:1', null, null);
    const stopped = queue.ensure('movie:2', null, null);
    catalog.info('search_started', 'Done', movieFields('movie:1'));
    catalog.info('search_started', 'Stopped', movieFields('movie:2'));

    move(queue, done, { stage: 'available' }, 'imported');
    move(queue, stopped, { branch: 'cancelled' }, 'cancelled by the user');
    catalog.info('import_completed', 'Last', movieFields('movie:1'));

    expect(db.data.queue['movie:1']!.state.kind).toBe('available');
    expect(await messages('movie:1')).toEqual(expect.arrayContaining(['Done', 'Last']));
    expect(await messages('movie:2')).toContain('Stopped');
    expect(existsSync(itemPath(file, 'movie:1'))).toBe(true);
  });

  it('keeps every file when the log opens again, also with a removed setting of an older version', async () => {
    const db = await open('unused.json');
    const file = start();
    catalog.info('search_started', 'First', movieFields('movie:1'));
    await closeLog();

    db.data = withDefaults({ ...db.data, settings: { ...db.data.settings, keepQueueLogs: false } as typeof db.data.settings });
    expect(db.data.settings).not.toHaveProperty('keepQueueLogs');
    logToFile(file);
    // The item is not in the queue.
    expect(await messages('movie:1')).toEqual(['First']);
    catalog.info('search', 'Second', movieFields('movie:1'));
    await closeLog();
    expect(itemEntries(file, 'movie:1').map((line) => line.message)).toEqual(['First', 'Second']);
  });

  it('removes the files of the targets that the user removes', async () => {
    await open('unused.json');
    const file = start();
    const queue = createQueue(createEvents(), () => {});
    const first = queue.ensure('tv:1', 1, 1);
    queue.ensure('tv:1', 1, 2);
    for (const [id, target] of [['tv:1:1x1', 'S01E01'], ['tv:1:1x2', 'S01E02']] as const) catalog.info('search_started', target, fields(id, 'tv', 'tv:1', target));

    dropTargets([first]);

    expect(files(file)).toEqual(['tv_1.log', 'tv_1_1x2.log']);
    expect(await messages('tv:1:1x1')).toEqual([]);
  });

  it('removes the files of a title and of its targets when the title leaves the library', async () => {
    await open('unused.json');
    const file = start();
    const queue = createQueue(createEvents(), () => {});
    queue.ensure('tv:1', 1, 1);
    queue.ensure('movie:2', null, null);
    catalog.info('search_started', 'Episode', fields('tv:1:1x1', 'tv', 'tv:1', 'S01E01'));
    catalog.info('search_started', 'Other', movieFields('movie:2'));

    dropTitle('tv:1', queue);

    expect(files(file)).toEqual(['movie_2.log']);
  });

  it('deletes the file of an item, also when it has none', async () => {
    await open('unused.json');
    const file = start();
    catalog.info('search_started', 'Search', movieFields('movie:1'));

    deleteItemLog('movie:1');

    expect(existsSync(itemPath(file, 'movie:1'))).toBe(false);
    expect(await messages('movie:1')).toEqual([]);
    expect(() => deleteItemLog('movie:1')).not.toThrow();
    expect(() => deleteItemLog('movie:99')).not.toThrow();
  });

  it('keeps each item file at 512 KB, and removes the oldest full lines first', async () => {
    await open('unused.json');
    const file = start();
    const limit = 512 * 1024;
    // About 15 KB for each line, so 60 lines pass the limit.
    const filler = Array.from({ length: 8 }, () => 'x'.repeat(1_900));
    catalog.info('search', 'Small file', movieFields('movie:2'));
    let largest = 0;
    for (let i = 0; i < 60; i++) {
      catalog.info('search', `Line ${i}`, movieFields('movie:1'), { filler });
      largest = Math.max(largest, statSync(itemPath(file, 'movie:1')).size);
    }

    expect(largest).toBeLessThanOrEqual(limit);
    await closeLog();
    expect(statSync(itemPath(file, 'movie:1')).size).toBeLessThanOrEqual(limit);
    // Every line of the file is whole, and the lines that stay are the newest ones.
    const kept = itemEntries(file, 'movie:1').map((line) => line.message);
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, index) => `Line ${60 - kept.length + index}`));
    // The file keeps a good part of its history.
    expect(kept.length).toBeGreaterThan(10);
    expect(itemEntries(file, 'movie:2').map((line) => line.message)).toEqual(['Small file']);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, open, set } from '../../src/core/db.ts';
import { removeTorrent } from '../../src/library/tools/remove.ts';
import { movie } from '../helpers/test-fixtures.ts';
import type { Title } from '../../src/types.ts';

const HASH = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

let remove: ReturnType<typeof vi.fn>;
const handle = () => ({ api: { remove } }) as unknown as Parameters<typeof removeTorrent>[0];

function seed() {
  const item: Title = { ...movie(), torrents: [{ clientId: 'c1', hash: HASH, season: null, number: null }, { clientId: 'c1', hash: OTHER, season: null, number: null }, { clientId: 'c2', hash: HASH, season: null, number: null }] };
  db.data.titles[item.key] = item;
  db.data.sentTorrents = { [HASH]: 1, [OTHER]: 2 };
  return item;
}

beforeEach(async () => {
  set(await open('unused.json'));
  remove = vi.fn(async () => {});
});

describe('removeTorrent', () => {
  it('deletes the files with the torrent when the caller gives no choice', async () => {
    await removeTorrent(handle(), { clientId: 'c1', hash: HASH });
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(HASH, true);
  });

  it.each([true, false])('gives deleteFiles %s to the client', async (deleteFiles) => {
    await removeTorrent(handle(), { clientId: 'c1', hash: HASH }, undefined, deleteFiles);
    expect(remove).toHaveBeenCalledWith(HASH, deleteFiles);
  });

  it.each([true, false])('drops the record of the sent torrent, and the torrent of the title, with deleteFiles %s', async (deleteFiles) => {
    const item = seed();
    await removeTorrent(handle(), { clientId: 'c1', hash: HASH }, item, deleteFiles);
    expect(db.data.sentTorrents).toEqual({ [OTHER]: 2 });
    expect(item.torrents).toEqual([
      { clientId: 'c1', hash: OTHER, season: null, number: null },
      { clientId: 'c2', hash: HASH, season: null, number: null },
    ]);
  });

  it.each([true, false])('drops the record of the sent torrent when there is no title, with deleteFiles %s', async (deleteFiles) => {
    seed();
    await removeTorrent(handle(), { clientId: 'c1', hash: HASH }, undefined, deleteFiles);
    expect(db.data.sentTorrents).toEqual({ [OTHER]: 2 });
  });

  it.each([true, false])('keeps every record when the client cannot delete the torrent, with deleteFiles %s', async (deleteFiles) => {
    const item = seed();
    remove.mockRejectedValueOnce(new Error('Client unreachable'));
    await expect(removeTorrent(handle(), { clientId: 'c1', hash: HASH }, item, deleteFiles)).rejects.toThrow('Client unreachable');
    expect(db.data.sentTorrents).toEqual({ [HASH]: 1, [OTHER]: 2 });
    expect(item.torrents).toHaveLength(3);
  });
});

// The import script, over a copy of the config folder of trakarr that the test makes. The ledger of trakarr counts
// `uploaded + past_uploaded` and `downloaded + past_downloaded - free_downloaded`, and adds the purchases.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, emptyData, open, withDefaults } from '../../src/core/db.ts';
import { totals } from '../../src/library/ratio/engine.ts';
import { ANNOUNCE, changes, config, HOUR, key, MERIDIAN, set, start, startQbit, stopRatios, sum, T0, torrent, TRACKER, type Qbit } from '../helpers/test-ratio.ts';
import type { Data } from '../../src/types.ts';

const SCRIPT = fileURLToPath(new URL('../../scripts/import-trakarr.ts', import.meta.url));
const [A, B, C, D, E, F] = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) => letter.repeat(40)) as [string, string, string, string, string, string];

// The tables of `store.ts` of trakarr.
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, scope TEXT NOT NULL,
    message TEXT NOT NULL, fields TEXT
  );
  CREATE INDEX IF NOT EXISTS logs_at ON logs (at);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    test_mode INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rule_state (
    rule_id TEXT PRIMARY KEY, state TEXT NOT NULL, since INTEGER NOT NULL, prowlarr TEXT
  );
  CREATE TABLE IF NOT EXISTS held (
    hash TEXT PRIMARY KEY, rule_id TEXT NOT NULL, name TEXT NOT NULL, action TEXT NOT NULL,
    dl_limit INTEGER NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ledger (
    hash TEXT PRIMARY KEY, domains TEXT NOT NULL,
    uploaded INTEGER NOT NULL, downloaded INTEGER NOT NULL,
    past_uploaded INTEGER NOT NULL, past_downloaded INTEGER NOT NULL, removed INTEGER NOT NULL,
    free_downloaded INTEGER NOT NULL DEFAULT 0
  );
`;

// hash, domains, uploaded, downloaded, past_uploaded, past_downloaded, removed, free_downloaded
type LedgerRow = [string, string[], number, number, number, number, 0 | 1, number];
const LEDGER: LedgerRow[] = [
  [A, [TRACKER], 1000, 500, 200, 300, 0, 100],
  // The free part is more than the current download.
  [B, [TRACKER], 50, 300, 10, 1000, 0, 500],
  [C, ['kestrel.example'], 0, 0, 400, 900, 1, 200],
  [D, ['meridian.example'], 800, 1600, 0, 0, 0, 0],
  [E, ['meridian.example', TRACKER], 5, 7, 0, 0, 0, 0],
  [F, ['open.example'], 0, 0, 10, 20, 1, 0],
];

// What trakarr shows for each rule, with the purchases.
const EXPECTED = {
  kestrel: { uploaded: 4165, downloaded: 2207 },
  meridian: { uploaded: 1505, downloaded: 1607 },
  osprey: { uploaded: 0, downloaded: 0 },
  open: { uploaded: 10, downloaded: 20 },
};

const freeleech = { from: Date.now() - HOUR, until: Date.now() + 24 * HOUR };
const prowlarr = { indexerId: 1, heldProfileId: 2, restoreProfileId: 3 };
const RULES = [
  { id: 'kestrel', name: 'Kestrel', domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false, action: 'throttle', prowlarr: null, enabled: true },
  { id: 'meridian', name: 'Meridian', domains: ['meridian.example', 'alt.meridian.example'], holdBelow: 0.8, releaseAbove: 1.2, byBuffer: true, action: 'stop', prowlarr, enabled: false },
  // A rule that the user wrote in the file, with no optional keys.
  { id: 'osprey', name: 'Osprey', domains: ['osprey.example'], holdBelow: 0.5, releaseAbove: 0.6 },
];
const TRACKERS = [
  { domain: TRACKER, purchases: [{ id: 'p1', bytes: 3000, at: T0 }, { id: 'p2', bytes: -500, at: null }], freeleech, pinned: true },
  // A total that trakarr kept before it kept purchases.
  { domain: 'meridian.example', bought: 700 },
  { domain: 'open.example', purchases: [], freeleech: null, pinned: true },
];

let dir: string;
let copy: string;
let configDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ladarr-import-'));
  copy = mkdtempSync(join(dir, 'trakarr-'));
  configDir = mkdtempSync(join(dir, 'config-'));
});

afterEach(async () => {
  await stopRatios();
  rmSync(dir, { recursive: true, force: true });
});

// The files that the user copies from the config folder of trakarr.
function writeCopy({ rules = RULES as object[] | null, trackers = TRACKERS as object[] | null, database = true } = {}) {
  if (rules) writeFileSync(join(copy, 'rules.json'), JSON.stringify(rules));
  if (trackers) writeFileSync(join(copy, 'trackers.json'), JSON.stringify(trackers));
  if (!database) return;
  const source = new DatabaseSync(join(copy, 'trakarr.db'));
  source.exec(SCHEMA);
  const state = source.prepare('INSERT INTO rule_state (rule_id, state, since, prowlarr) VALUES (?, ?, ?, ?)');
  state.run('kestrel', 'held', T0, JSON.stringify({ indexerId: 1, profileId: 2, restoreProfileId: 3 }));
  state.run('meridian', 'ok', T0, null);
  const ledger = source.prepare('INSERT INTO ledger (hash, domains, uploaded, downloaded, past_uploaded, past_downloaded, removed, free_downloaded) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [hash, domains, ...numbers] of LEDGER) ledger.run(hash, JSON.stringify(domains), ...numbers);
  source.close();
}

// The data of ladarr before the import, with client `a`.
function writeData(port = 1, ratio: Partial<Data['ratio']> = {}) {
  const data = emptyData();
  data.apiKey = 'api-key';
  data.queuePaused = true;
  data.downloadClients = [config('a', port), config('b', 2)];
  data.ratio = { ...data.ratio, ...ratio };
  writeFileSync(join(configDir, 'db.json'), JSON.stringify(data));
}

const run = (clientId = 'a') => spawnSync(process.execPath, [SCRIPT, copy, clientId], { env: { ...process.env, NODE_ENV: 'production', LADARR_CONFIG_DIR: configDir }, encoding: 'utf8', timeout: 20_000 });

const text = () => readFileSync(join(configDir, 'db.json'), 'utf8');

// The data as ladarr reads it at its start.
function saved(): Data {
  const queue = join(configDir, 'queue.json');
  return { ...JSON.parse(text()), ...(existsSync(queue) ? JSON.parse(readFileSync(queue, 'utf8')) : {}) } as Data;
}

function imported() {
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  return saved();
}

function ratios(data: Data) {
  const of = (...domains: string[]) => totals({ domains }, data.ratio);
  return { kestrel: of('kestrel.example'), meridian: of('meridian.example', 'alt.meridian.example'), osprey: of('osprey.example'), open: of('open.example') };
}

describe('the import from trakarr', () => {
  it('keeps the ratio of each rule, and of each tracker with no rule', () => {
    writeCopy();
    writeData();

    expect(ratios(imported())).toEqual(EXPECTED);
  });

  it('keeps each rule with its state and its old enabled value', () => {
    writeCopy();
    writeData();

    const { rules } = imported().ratio;

    expect(rules).toEqual([
      { id: 'kestrel', domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false, action: 'throttle', enabled: true, state: 'held' },
      { id: 'meridian', domains: ['meridian.example', 'alt.meridian.example'], holdBelow: 0.8, releaseAbove: 1.2, byBuffer: true, action: 'stop', enabled: false, state: 'ok' },
      { id: 'osprey', domains: ['osprey.example'], holdBelow: 0.5, releaseAbove: 0.6, byBuffer: false, action: 'throttle', enabled: true, state: 'ok' },
    ]);
  });

  it('keeps the purchases and the freeleech windows', () => {
    writeCopy();
    writeData();

    const { trackers } = imported().ratio;

    expect(trackers[TRACKER]).toEqual({ purchases: TRACKERS[0]!.purchases, freeleech });
    expect(trackers['meridian.example']).toEqual({ purchases: [{ id: 'earlier', bytes: 700, at: null }], freeleech: null });
  });

  it('takes the free part off the current counters first, and the rest off the past', () => {
    writeCopy();
    writeData();

    const { ratio } = imported();

    expect(Object.keys(ratio.totals).sort()).toEqual([A, B, C, D, E, F].map((hash) => key(hash)));
    const none = { uploaded: 0, downloaded: 0 };
    expect(ratio.totals[key(A)]).toMatchObject({ domains: [TRACKER], removed: false, uploaded: 1000, downloaded: 500, free: 100, base: none, past: [{ domains: [TRACKER], uploaded: 200, downloaded: 300 }] });
    expect(ratio.totals[key(B)]).toMatchObject({ uploaded: 50, downloaded: 300, free: 300, base: none, past: [{ domains: [TRACKER], uploaded: 10, downloaded: 800 }] });
    expect(ratio.totals[key(C)]).toMatchObject({ removed: true, uploaded: 0, downloaded: 0, free: 0, past: [{ domains: ['kestrel.example'], uploaded: 400, downloaded: 700 }] });
  });

  it('keeps the other data of ladarr, and says what it imported', () => {
    writeCopy();
    const other = { domains: [TRACKER], addedOn: 1, removed: false, uploaded: 3, downloaded: 4, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] };
    writeData(1, { totals: { [key(A, 'b')]: other } });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n').at(-1)).toBe('Imported 3 rules and 6 torrents.');
    const data = saved();
    expect(data.ratio).not.toHaveProperty('testMode');
    expect(data.ratio.held).toEqual({});
    expect(data.ratio.totals[key(A, 'b')]).toEqual(other);
    expect(data.apiKey).toBe('api-key');
    expect(data.queuePaused).toBe(true);
    expect(data.downloadClients.map((client) => client.id)).toEqual(['a', 'b']);
  });

  it('replaces the total of a torrent that ladarr counted before', () => {
    writeCopy();
    writeData(1, { totals: { [key(A)]: { domains: [TRACKER], addedOn: 1000, removed: false, uploaded: 1000, downloaded: 500, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [] } } });

    expect(ratios(imported())).toEqual(EXPECTED);
  });

  it('works when trakarr saved no quota', () => {
    writeCopy({ trackers: null });
    writeData();

    const data = imported();

    expect(data.ratio.trackers).toEqual({});
    expect(ratios(data).kestrel).toEqual({ uploaded: 1665, downloaded: 2207 });
  });

  it('keeps only the domain of an announce address that the user wrote in a rule', () => {
    writeCopy({ rules: [{ ...RULES[0]!, domains: [ANNOUNCE] }] });
    writeData();

    expect(imported().ratio.rules[0]!.domains).toEqual([TRACKER]);
    expect(text()).not.toContain('PASSKEY');
  });
});

describe('the first reads after the import', () => {
  // The torrents that are still in the client, with the counters that trakarr read last.
  async function client(counters: Record<string, { uploaded?: number; downloaded?: number }> = {}) {
    const qbit: Qbit = await startQbit();
    for (const [hash, domains, uploaded, downloaded, , , removed] of LEDGER) {
      if (removed) continue;
      const addresses = domains.map((domain) => (domain === TRACKER ? ANNOUNCE : MERIDIAN));
      torrent(qbit, hash, { progress: 1, state: 'uploading', uploaded, downloaded, ...counters[hash] }, addresses);
    }
    writeCopy();
    writeData(qbit.port);
    const data = imported();
    await open('unused.json');
    db.data = withDefaults(data);
    return { qbit, ...start({ now: Date.now }) };
  }

  it('replace the current counters, and do not add them', async () => {
    const { qbit, watch } = await client();

    await watch.tick();

    expect(sum('kestrel.example')).toEqual(EXPECTED.kestrel);
    expect(sum('meridian.example')).toEqual(EXPECTED.meridian);
    set(qbit, D, { uploaded: 900, downloaded: 1650 });
    await watch.tick();
    expect(sum('meridian.example')).toEqual({ uploaded: 1605, downloaded: 1657 });
    expect(sum('kestrel.example')).toEqual(EXPECTED.kestrel);
    expect(changes(qbit)).toEqual([]);
  });

  it('add both lives of a torrent that the client has again, from zero', async () => {
    const { watch } = await client({ [A]: { uploaded: 40, downloaded: 10 } });

    await watch.tick();

    expect(sum('kestrel.example')).toEqual({ uploaded: EXPECTED.kestrel.uploaded + 40, downloaded: EXPECTED.kestrel.downloaded + 10 });
  });
});

describe('the import stops and changes nothing', () => {
  function refused(clientId = 'a') {
    const before = text();
    const result = run(clientId);
    expect(result.status).not.toBe(0);
    expect(text()).toBe(before);
    return result.stderr;
  }

  it('when two rules overlap, and shows their domains', () => {
    writeCopy({ rules: [{ ...RULES[0]!, id: 'falcon', name: 'Falcon', domains: ['kestrel.example', 'falcon.example'] }, { ...RULES[0]!, id: 'harrier', name: 'Harrier', domains: [TRACKER] }] });
    writeData();

    expect(refused()).toContain('Change them in trakarr: kestrel.example, falcon.example and tracker.kestrel.example.');
  });

  it('when the client is not one of ladarr', () => {
    writeCopy();
    writeData();

    expect(refused('no-such-client')).toContain('no-such-client');
  });

  it('when the folder has no database, and does not make one', () => {
    writeCopy({ database: false });
    writeData();

    expect(refused()).toContain('trakarr.db');
    expect(existsSync(join(copy, 'trakarr.db'))).toBe(false);
  });
});

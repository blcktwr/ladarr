// Imports the rules, the purchases, the freeleech windows, and the totals of trakarr into ladarr.
// 1. Stop trakarr and ladarr.
// 2. Copy rules.json, trackers.json, and trakarr.db (with trakarr.db-wal and trakarr.db-shm, if they exist) from the
//    config folder of trakarr.
// 3. node packages/server/scripts/import-trakarr.ts <copy folder> <ID of the download client>
// Set LADARR_CONFIG_DIR to the config folder of ladarr.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, open } from '../src/core/db.ts';
import { parseRule, takenDomain, toDomain } from '../src/helpers/ratio.ts';
import type { RatioRule } from '../src/types.ts';

type Row = Record<string, string | number>;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [folder, clientId] = process.argv.slice(2);
if (!folder || !clientId) fail('Usage: import-trakarr.ts <copy folder> <ID of the download client>');
// The database must exist, because SQLite makes an empty one for a path with no file.
const file = join(folder, 'trakarr.db');
if (!existsSync(file)) fail(`${file} does not exist.`);
const list = (name: string) => (existsSync(join(folder, name)) ? (JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, any>[]) : []);

await open();
if (!db.data.downloadClients.some((client) => client.id === clientId)) fail(`ladarr has no download client with the ID ${clientId}.`);

const source = new DatabaseSync(file);
const states = new Map((source.prepare('SELECT rule_id, state FROM rule_state').all() as Row[]).map((row) => [row.rule_id, row.state]));
const ledger = source.prepare('SELECT * FROM ledger').all() as Row[];
source.close();

const rules = list('rules.json').map((item): RatioRule => {
  const result = parseRule(item);
  if ('invalid' in result) fail(`The rule ${item.name} has a wrong value: ${result.invalid}.`);
  return { id: String(item.id), ...result.rule, state: states.get(item.id) === 'held' ? 'held' : 'ok' };
});
const all = [...db.data.ratio.rules.filter((rule) => !rules.some((item) => item.id === rule.id)), ...rules];
const overlaps = all.flatMap((rule, i) => all.slice(i + 1).filter((other) => takenDomain(rule.domains, [other])).map((other) => `${rule.name} and ${other.name}`));
if (overlaps.length) fail(`These rules have the same domains. Change them in trakarr: ${overlaps.join(', ')}.`);
db.data.ratio.rules = all;

for (const item of list('trackers.json')) {
  const domain = toDomain(item.domain);
  if (!domain) fail(`trackers.json has a wrong domain: ${item.domain}.`);
  // Before trakarr kept purchases, a tracker had one total of bought upload.
  const purchases: Record<string, any>[] = item.purchases ?? (item.bought > 0 ? [{ id: 'earlier', bytes: item.bought }] : []);
  db.data.ratio.trackers[domain] = { purchases: purchases.map(({ id, bytes, at }) => ({ id, bytes, at: at ?? null })), freeleech: item.freeleech ?? null };
}

for (const row of ledger) {
  const downloaded = Number(row.downloaded);
  const freeDownloaded = Number(row.free_downloaded ?? 0);
  // The free part comes off the current counters first, and the rest off the past.
  const free = Math.min(freeDownloaded, downloaded);
  const domains = (JSON.parse(String(row.domains)) as string[]).sort();
  const past = { domains, uploaded: Number(row.past_uploaded), downloaded: Math.max(Number(row.past_downloaded) - (freeDownloaded - free), 0) };
  db.data.ratio.totals[`${clientId}:${row.hash}`] = {
    domains,
    // trakarr did not keep the time that the client added the torrent. The first read sets it.
    addedOn: 0,
    removed: Boolean(row.removed),
    uploaded: Number(row.uploaded),
    downloaded,
    free,
    base: { uploaded: 0, downloaded: 0 },
    past: past.uploaded || past.downloaded ? [past] : [],
  };
}

db.data.ratio.testMode = true;
await db.write();
console.log(`Imported ${rules.length} rules and ${ledger.length} torrents. Test mode is on.`);

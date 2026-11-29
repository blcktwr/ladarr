import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogEntry } from '@ladarr/shared/types';
import { expect } from 'vitest';
import { closeLog, logToFile, recentLogs } from '../../src/core/log.ts';
import { REASONS } from '../../src/core/reasons.ts';
import { REJECTION_TEXT } from '../../src/library/grab/decide.ts';

// The events that the old logs wrote. No line has them now.
const REMOVED = [
  'queued', 'started', 'moved', 'observed', 'attempt_ended', 'finished', 'empty', 'episodes', 'refreshed', 'available',
  'release_failed', 'download_added', 'download_exists', 'download_failed', 'import_started', 'import_planned',
  'import_staged', 'import_published', 'import_committed', 'import_retired', 'import_blocked', 'import_failed',
];
const CODE = new RegExp(`\\b(${[...new Set([...Object.keys(REASONS), ...Object.keys(REJECTION_TEXT)])].join('|')})\\b`);

// A time in a message, such as "2026-11-29 14:00 UTC".
export const TIME = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC`;

// The app log and the item files of one test, in a folder of their own. Call it before the work that writes lines.
export function startLogs() {
  const dir = mkdtempSync(join(tmpdir(), 'ladarr-lines-'));
  const file = join(dir, 'ladarr.log');
  logToFile(file, 20_000_000);
  return {
    dir,
    file,
    async stop() {
      await closeLog();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The lines of one item, the oldest first.
export const linesOf = (itemId: string) => recentLogs(1_000, { itemId });
export const messagesOf = async (itemId: string) => (await linesOf(itemId)).map((line) => line.message);

const fits = (message: string | RegExp) => (line: LogEntry) => (typeof message === 'string' ? line.message === message : message.test(line.message));
export const matching = async (itemId: string, message: string | RegExp) => (await linesOf(itemId)).filter(fits(message));

// Waits for a line of the item, and returns the first one. A failure shows the messages that the item has.
export async function logged(itemId: string, message: string | RegExp, timeout = 5_000): Promise<LogEntry> {
  await expect.poll(() => messagesOf(itemId), { timeout, interval: 20 }).toContainEqual(typeof message === 'string' ? message : expect.stringMatching(message));
  return (await linesOf(itemId)).find(fits(message))!;
}

// Time for more polls and ticks, to show that a line does not come again.
export const quiet = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

// The time of "Next search: <time>." is the given instant, to the minute.
export function expectNextSearch(message: string, at: number) {
  const found = /Next search: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\.$/.exec(message);
  expect(found, message).not.toBeNull();
  expect(Math.abs(Date.parse(`${found![1]}T${found![2]}:00Z`) - at)).toBeLessThan(60_000);
}

// The rules that every catalog line follows.
export function expectLineRules(lines: LogEntry[]) {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line.type, line.message).toBe('catalog');
    for (const field of ['status', 'phase', 'cause']) expect(line, line.message).not.toHaveProperty(field);
    expect(REMOVED, line.message).not.toContain(line.event);
    expect(line.message).not.toMatch(CODE);
  }
}

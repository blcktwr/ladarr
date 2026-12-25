import type { SubtitleSettings } from '@ladarr/shared/types';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSyncTools, fakeTools, srt } from '../helpers/test-subtitles.ts';

type Files = { video: string; input: string; output: string };

const SETTINGS: SubtitleSettings = {
  sync: 'alass',
  utf8: true,
  defaultProfiles: { movie: null, tv: null },
  alass: { splitPenalty: 7, noSplit: false, fixFramerate: true },
  ffsubsync: { maxOffsetSeconds: 60, fixFramerate: true, gss: false },
  lapse: { confidence: 8, minShiftMs: 0, snap: false },
};

// Each flag with its value, in an order that does not depend on the order of the arguments.
const flags = (args: string[]) => args.join(' ').split(/ (?=-)/).sort();

let dir: string;
let tools: ReturnType<typeof fakeTools>;
let files: Files;

beforeEach(() => {
  // Only the fake programs are on PATH, also on a machine that has the real tools.
  tools = fakeTools({ only: true });
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ladarr-sync-')));
  files = { video: join(dir, 'Movie Name (2019).mkv'), input: join(dir, 'in put.srt'), output: join(dir, 'out put.srt') };
  writeFileSync(files.video, 'video');
  writeFileSync(files.input, srt('text'));
});
afterEach(() => {
  tools.remove();
  rmSync(dir, { recursive: true, force: true });
});

// A new copy of the module, so an answer that it keeps from an earlier test does not count.
const load = () => {
  vi.resetModules();
  return import('../../src/subtitles/sync.ts');
};

const TOOLS = [
  ['alass', 'alass'],
  ['ffsubsync', 'ffs'],
  ['lapse', 'lapse'],
] as const;

describe('sync a subtitle', () => {
  it.each([
    ['alass', 'alass', (f: Files) => [f.video, f.input, f.output], () => ['--split-penalty 7']],
    ['ffsubsync', 'ffs', (f: Files) => [f.video], (f: Files) => ['--max-offset-seconds 60', `-i ${f.input}`, `-o ${f.output}`]],
    ['lapse', 'lapse', (f: Files) => [f.video, f.output], () => ['--confidence 8', '--json', '--min-shift 0', '--no-backup', '--no-sidecar']],
  ] as const)('runs %s with the video as the reference and the default parameters', async (tool, program, first, options) => {
    addSyncTools(tools);
    const { syncSubtitle } = await load();
    expect(await syncSubtitle(tool, files, SETTINGS)).toBe('synced');
    expect(tools.calls(program)).toHaveLength(1);
    const args = tools.calls(program)[0]!;
    expect(args.slice(0, first(files).length)).toEqual(first(files));
    expect(flags(args.slice(first(files).length))).toEqual(options(files));
    expect(readFileSync(files.output, 'utf8')).toContain(`synced by ${program}`);
    expect(readFileSync(files.input, 'utf8')).toBe(srt('text'));
  });

  it.each([
    ['alass', 'alass', { alass: { splitPenalty: 10, noSplit: true, fixFramerate: false } }, ['--disable-fps-guessing', '--no-split', '--split-penalty 10']],
    ['ffsubsync', 'ffs', { ffsubsync: { maxOffsetSeconds: 120, fixFramerate: false, gss: true } }, ['--gss', '--max-offset-seconds 120', '--no-fix-framerate']],
    ['lapse', 'lapse', { lapse: { confidence: 5, minShiftMs: 200, snap: true } }, ['--confidence 5', '--min-shift 200', '--snap']],
  ] as const)('gives %s its saved parameters', async (tool, program, changes, expected) => {
    addSyncTools(tools);
    const { syncSubtitle } = await load();
    expect(await syncSubtitle(tool, files, { ...SETTINGS, ...changes })).toBe('synced');
    expect(flags(tools.calls(program)[0]!)).toEqual(expect.arrayContaining([...expected]));
  });

  it('puts --snap after every other argument of LAPSE', async () => {
    addSyncTools(tools);
    const { syncSubtitle } = await load();
    await syncSubtitle('lapse', files, { ...SETTINGS, lapse: { ...SETTINGS.lapse, snap: true } });
    expect(tools.calls('lapse')[0]!.at(-1)).toBe('--snap');
  });

  it('takes a file that LAPSE leaves as it is as synced', async () => {
    tools.add('lapse', 'exit 0');
    const { syncSubtitle } = await load();
    expect(await syncSubtitle('lapse', files, SETTINGS)).toBe('synced');
    expect(readFileSync(files.output, 'utf8')).toBe(srt('text'));
  });

  it.each(TOOLS)('fails when %s ends with an error', async (tool, program) => {
    // The output is there, but the program says that it failed.
    tools.add(program, `echo partial > '${files.output}'; exit 1`);
    const { syncSubtitle } = await load();
    expect(await syncSubtitle(tool, files, SETTINGS)).toBe('failed');
  });

  // ladarr makes the output of LAPSE itself.
  it.each(TOOLS.slice(0, 2))('fails when %s writes no output', async (tool, program) => {
    tools.add(program, 'exit 0');
    const { syncSubtitle } = await load();
    expect(await syncSubtitle(tool, files, SETTINGS)).toBe('failed');
    expect(existsSync(files.output)).toBe(false);
  });

  it.each(TOOLS)('fails when %s is not installed', async (tool) => {
    const { syncSubtitle } = await load();
    expect(await syncSubtitle(tool, files, SETTINGS)).toBe('failed');
  });

  it('says that LAPSE is not sure for the exit code 3', async () => {
    tools.add('lapse', 'exit 3');
    const { syncSubtitle } = await load();
    expect(await syncSubtitle('lapse', files, SETTINGS)).toBe('unsure');
  });

  it('takes the exit code 3 of another tool as a failure', async () => {
    tools.add('alass', 'exit 3');
    const { syncSubtitle } = await load();
    expect(await syncSubtitle('alass', files, SETTINGS)).toBe('failed');
  });
});

describe('the installed tools', () => {
  it.each(TOOLS)('says that %s is installed when its program is on PATH', async (tool, program) => {
    tools.add(program, 'exit 1');
    const { syncInstalled } = await load();
    expect(await syncInstalled(tool)).toBe(true);
  });

  it.each(TOOLS)('says that %s is not installed when its program is not on PATH', async (tool) => {
    const { syncInstalled } = await load();
    expect(await syncInstalled(tool)).toBe(false);
  });
});

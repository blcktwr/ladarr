import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, constants, copyFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import type { SubtitleSettings, SubtitleSync } from '@ladarr/shared/types';

type Tool = Exclude<SubtitleSync, 'none'>;
type Files = { video: string; input: string; output: string };

const TOOLS: Record<Tool, { program: string; args: (files: Files, settings: SubtitleSettings) => string[] }> = {
  alass: {
    program: 'alass',
    args: ({ video, input, output }, { alass }) => [video, input, output, '--split-penalty', String(alass.splitPenalty), ...(alass.noSplit ? ['--no-split'] : []), ...(alass.fixFramerate ? [] : ['--disable-fps-guessing'])],
  },
  ffsubsync: {
    program: 'ffs',
    args: ({ video, input, output }, { ffsubsync }) => [video, '-i', input, '-o', output, '--max-offset-seconds', String(ffsubsync.maxOffsetSeconds), ...(ffsubsync.fixFramerate ? [] : ['--no-fix-framerate']), ...(ffsubsync.gss ? ['--gss'] : [])],
  },
  // LAPSE edits the output, a copy of the input: its --min-shift works only in place. --snap has an optional value, so it is last.
  lapse: {
    program: 'lapse',
    args: ({ video, output }, { lapse }) => [video, output, '--no-backup', '--no-sidecar', '--json', '--confidence', String(lapse.confidence), '--min-shift', String(lapse.minShiftMs), ...(lapse.snap ? ['--snap'] : [])],
  },
};

// Moves the lines of a subtitle to the speech of the video.
export async function syncSubtitle(tool: Tool, files: Files, settings: SubtitleSettings, signal?: AbortSignal): Promise<'synced' | 'unsure' | 'failed'> {
  const { program, args } = TOOLS[tool];
  if (tool === 'lapse') await copyFile(files.input, files.output);
  return new Promise((resolve) => {
    execFile(program, args(files, settings), { signal, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error) => {
      // The exit code 3 of LAPSE says that it found no timing that it trusts.
      if (error) resolve(tool === 'lapse' && (error as { code?: unknown }).code === 3 ? 'unsure' : 'failed');
      else resolve(existsSync(files.output) ? 'synced' : 'failed');
    });
  });
}

export async function syncInstalled(tool: Tool) {
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    try {
      await access(join(folder, TOOLS[tool].program), constants.X_OK);
      return true;
    } catch {
      // The next folder of PATH can have it.
    }
  }
  return false;
}

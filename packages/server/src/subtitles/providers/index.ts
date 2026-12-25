import type { SubtitleProvider } from '../../types.ts';
import { addic7ed } from './addic7ed.ts';
import { opensubtitlescom } from './opensubtitlescom.ts';
import { subdl } from './subdl.ts';
import { subf2m } from './subf2m.ts';
import { subsource } from './subsource.ts';
import { subtis } from './subtis.ts';
import { subtitlecat } from './subtitlecat.ts';
import { subtitulamostv } from './subtitulamostv.ts';
import { subx } from './subx.ts';
import { supersubtitles } from './supersubtitles.ts';
import { tvsubtitles } from './tvsubtitles.ts';
import { yifysubtitles } from './yifysubtitles.ts';

export { QuotaError } from './quota.ts';

export const providers: SubtitleProvider[] = [
  opensubtitlescom,
  subdl,
  subsource,
  subx,
  addic7ed,
  tvsubtitles,
  subtitulamostv,
  yifysubtitles,
  subtitlecat,
  supersubtitles,
  subtis,
  subf2m,
];

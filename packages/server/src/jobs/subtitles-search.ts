import { statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { db } from '../core/db.ts';
import { outboundFetch } from '../core/http.ts';
import { log } from '../core/log.ts';
import { ffprobeRaw } from '../library/probe.ts';
import { choose } from '../subtitles/choose.ts';
import { decode, encode, languageCode, readSubtitle, sidecars, subtitlePath } from '../subtitles/files.ts';
import { videoHash } from '../subtitles/hash.ts';
import { insecureFetch } from '../subtitles/insecure-fetch.ts';
import { providers as allProviders, QuotaError } from '../subtitles/providers/index.ts';
import { profileOf, subtitlePhases } from '../subtitles/records.ts';
import { syncSubtitle } from '../subtitles/sync.ts';
import type { EnqueueInput, Events, FileSubtitle, Handler, MediaFile, SubtitleProvider, SubtitleQuery, SubtitleResult, Title } from '../types.ts';
import type { SubtitleSettings, TimingSync } from '@ladarr/shared/types';

export const subtitlesSearchJob = (fileId: string): EnqueueInput => ({ type: 'subtitles.search', payload: { fileId }, dedupeKey: `subtitles:${fileId}` });

// The most results that one language downloads.
const TRIES = 3;

type Stage = (stage: 'searching' | 'downloading' | 'importing') => void;
type Video = { path: string; file: MediaFile; title: Title; size: number; signal: AbortSignal; stage: Stage };
type Found = { language: string; source: string; sync: TimingSync; content: Uint8Array };
type Candidate = SubtitleResult & { provider: string };

// The languages that the video has now: its own tracks, and the files next to it.
async function present(video: string, root: string, file: MediaFile): Promise<FileSubtitle[]> {
  const probe = await ffprobeRaw(video);
  const streams = 'data' in probe ? (probe.data.streams ?? []) : [];
  // A forced track has the signs and the foreign lines only.
  const tracks = streams.flatMap((stream) => (stream.codec_type === 'subtitle' && !stream.disposition?.forced ? (languageCode(stream.tags?.language ?? '') ?? []) : []));
  const files = (await sidecars(video)).map(({ language, path }): FileSubtitle => {
    const name = relative(root, path);
    return file.subtitles?.find((item) => item.path === name && item.source !== 'file') ?? { language, source: 'file', path: name };
  });
  return [...[...new Set(tracks)].map((language) => ({ language, source: 'embedded' })), ...files];
}

// Null when the tool is not sure about the timing.
async function synchronize(video: Video, content: Uint8Array, language: string, settings: SubtitleSettings): Promise<{ content: Uint8Array; sync: TimingSync } | null> {
  const { sync, utf8 } = settings;
  const source = decode(content, language);
  const plain = utf8 ? encode(source.text, 'utf-8') : content;
  if (sync === 'none') return { content: plain, sync: 'none' };
  const folder = await mkdtemp(join(tmpdir(), 'ladarr-sync-'));
  try {
    const input = join(folder, 'in.srt');
    const output = join(folder, 'out.srt');
    // UTF-8, so the tool does not guess the code page.
    await writeFile(input, source.text);
    const outcome = await syncSubtitle(sync, { video: video.path, input, output }, settings, video.signal);
    video.signal.throwIfAborted();
    if (outcome === 'unsure') return null;
    if (outcome === 'failed') {
      log.warn('subtitle sync failed', { tool: sync, title: video.title.meta.title, path: video.file.path });
      return { content: plain, sync: 'none' };
    }
    return { content: encode(decode(await readFile(output), language).text, utf8 ? 'utf-8' : source.encoding), sync: 'synced' };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function subtitlesSearchHandler({ events, providers = allProviders, opensubtitlesUrl }: { events: Events; providers?: SubtitleProvider[]; opensubtitlesUrl?: string }): Handler {
  // The end of the quota and the last request of each provider. A restart forgets both, and the service answers again.
  const blocked = new Map<string, number>();
  const turns = new Map<string, number>();
  const hasQuota = (id: string) => !((blocked.get(id) ?? 0) > Date.now());

  function failed(id: string, error: unknown) {
    if (error instanceof QuotaError) blocked.set(id, error.until);
    log.warn('subtitle provider failed', { provider: id, error });
  }

  function fetchOf(provider: SubtitleProvider, settings: Record<string, string | boolean>, signal: AbortSignal): typeof fetch {
    const outbound = outboundFetch(provider.name, settings.verify_ssl === false ? insecureFetch : fetch);
    return async (input, init) => {
      const at = Math.max(Date.now(), (turns.get(provider.id) ?? 0) + (provider.interval ?? 0));
      turns.set(provider.id, at);
      if (at > Date.now()) await sleep(at - Date.now(), undefined, { signal });
      return outbound(input, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
    };
  }

  async function search(video: Video, languages: string[]): Promise<Found[]> {
    const { file, title, signal } = video;
    const settings = db.data.settings.subtitles;
    const order = Object.keys(db.data.subtitleProviders);
    const active = order.flatMap((id) => providers.find((item) => item.id === id && item.media.includes(title.mediaType) && hasQuota(id)) ?? []);
    const episode = title.mediaType === 'tv' ? file.episodes[0] : null;
    if (!active.length || episode === undefined) return [];

    const names = [file.association?.originalName, file.download?.file, file.download?.name].flatMap((name) => (name ? basename(name).replace(/\.(mkv|mp4|m4v|avi|mov|wmv|ts|webm)$/i, '') : []));
    const releases = names.length ? names : [basename(file.path).replace(/\.[^.]+$/, '')];
    const query: Omit<SubtitleQuery, 'languages'> = {
      media: title.mediaType,
      title: title.meta.title,
      year: title.meta.year,
      imdbId: title.meta.imdbId,
      tmdbId: title.tmdbId,
      season: episode?.season ?? null,
      episode: episode?.number ?? null,
      fileName: releases[0]!,
      hash: await videoHash(video.path),
      size: video.size,
    };

    const results: Candidate[] = [];
    for (const provider of active) {
      const saved = db.data.subtitleProviders[provider.id]!;
      const context = { settings: saved, fetch: fetchOf(provider, saved, signal), signal, baseUrl: provider.id === 'opensubtitlescom' ? opensubtitlesUrl : undefined };
      try {
        for (const result of await provider.search({ ...query, languages }, context)) results.push({ ...result, provider: provider.id });
      } catch (error) {
        signal.throwIfAborted();
        failed(provider.id, error);
      }
    }

    const found: Found[] = [];
    for (const language of languages) {
      const { season, episode: number } = query;
      let candidates = choose(results, { language, season, episode: number, releases, providers: order });
      // With no sync tool, only a subtitle that was made for this video is good.
      if (settings.sync === 'none') candidates = candidates.filter((result) => result.hashMatch);
      let tries = 0;
      // The best result that the tool was not sure about. It stays when no other result is better.
      let doubtful: Found | undefined;
      let accepted: Found | undefined;
      for (const result of candidates) {
        if (accepted || tries === TRIES) break;
        if (!hasQuota(result.provider)) continue;
        tries++;
        video.stage('downloading');
        let bytes: Uint8Array;
        try {
          bytes = await result.download();
        } catch (error) {
          signal.throwIfAborted();
          failed(result.provider, error);
          continue;
        }
        video.stage('importing');
        const content = await readSubtitle(bytes, { season, episode: number });
        if (!content) continue;
        const source = result.provider;
        if (result.hashMatch) accepted = { language, source, sync: 'match', content: settings.utf8 ? encode(decode(content, language).text, 'utf-8') : content };
        else {
          const synced = await synchronize(video, content, language, settings);
          if (synced) accepted = { language, source, ...synced };
          else doubtful ??= { language, source, sync: 'none', content: settings.utf8 ? encode(decode(content, language).text, 'utf-8') : content };
        }
      }
      const best = accepted ?? doubtful;
      if (best) found.push(best);
    }
    return found;
  }

  async function searchFile(fileId: string, signal: AbortSignal, stage: Stage) {
    const file = db.data.files[fileId];
    const title = file && db.data.titles[file.titleKey];
    const root = title && db.data.roots[title.rootId];
    const profile = title && profileOf(title);
    if (!file || file.missing || !root || !profile) return;
    const path = file.path;
    const video = join(root.path, path);
    const before = statSync(video, { throwIfNoEntry: false });
    if (!before) return;

    stage('searching');
    const has = await present(video, root.path, file);
    const missing = profile.languages.filter((language) => !has.some((item) => item.language === language));
    const found = missing.length ? await search({ path: video, file, title, size: before.size, signal, stage }, missing) : [];

    // An upgrade or a rename makes these subtitles wrong. No await from here, so the video cannot change below.
    const record = db.data.files[fileId];
    const now = statSync(video, { throwIfNoEntry: false });
    if (!record || record.missing || record.path !== path || now?.size !== before.size || now.mtimeMs !== before.mtimeMs) return;
    const subtitles = [...has];
    for (const { language, source, sync, content } of found) {
      const name = subtitlePath(path, language);
      try {
        writeFileSync(join(root.path, name), content, { flag: 'wx' });
      } catch (error) {
        // A file of the user came in the meantime. It stays.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        continue;
      }
      subtitles.push({ language, source, path: name, sync });
    }
    const pending = !profile.languages.every((language) => subtitles.some((item) => item.language === language));
    if (JSON.stringify([record.subtitles, Boolean(record.subtitlesPending)]) === JSON.stringify([subtitles, pending])) return;
    record.subtitles = subtitles;
    if (pending) record.subtitlesPending = true;
    else delete record.subtitlesPending;
    events.publish('library.changed', { key: title.key });
  }

  return {
    concurrency: 1,
    // A search and a sync take long, so they must not take a slot that an import needs.
    separate: true,
    async run(job, { signal }) {
      const { fileId } = job.payload as { fileId: string };
      try {
        await searchFile(fileId, signal, (stage) => {
          if (subtitlePhases.get(fileId) === stage) return;
          subtitlePhases.set(fileId, stage);
          events.publish('queue.changed');
        });
      } finally {
        subtitlePhases.delete(fileId);
        events.publish('queue.changed');
      }
    },
  };
}

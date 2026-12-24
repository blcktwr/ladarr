import { basename } from 'node:path';
import type { DownloadedQuality } from '@ladarr/shared/types';
import { db, profilesFor } from '../../core/db.ts';
import { isBanned } from '../../helpers/banned.ts';
import { entryId, isActive } from '../downloads/queue.ts';
import { isMonitored } from '../library.ts';
import { compareDecisions } from './decide.ts';
import { hasLanguage } from './media.ts';
import { chainFileRank, sourceLabel } from './quality.ts';
import { parseRelease } from './release.ts';
import type { Decision, Media, MediaFile, RawRelease, ReleaseSource, Title } from '../../types.ts';

// The release that gave a file, or else the words in its name, tell the source and the resolution of the file.
export function qualityOfFile(file: MediaFile): { source: ReleaseSource; resolution: number | null } {
  const parsed = file.source ? null : parseRelease(basename(file.path));
  return { source: file.source ?? parsed!.source, resolution: file.source ? (file.resolution ?? null) : parsed!.resolution };
}

export function downloadedQuality(file: MediaFile): DownloadedQuality | null {
  const { source, resolution } = qualityOfFile(file);
  if (resolution === null) return null;
  return { resolution, label: source === 'unknown' ? `${resolution}p` : `${sourceLabel(source)} ${resolution}p`, sizeBytes: file.sizeBytes };
}

// --- Automatic upgrades -------------------------------------------------------------------

const REPACKED = /\b(repack|proper)\b/i;

// The file of a movie or of one episode that the RSS sync can replace. Null: the sync does not touch it.
function autoTarget(title: Title, season: number | null, number: number | null) {
  const episode = season === null ? null : title.episodes.find((item) => item.season === season && item.number === number);
  if (episode === undefined || (episode && !isMonitored(title, episode))) return null;
  const fileId = episode ? episode.fileId : title.fileId;
  const file = fileId ? db.data.files[fileId] : undefined;
  // A file for several episodes is the file of the other episodes too, so one upgrade must not replace it.
  if (!file || file.missing || file.episodes.length > 1) return null;
  const entry = db.data.queue[entryId(title.key, season, number)];
  if (entry && isActive(entry)) return null;
  const { source, resolution } = qualityOfFile(file);
  if (source === 'unknown' || resolution === null) return null;
  const tried = [file.download?.name, ...(entry?.attempts.map((attempt) => attempt.release) ?? [])];
  return { season, number, file, source, resolution, tried };
}
type Target = NonNullable<ReturnType<typeof autoTarget>>;

// A file that came from a torrent of its episode only.
function isSingle({ file }: Target) {
  const download = file.download;
  if (!download) return false;
  const parsed = download.name ? parseRelease(download.name) : null;
  return !parsed?.pack && !parsed?.multiSeason && !Object.values(db.data.files).some((other) => other !== file && other.download?.hash === download.hash);
}

// The files of a title that an upgrade can replace now. With only `pack` on, only a season pack replaces a file, so
// only the single episodes count.
export function upgradeTargets(title: Title): Target[] {
  if (title.paused || isBanned(title.meta.originalLanguage)) return [];
  const { pack, ...gains } = db.data.settings.autoUpgrade;
  const targets = title.mediaType === 'movie'
    ? [autoTarget(title, null, null)]
    : title.episodes.map(({ season, number }) => autoTarget(title, season, number));
  const held = targets.filter((target) => target !== null);
  if (Object.values(gains).some(Boolean)) return held;
  return pack && title.mediaType === 'tv' ? held.filter(isSingle) : [];
}

export type UpgradeOffer = { release: RawRelease; decision: Decision };
type Choice = UpgradeOffer & { targets: Target[]; gain: number[] };

// The first gain that differs decides, and then the order of a search.
const byGain = (a: Choice, b: Choice) => {
  const index = a.gain.findIndex((value, i) => value !== b.gain[i]);
  return index < 0 ? compareDecisions(a.decision, b.decision) : b.gain[index]! - a.gain[index]!;
};

// The releases of the feed that replace files of one title: for each season one season pack, or one release for each
// file. `mediaOf` reads a file of the library.
export async function autoUpgrades(title: Title, offers: UpgradeOffer[], mediaOf: (file: MediaFile) => Promise<Media | null>) {
  const settings = db.data.settings.autoUpgrade;
  const profiles = profilesFor(db.data, title);
  const sourceRank = (source: ReleaseSource, resolution: number) => chainFileRank(profiles, source, resolution)?.rank ?? Number.MAX_SAFE_INTEGER;

  // What a release adds to a file, in the order of the choice. Null: the release cannot replace the file.
  async function gainOf(target: Target, { release, decision: { parsed } }: UpgradeOffer, pack: boolean) {
    const media = release.media;
    if (!media || parsed.resolution === null || target.tried.includes(release.title)) return null;
    const sameQuality = parsed.resolution === target.resolution && parsed.source === target.source;
    const better = sourceRank(target.source, target.resolution) - sourceRank(parsed.source, target.resolution);
    if (pack || !settings.quality ? !sameQuality : parsed.resolution < target.resolution || better < 0) return null;
    const have = await mediaOf(target.file);
    if (!have || (have.hdr && !media.hdr) || media.channels < have.channels || !have.audio.every((key) => hasLanguage(media.audio, key))) return null;
    return [
      parsed.resolution - target.resolution,
      better,
      Number(settings.audio && media.audio.some((key) => !hasLanguage(have.audio, key))),
      Number(settings.repack && REPACKED.test(release.title) && !REPACKED.test(target.file.download?.name ?? target.file.path)),
      Number(settings.hdr && media.hdr && !have.hdr),
      Number(settings.channels && media.channels > have.channels),
    ];
  }

  const packs: Choice[] = [];
  const files = new Map<MediaFile, Choice[]>();
  for (const offer of offers) {
    const { kind, covers } = offer.decision;
    if (kind === 'pack') {
      // A pack replaces the single episodes that it holds, also with no gain. It loses nothing against any of them.
      const targets = covers.flatMap(({ season, number }) => autoTarget(title, season, number) ?? []).filter(isSingle);
      const gains: number[][] = [];
      for (const target of targets) {
        const gain = await gainOf(target, offer, true);
        if (!gain) break;
        gains.push(gain);
      }
      if (targets.length && gains.length === targets.length) packs.push({ ...offer, targets, gain: gains[0]!.map((_, i) => Math.max(...gains.map((gain) => gain[i]!))) });
    } else if (kind !== 'multi') {
      const target = title.mediaType === 'movie' ? autoTarget(title, null, null) : covers[0] && autoTarget(title, covers[0].season, covers[0].number);
      if (!target) continue;
      const gain = await gainOf(target, offer, false);
      if (gain?.some((value) => value > 0)) files.set(target.file, [...(files.get(target.file) ?? []), { ...offer, targets: [target], gain }]);
    }
  }

  const chosen = new Map<number | null, Choice>();
  for (const pack of packs.sort(byGain)) if (!chosen.has(pack.targets[0]!.season)) chosen.set(pack.targets[0]!.season, pack);
  const singles = [...files.values()].map((choices) => choices.sort(byGain)[0]!).filter((choice) => !chosen.has(choice.targets[0]!.season));
  // The indexers answered and the files were read since the first look, so each target is looked at again.
  return [...chosen.values(), ...singles].filter(({ targets }) =>
    targets.every((target) => autoTarget(title, target.season, target.number)?.file === target.file));
}

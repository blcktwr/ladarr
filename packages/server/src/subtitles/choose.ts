import { parseRelease } from '../library/grab/release.ts';
import type { ParsedRelease, SubtitleResult, SubtitleWant } from '../types.ts';

type Candidate = SubtitleResult & { provider: string; season?: number | null; episode?: number | null };

// A result that gives no season or episode, in its data or in its name, can be for the video.
function conflicts(result: Candidate, parsed: ParsedRelease, want: SubtitleWant) {
  const season = result.season ?? parsed.season;
  const episodes = result.episode != null ? [result.episode] : parsed.episodes;
  if (want.season !== null && season !== null && season !== want.season) return true;
  return want.episode !== null && episodes.length > 0 && !episodes.includes(want.episode);
}

// The results that can go with the video, the best first.
export function choose<T extends Candidate>(results: T[], want: SubtitleWant): T[] {
  const videos = want.releases.map(parseRelease);
  const groups = new Set(videos.flatMap((video) => (video.group ? [video.group.toLowerCase()] : [])));
  const same = (parsed: ParsedRelease, video: ParsedRelease) =>
    Number(parsed.source !== 'unknown' && parsed.source === video.source) + Number(parsed.resolution !== null && parsed.resolution === video.resolution);
  const ranked = results.flatMap((result) => {
    const parsed = parseRelease(result.release);
    if (result.language !== want.language || conflicts(result, parsed, want)) return [];
    const rank = [
      Number(result.hashMatch),
      Number(parsed.group !== null && groups.has(parsed.group.toLowerCase())),
      Math.max(0, ...videos.map((video) => same(parsed, video))),
      Number(!result.hearingImpaired && !result.machine),
      -want.providers.indexOf(result.provider),
    ];
    return [{ result, rank }];
  });
  // Equal results keep the order that their provider gave them.
  ranked.sort((a, b) => {
    const at = a.rank.findIndex((value, i) => value !== b.rank[i]);
    return at < 0 ? 0 : b.rank[at]! - a.rank[at]!;
  });
  return ranked.map((item) => item.result);
}

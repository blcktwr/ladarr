import type { Ratio, RatioRule, RatioTorrent } from '../../types.ts';

// The rule logic of the ratio, with no I/O.

// A rule on the buffer holds as soon as the upload does not cover the download, and releases a little above, so it does
// not change at each read.
const BUFFER = { holdBelow: 1, releaseAbove: 1.1 };

const DOWNLOADING = new Set(['downloading', 'stalledDL', 'metaDL', 'forcedMetaDL', 'queuedDL', 'forcedDL']);

// A torrent matches when it announces to one of the domains, or to a subdomain of one.
export const matches = (rule: { domains: string[] }, domains: string[]) =>
  domains.some((domain) => rule.domains.some((own) => domain === own || domain.endsWith(`.${own}`)));

// No limit when nothing was downloaded.
export const ratioOf = (uploaded: number, downloaded: number) => (downloaded > 0 ? uploaded / downloaded : Infinity);

// Between the two ratios, the state stays.
export function nextState(state: RatioRule['state'], ratio: number, rule: Pick<RatioRule, 'holdBelow' | 'releaseAbove' | 'byBuffer'>): RatioRule['state'] {
  const { holdBelow, releaseAbove } = rule.byBuffer ? BUFFER : rule;
  if (state === 'ok' && ratio < holdBelow) return 'held';
  if (state === 'held' && ratio > releaseAbove) return 'ok';
  return state;
}

// What the trackers of the domains count: the periods of each torrent that they got, and the bought upload.
export function totals(rule: { domains: string[] }, data: Pick<Ratio, 'totals' | 'trackers'>) {
  let uploaded = 0;
  let downloaded = 0;
  for (const total of Object.values(data.totals)) {
    if (matches(rule, total.domains)) {
      uploaded += total.uploaded - total.base.uploaded;
      downloaded += total.downloaded - total.base.downloaded - total.free;
    }
    for (const period of total.past) {
      if (!matches(rule, period.domains)) continue;
      uploaded += period.uploaded;
      downloaded += period.downloaded;
    }
  }
  for (const [domain, tracker] of Object.entries(data.trackers)) {
    if (matches(rule, [domain])) uploaded += tracker.purchases.reduce((sum, purchase) => sum + purchase.bytes, 0);
  }
  return { uploaded, downloaded };
}

// A hold starts only on a torrent that downloads. A complete torrent, and a torrent that is stopped, stay as they are.
export const isDownloading = ({ progress, state }: Pick<RatioTorrent, 'progress' | 'state'>) => progress < 1 && DOWNLOADING.has(state);

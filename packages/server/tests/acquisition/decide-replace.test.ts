import { describe, expect, it } from 'vitest';
import { decide } from '../../src/library/grab/decide.ts';
import { emptyData } from '../../src/core/db.ts';
import { episode, indexer, movie, NOW, release, title } from '../helpers/test-fixtures.ts';
import type { DecideContext, Want } from '../../src/types.ts';

const settings = { ...emptyData().settings };
const ctx = (extra: Partial<DecideContext> = {}): DecideContext => ({
  settings,
  quality: emptyData(),
  indexers: { 1: indexer() },
  downloading: () => false,
  hasFile: (e) => Boolean(e.fileId),
  hasMovieFile: (t) => Boolean(t.fileId),
  coverage: () => null,
  now: NOW,
  ...extra,
});

const MIB = 1024 * 1024;
// The movie and the episode have a library file. The file of the movie is a Blu-ray 1080p, and the file of the episode is a WEB-DL 1080p.
const film = movie({ fileId: 'file' });
const show = title({ episodes: [episode(1, 1), episode(1, 2, '2020-01-02', { fileId: 'file' }), episode(1, 3)] });
const MOVIE = 'Movie.Name.2019';
const EPISODE = 'Show.Name.S01E02';
const wants = {
  movie: (replace: boolean): Want => ({ kind: 'movie', title: film, ...(replace ? { replace: true } : {}) }),
  episode: (replace: boolean): Want => ({ kind: 'episode', title: show, season: 1, number: 2, ...(replace ? { replace: true } : {}) }),
};
const names = { movie: MOVIE, episode: EPISODE };
const size = { movie: 100 * 120 * MIB, episode: 60 * 45 * MIB };

const codes = (kind: 'movie' | 'episode', suffix: string, replace: boolean, extra: Partial<DecideContext> = {}, over = {}) =>
  decide(release(`${names[kind]}.${suffix}`, { sizeBytes: size[kind], ...over }), wants[kind](replace), ctx(extra)).rejections;

describe.each(['movie', 'episode'] as const)('a search with replace for a %s that has a file', (kind) => {
  it('rejects a release of a target that has a file when the search has no replace', () => {
    expect(codes(kind, '1080p.WEB-DL-GRP', false)).toEqual(['already_available']);
  });

  it('accepts a release that the profile accepts', () => {
    expect(decide(release(`${names[kind]}.1080p.WEB-DL-GRP`, { sizeBytes: size[kind] }), wants[kind](true), ctx())).toMatchObject({ accepted: true, rejections: [] });
  });

  it.each(['1080p.BluRay-GRP', '1080p.WEB-DL-GRP', '1080p.WEBRip-GRP', '2160p.WEB-DL-GRP'])('accepts the quality %s, also when it differs from the quality of the file', (suffix) => {
    expect(codes(kind, suffix, true)).toEqual([]);
  });

  it.each([
    ['720p.WEB-DL-GRP', 'quality_not_in_profile'],
    ['480p.WEB-DL-GRP', 'quality_not_in_profile'],
    ['CAM-GRP', 'quality_rejected'],
  ])('rejects %s, because the profile rejects it', (suffix, code) => {
    const decision = decide(release(`${names[kind]}.${suffix}`, { sizeBytes: size[kind] }), wants[kind](true), ctx());
    expect(decision.accepted).toBe(false);
    expect(decision.rejections).toContain(code);
    expect(decision.rejections).not.toContain('already_available');
  });

  it('keeps the other rejections of the release', () => {
    expect(codes(kind, '1080p.WEB-DL-GRP', true, { downloading: () => true }, { infoHash: 'a'.repeat(40) })).toEqual(['already_downloading']);
    expect(codes(kind, '1080p.WEB-DL-GRP', true, { indexers: {} })).toEqual(['indexer_removed']);
    expect(codes(kind, '1080p.WEB-DL-GRP', true, {}, { link: null })).toEqual(['no_download_link']);
  });

  it('does not use the manual choice: a release of another title stays rejected', () => {
    const other = decide(release(kind === 'movie' ? 'Other.Name.2019.1080p.WEB-DL-GRP' : 'Other.Name.S01E02.1080p.WEB-DL-GRP', { sizeBytes: size[kind] }), wants[kind](true), ctx());
    expect(other.rejections).toEqual(['wrong_title']);
  });
});

describe('a search with replace for an episode', () => {
  it('keeps the rejection of a file that covers an episode that has a file', () => {
    const covered = title({ episodes: [episode(1, 1), episode(1, 2, '2020-01-02', { fileId: 'file' }), episode(1, 3, '2020-01-03', { fileId: 'other' })] });
    const want: Want = { kind: 'episode', title: covered, season: 1, number: 2, replace: true };
    const decision = decide(release('Show.Name.S01E02E03.1080p.WEB-DL-GRP', { sizeBytes: 120 * 45 * MIB }), want, ctx());
    expect(decision.rejections).toEqual(['covers_available_episode']);
  });

  it('keeps the rejection of the size', () => {
    expect(codes('episode', '1080p.WEB-DL-GRP', true, {}, { sizeBytes: 10 * MIB })).toEqual(['size_below_min']);
  });

  it('takes a file for several episodes when the other episodes have no file', () => {
    expect(decide(release('Show.Name.S01E02E03.1080p.WEB-DL-GRP', { sizeBytes: 120 * 45 * MIB }), wants.episode(true), ctx())).toMatchObject({ accepted: true, kind: 'multi' });
  });

  it('keeps the rejection of the wrong episode', () => {
    expect(decide(release('Show.Name.S01E03.1080p.WEB-DL-GRP', { sizeBytes: size.episode }), wants.episode(true), ctx()).rejections).toEqual(['wrong_episode']);
  });
});

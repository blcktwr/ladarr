import { describe, expect, it } from 'vitest';
import { choose } from '../../src/subtitles/choose.ts';
import type { SubtitleResult, SubtitleWant } from '../../src/types.ts';
import { RELEASE } from '../helpers/test-subtitles.ts';

type Candidate = SubtitleResult & { provider: string; id: string };

const result = (id: string, extra: Partial<Candidate> = {}): Candidate => ({
  id,
  provider: 'one',
  language: 'es',
  release: RELEASE,
  hashMatch: false,
  hearingImpaired: false,
  machine: false,
  download: async () => new Uint8Array(),
  ...extra,
});

const want = (extra: Partial<SubtitleWant> = {}): SubtitleWant => ({ language: 'es', season: null, episode: null, releases: [RELEASE], providers: ['one', 'two'], ...extra });

const order = (results: Candidate[], wanted = want()) => choose(results, wanted).map((item) => item.id);

// Each pair is given in both orders, so the order of the input does not decide.
const best = (first: Candidate, second: Candidate, wanted = want()) => {
  expect(order([first, second], wanted)).toEqual([first.id, second.id]);
  expect(order([second, first], wanted)).toEqual([first.id, second.id]);
};

describe('the eligible results', () => {
  it('keeps only the language that is wanted', () => {
    expect(order([result('en', { language: 'en' }), result('es'), result('fr', { language: 'fr' })])).toEqual(['es']);
  });

  it('drops another season or episode that the result gives', () => {
    const wanted = want({ season: 1, episode: 2 });
    const release = 'Show.Name.1080p.WEB-DL-GRP';
    const results = [
      result('right', { release, season: 1, episode: 2 }),
      result('episode', { release, season: 1, episode: 3 }),
      result('season', { release, season: 2, episode: 2 }),
    ];
    expect(order(results, wanted)).toEqual(['right']);
  });

  it('reads the season and the episode from the release name', () => {
    const wanted = want({ season: 1, episode: 2 });
    const results = [
      result('right', { release: 'Show.Name.S01E02.1080p.WEB-DL-GRP' }),
      result('episode', { release: 'Show.Name.S01E03.1080p.WEB-DL-GRP' }),
      result('season', { release: 'Show.Name.S02E02.1080p.WEB-DL-GRP' }),
      result('pack-of-another-season', { release: 'Show.Name.S02.1080p.WEB-DL-GRP' }),
    ];
    expect(order(results, wanted)).toEqual(['right']);
  });

  it('keeps a result that does not say its episode', () => {
    const wanted = want({ season: 1, episode: 2 });
    expect(order([result('pack', { release: 'Show.Name.S01.1080p.WEB-DL-GRP' })], wanted)).toEqual(['pack']);
    expect(order([result('plain', { release: 'Show Name' })], wanted)).toEqual(['plain']);
  });
});

describe('the rank', () => {
  it('puts a hash match first', () => {
    best(result('hash', { hashMatch: true, release: 'Other', hearingImpaired: true, provider: 'two' }), result('name'));
  });

  it('puts the release group before the source and the resolution', () => {
    best(result('group', { release: 'Movie.Name.2019.720p.HDTV.x264-GRP' }), result('quality', { release: 'Movie.Name.2019.1080p.BluRay.x264-OTHER' }));
  });

  it('finds the group in the second name of the video', () => {
    const wanted = want({ releases: ['movie', RELEASE] });
    best(result('group', { release: 'Movie.Name.2019.720p.HDTV-GRP', provider: 'two' }), result('other', { release: 'Movie.Name.2019.720p.HDTV-OTHER' }), wanted);
  });

  it('does not take two unknown groups as the same group', () => {
    const wanted = want({ releases: ['Movie.Name.2019.1080p.BluRay'] });
    best(result('quality', { release: RELEASE }), result('none', { release: 'Movie.Name.2019.720p.HDTV' }), wanted);
  });

  it('puts the source and the resolution before text for the hearing impaired', () => {
    best(
      result('quality', { release: 'Movie.Name.2019.1080p.BluRay-AAA', hearingImpaired: true }),
      result('clean', { release: 'Movie.Name.2019.720p.HDTV-AAA' }),
    );
  });

  it.each(['hearingImpaired', 'machine'] as const)('puts a clean text before one with %s, before the provider order', (flag) => {
    best(result('clean', { provider: 'two' }), result('flagged', { [flag]: true }));
  });

  it('follows the provider order when nothing else differs', () => {
    best(result('first'), result('second', { provider: 'two' }));
    best(result('second', { provider: 'two' }), result('first'), want({ providers: ['two', 'one'] }));
  });
});

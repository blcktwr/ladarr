// The rule logic of trakarr, ported to the data of ladarr. It has no I/O.
import { describe, expect, it } from 'vitest';
import { matches, nextState, ratioOf, totals } from '../../src/library/ratio/engine.ts';
import type { Data } from '../../src/types.ts';

type Total = Data['ratio']['totals'][string];

const rule = { domains: ['kestrel.example'], holdBelow: 1, releaseAbove: 1.1, byBuffer: false };

const total = (fields: Partial<Total>): Total => ({ domains: [], addedOn: 1, removed: false, uploaded: 0, downloaded: 0, free: 0, base: { uploaded: 0, downloaded: 0 }, past: [], ...fields });

const sum = (entries: Total[], trackers: Data['ratio']['trackers'] = {}) =>
  totals(rule, { totals: Object.fromEntries(entries.map((entry, i) => [`client:${i}`, entry])), trackers });

describe('the engine of the ratio', () => {
  it('matches a torrent by domain or by subdomain', () => {
    expect(matches(rule, ['kestrel.example'])).toBe(true);
    expect(matches(rule, ['tracker.kestrel.example'])).toBe(true);
    expect(matches(rule, ['open.example', 'kestrel.example'])).toBe(true);
    expect(matches(rule, ['notkestrel.example'])).toBe(false);
    expect(matches(rule, ['example'])).toBe(false);
    expect(matches(rule, [])).toBe(false);
  });

  it('has a ratio with no limit when nothing was downloaded', () => {
    expect(ratioOf(58, 0)).toBe(Infinity);
    expect(ratioOf(0, 0)).toBe(Infinity);
    expect(ratioOf(50, 100)).toBe(0.5);
    expect(ratioOf(0, 100)).toBe(0);
  });

  it('counts the current period without the base and the free part, and the past periods of the domains', () => {
    const entries = [
      total({ domains: ['kestrel.example'], uploaded: 100, downloaded: 200, free: 30, base: { uploaded: 40, downloaded: 50 }, past: [{ domains: ['kestrel.example'], uploaded: 5, downloaded: 6 }] }),
      // A torrent that the client removed: all its bytes are in the past.
      total({ domains: ['tracker.kestrel.example'], removed: true, uploaded: 9, downloaded: 9, base: { uploaded: 9, downloaded: 9 }, past: [{ domains: ['tracker.kestrel.example'], uploaded: 7, downloaded: 3 }] }),
      total({ domains: ['meridian.example'], uploaded: 1000, downloaded: 1 }),
    ];

    expect(sum(entries)).toEqual({ uploaded: 60 + 5 + 7, downloaded: 120 + 6 + 3 });
  });

  it('keeps each past period with the domains that got it', () => {
    const entry = total({
      domains: ['meridian.example'],
      uploaded: 30,
      downloaded: 40,
      base: { uploaded: 10, downloaded: 20 },
      past: [{ domains: ['kestrel.example'], uploaded: 10, downloaded: 20 }],
    });

    expect(sum([entry])).toEqual({ uploaded: 10, downloaded: 20 });
    expect(totals({ domains: ['meridian.example'] }, { totals: { 'client:0': entry }, trackers: {} })).toEqual({ uploaded: 20, downloaded: 20 });
  });

  it('counts once a torrent that announces to two domains of the rule', () => {
    expect(sum([total({ domains: ['kestrel.example', 'tracker.kestrel.example'], uploaded: 10, downloaded: 20 })])).toEqual({ uploaded: 10, downloaded: 20 });
  });

  it('counts the bought upload of its domains as upload, also a correction', () => {
    const trackers: Data['ratio']['trackers'] = {
      'tracker.kestrel.example': { purchases: [{ id: 'a', bytes: 40, at: 0 }, { id: 'b', bytes: -15, at: null }], freeleech: null },
      'meridian.example': { purchases: [{ id: 'c', bytes: 1000, at: 0 }], freeleech: null },
    };

    expect(sum([total({ domains: ['kestrel.example'], uploaded: 10, downloaded: 20 })], trackers)).toEqual({ uploaded: 35, downloaded: 20 });
    // A tracker with no torrents keeps its purchases.
    expect(sum([], trackers)).toEqual({ uploaded: 25, downloaded: 0 });
  });

  it('changes the state only past the thresholds', () => {
    expect(nextState('ok', 0.99, rule)).toBe('held');
    expect(nextState('ok', 1, rule)).toBe('ok');
    expect(nextState('ok', 1.05, rule)).toBe('ok');
    expect(nextState('held', 1.05, rule)).toBe('held');
    expect(nextState('held', 1.1, rule)).toBe('held');
    expect(nextState('held', 1.11, rule)).toBe('ok');
    expect(nextState('ok', Infinity, rule)).toBe('ok');
  });

  it('holds below ratio 1 and releases above 1.10 by the buffer, whatever the ratios of the rule', () => {
    const lenient = { ...rule, holdBelow: 0.5, releaseAbove: 0.8 };
    const buffer = { ...lenient, byBuffer: true };

    expect(nextState('ok', 0.9, lenient)).toBe('ok');
    expect(nextState('ok', 0.9, buffer)).toBe('held');
    expect(nextState('held', 1.05, buffer)).toBe('held');
    expect(nextState('held', 1.11, buffer)).toBe('ok');
    expect(nextState('ok', Infinity, buffer)).toBe('ok');
  });
});

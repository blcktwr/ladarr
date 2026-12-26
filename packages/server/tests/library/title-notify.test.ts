import { afterEach, describe, expect, it } from 'vitest';
import { emptyData, open } from '../../src/core/db.ts';
import { createEvents } from '../../src/core/events.ts';
import { enqueue } from '../../src/core/jobs.ts';
import { createWebhooks } from '../../src/core/webhook.ts';
import { jobHandlers } from '../../src/jobs/index.ts';
import { metadataRefreshHandler } from '../../src/jobs/metadata-refresh.ts';
import { createQueue } from '../../src/library/downloads/queue.ts';
import { startTestApp } from '../helpers/test-app.ts';
import { addTitles, BANNED, catalogTmdb, film, show } from '../helpers/test-banned.ts';
import { episode, NOW } from '../helpers/test-fixtures.ts';
import { move } from '../helpers/test-queue.ts';
import type { DeliveryPayload, Job, WebhookEvent } from '../../src/types.ts';

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe('the bell of a title', () => {
  // The fake TMDB knows these two titles.
  async function start() {
    const app = await startTestApp();
    closers.push(app.close);
    addTitles(app.db, film(102, 'en', 'Open Movie'), show(206, 'en', 'English Extra'));
    const bell = async (key: string) => {
      const res = await app.get(`/library/${key}`);
      expect(res.status).toBe(200);
      return res.body.title.notify as boolean;
    };
    return { app, db: app.db, bell };
  }

  it.each(['movie:102', 'tv:206'])('is off at first on %s, turns on and off, and starts no work', async (key) => {
    const { app, db, bell } = await start();
    expect(await bell(key)).toBe(false);
    for (const notify of [true, false]) {
      const res = await app.patch(`/library/${key}`, { notify });
      expect(res.status).toBe(200);
      expect(res.body.title.notify).toBe(notify);
      expect(await bell(key)).toBe(notify);
    }
    expect(db.data.titles[key]!.notifyFrom).toBeUndefined();
    expect(db.data.jobs).toEqual({});
    expect(db.data.queue).toEqual({});
  });

  it('refuses a value that is not true or false, and keeps the bell', async () => {
    const { app, bell } = await start();
    expect((await app.patch('/library/tv:206', { notify: true })).status).toBe(200);
    for (const notify of ['false', 0, null]) {
      expect(await app.patch('/library/tv:206', { notify })).toEqual({ status: 400, body: { error: 'invalid_title_change', field: 'notify' } });
    }
    expect(await bell('tv:206')).toBe(true);
  });

  it('stays on after a metadata refresh', async () => {
    const { app, bell } = await start();
    expect((await app.patch('/library/tv:206', { notify: true })).status).toBe(200);
    const handler = metadataRefreshHandler({ tmdb: catalogTmdb().tmdb, events: createEvents() });
    await handler.run({ payload: { key: 'tv:206' } } as unknown as Job, { signal: new AbortController().signal });
    expect(await bell('tv:206')).toBe(true);
  });

  it('leaves the episodes with no mark', async () => {
    const { app } = await start();
    const rows = (await app.get('/library/tv:206/episodes?season=1')).body.episodes;
    expect(rows[0]).toEqual({ season: 1, number: 1, name: 'Episode 1', airDate: '2020-01-01', runtime: 45, monitored: true, override: null, aired: true, hasFile: false, queue: null });
    expect(await app.patch('/library/tv:206/episodes/1/1', { notify: true })).toEqual({ status: 400, body: { error: 'invalid_override' } });
  });
});

describe('an add from the page', () => {
  async function start() {
    const app = await startTestApp({ tmdb: catalogTmdb().tmdb });
    closers.push(app.close);
    app.db.data.roots = { movie: { id: 'movie', path: '/movie', mediaType: 'movie', dev: 0 }, tv: { id: 'tv', path: '/tv', mediaType: 'tv', dev: 0 } };
    app.db.data.settings.defaultRoots = { movie: 'movie', tv: 'tv' };
    const add = async (mediaType: 'movie' | 'tv', tmdbId: number, mode = 'all') => {
      const res = await app.post('/library', { mediaType, tmdbId, add: mode });
      expect(res.status).toBe(201);
      return { detail: res.body.title, title: app.db.data.titles[`${mediaType}:${tmdbId}`]! };
    };
    return { app, add };
  }

  it.each(['all', 'future', 'paused'])('turns the bell of a series on from the time of the add, with the mode %s', async (mode) => {
    const { add } = await start();
    const { detail, title } = await add('tv', 206, mode);
    expect(title.notify).toBe(true);
    expect(title.notifyFrom).toBe(title.addedAt);
    expect(detail.notify).toBe(true);
    expect(detail).not.toHaveProperty('notifyFrom');
  });

  it('keeps the time of the add when the bell goes off and on', async () => {
    const { app, add } = await start();
    const { title } = await add('tv', 206);
    for (const notify of [false, true]) {
      const res = await app.patch('/library/tv:206', { notify });
      expect(res.status).toBe(200);
      expect(res.body.title).not.toHaveProperty('notifyFrom');
      expect(title).toMatchObject({ notify, notifyFrom: title.addedAt });
    }
  });

  it('leaves the bell of a movie off', async () => {
    const { add } = await start();
    const { detail, title } = await add('movie', 102);
    expect(detail.notify).toBe(false);
    expect(title.notifyFrom).toBeUndefined();
  });
});

describe('the notice of a download', () => {
  const SUBSCRIPTION = { endpoint: 'https://push.test/phone', keys: { p256dh: 'p256dh', auth: 'auth' } };

  // A server with one webhook of each type and one subscription. No worker runs, so the delivery jobs wait.
  async function start() {
    const db = await open('unused.json');
    Object.assign(db.data, emptyData());
    db.data.webhooks = (['available', 'stuck', 'title_downloaded'] as const).map((type) => ({ id: type, type, url: 'http://receiver.test/hook' }));
    db.data.push.subscriptions = [SUBSCRIPTION];
    const webhooks = createWebhooks({ enqueue, now: () => NOW });
    const queue = createQueue(createEvents(), () => {}, webhooks.onState);
    // The download of a movie, or of an episode of the season 1, ends.
    const finish = (titleKey: string, number: number | null = null) => {
      const entry = queue.ensure(titleKey, number === null ? null : 1, number);
      move(queue, entry, { stage: 'available' }, 'imported');
      return entry;
    };
    const payloads = <T>(type: string) => Object.values(db.data.jobs).filter((job) => job.type === type).map((job) => job.payload as T);
    const hooks = () => payloads<DeliveryPayload>('webhook.deliver');
    const pushes = () => payloads<{ endpoint: string; event: WebhookEvent }>('push.deliver');
    return { db, webhooks, queue, finish, hooks, pushes };
  }

  it('comes from the hook of the queue, with no job of its own', async () => {
    const { webhooks } = await start();
    expect(Object.keys(webhooks)).toEqual(['onState', 'onDeleted']);
    expect(Object.keys(jobHandlers({ finder: {} } as never))).not.toContain('episode.notify');
  });

  it('goes out for a movie with the bell, besides available, and keeps the bell', async () => {
    const { db, finish, hooks, pushes } = await start();
    addTitles(db, film(102, 'en', 'Open Movie', { notify: true }));
    finish('movie:102');

    expect(hooks().map(({ webhookId, event }) => `${webhookId} ${event.type}`).sort()).toEqual(['available available', 'title_downloaded title_downloaded']);
    const { event } = hooks().find(({ webhookId }) => webhookId === 'title_downloaded')!;
    expect(event).toEqual({
      schemaVersion: 1,
      id: expect.any(String),
      type: 'title_downloaded',
      timestamp: '2024-06-01T00:00:00.000Z',
      title: { key: 'movie:102', mediaType: 'movie', name: 'Open Movie', year: 2019, ids: { tmdb: 102, tvdb: null, imdb: null } },
      episode: null,
      reason: null,
      problem: null,
    });
    expect(pushes()).toEqual([{ endpoint: SUBSCRIPTION.endpoint, event }]);
    expect(db.data.titles['movie:102']!.notify).toBe(true);
  });

  it('goes out for each episode of a pack, and again after an upgrade', async () => {
    const { db, queue, finish, pushes } = await start();
    addTitles(db, show(206, 'en', 'English Extra', { notify: true }));
    const first = finish('tv:206', 1);
    finish('tv:206', 2);
    expect(pushes().map(({ event }) => event.episode)).toEqual([
      { season: 1, number: 1, name: 'Episode 1' },
      { season: 1, number: 2, name: 'Episode 2' },
    ]);

    // A target that is available already does not change.
    move(queue, first, { stage: 'available' }, 'imported');
    move(queue, first, { stage: 'queued' }, 'upgrade');
    expect(pushes()).toHaveLength(2);
    move(queue, first, { stage: 'available' }, 'imported');
    expect(pushes()).toHaveLength(3);
    expect(pushes()[2]!.event.episode).toMatchObject({ number: 1 });
    expect(new Set(pushes().map(({ event }) => event.id)).size).toBe(3);
  });

  it('goes out only for a finished download of a title with the bell that is not banned', async () => {
    const { db, queue, finish, hooks, pushes } = await start();
    db.data.settings.bannedLanguages = BANNED;
    addTitles(db, film(101, 'hi', 'Hindi Film', { notify: true }), film(102, 'en', 'Open Movie'), film(103, 'en', 'Off Movie', { notify: false }), film(104, 'en', 'Bell Movie', { notify: true }));
    for (const id of [101, 102, 103]) finish(`movie:${id}`);
    const entry = queue.ensure('movie:104', null, null);
    move(queue, entry, { reason: { code: 'file_not_found' } }, 'import blocked');
    expect(pushes()).toEqual([]);
    move(queue, entry, { stage: 'available' }, 'imported');

    expect(pushes().map(({ event }) => `${event.type} ${event.title!.key}`)).toEqual(['title_downloaded movie:104']);
    expect(hooks().map(({ event }) => `${event.type} ${event.title!.key}`).sort()).toEqual([
      'available movie:102',
      'available movie:103',
      'available movie:104',
      'stuck movie:104',
      'title_downloaded movie:104',
    ]);
  });

  it('goes out only for the episodes from the day of the add when the title has that time', async () => {
    const { db, queue, finish, hooks, pushes } = await start();
    // The add is at noon of the day of the second episode.
    const episodes = ['2020-01-01', '2020-01-02', '2020-01-03', null].map((airDate, index) => episode(1, index + 1, airDate));
    addTitles(db, show(206, 'en', 'English Extra', { notify: true, notifyFrom: Date.UTC(2020, 0, 2, 12), episodes }));
    const [older, sameDay] = episodes.map(({ number }) => finish('tv:206', number));
    const numbers = (type: string) => hooks().filter(({ event }) => event.type === type).map(({ event }) => event.episode!.number);
    expect(pushes().map(({ event }) => event.episode!.number)).toEqual([2, 3, 4]);
    expect(numbers('title_downloaded')).toEqual([2, 3, 4]);
    expect(numbers('available')).toEqual([1, 2, 3, 4]);

    // An upgrade tells about a new episode again, and never about an older one.
    for (const entry of [older!, sameDay!]) {
      move(queue, entry, { stage: 'queued' }, 'upgrade');
      move(queue, entry, { stage: 'available' }, 'imported');
    }
    expect(pushes().map(({ event }) => event.episode!.number)).toEqual([2, 3, 4, 2]);
  });

  it('ends the day of an air date in the time zone of the settings', async () => {
    const { db, finish, pushes } = await start();
    // UTC+14, so the first of January ends at 10:00 UTC, before the add at noon UTC.
    db.data.settings.timeZone = 'Pacific/Kiritimati';
    addTitles(db, show(206, 'en', 'English Extra', { notify: true, notifyFrom: Date.UTC(2020, 0, 1, 12) }));
    finish('tv:206', 1);
    finish('tv:206', 2);
    expect(pushes().map(({ event }) => event.episode!.number)).toEqual([2]);
  });
});

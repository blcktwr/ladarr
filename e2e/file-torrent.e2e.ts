import { hashOf } from '../packages/server/tests/helpers/test-pipeline.ts';
import { expect, test } from './fixtures.ts';
import { configure, MOVIE_RELEASE, startStack, URL_BASE } from './stack.ts';

test.setTimeout(180_000);

test('the torrent tab of a downloaded file shows the torrent information and its file tree', async ({ page, context }) => {
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    const video = `${MOVIE_RELEASE}.mkv`;
    const subtitle = 'Movie.Name.es.srt';
    const manifest = [video, `Subs/${subtitle}`];
    const hash = hashOf(MOVIE_RELEASE, manifest);
    Object.assign(stack.tracker.state.items.find(({ title }) => title === MOVIE_RELEASE)!, { files: manifest, comment: 'A comment from the writer' });
    expect((await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'all' })).status).toBe(201);
    await expect.poll(() => stack.qbit.torrents.has(hash), { timeout: 60_000 }).toBe(true);
    stack.complete(MOVIE_RELEASE, { [video]: 'video', [`Subs/${subtitle}`]: 'subtitle' }, hash);
    const recorded = async () => (await stack.call('GET', '/library/movie:2/files')).body.files?.[0]?.torrent;
    // The first client poll for a new download can take 10 seconds.
    await expect.poll(async () => (await recorded())?.hash, { timeout: 75_000 }).toBe(hash);
    const original: string = (await recorded()).file;

    await page.goto(`${URL_BASE}/catalog/movie/2`);
    await page.getByRole('button', { name: 'Show details of BluRay 1080p', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Downloaded file 1080p', exact: true });
    await dialog.getByRole('tab', { name: 'Torrent', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'Torrent' });

    // The three fields of the file come first, and the information of the torrent follows them.
    await expect(panel.getByRole('term')).toHaveText(['Name', 'Hash', 'Original file', 'Pieces', 'Size', 'Resolution', 'Quality', 'Comment']);
    await expect(panel.getByRole('definition')).toHaveText([MOVIE_RELEASE, hash, original, '1 (16.0 KiB)', '2.0 KiB', '1080p', 'BluRay', 'A comment from the writer']);
    // Name, Hash, and Original file take one row each: each term is below the one before, with the same left edge.
    const [nameTerm, hashTerm, originalTerm] = await panel.getByRole('term').evaluateAll((terms) =>
      terms.slice(0, 3).map((term) => {
        const { x, y, height } = term.getBoundingClientRect();
        return { x, y, height };
      }),
    );
    expect(hashTerm!.y).toBeGreaterThan(nameTerm!.y + nameTerm!.height);
    expect(originalTerm!.y).toBeGreaterThan(hashTerm!.y + hashTerm!.height);
    expect(hashTerm!.x).toBeCloseTo(nameTerm!.x, 0);
    expect(originalTerm!.x).toBeCloseTo(nameTerm!.x, 0);
    await expect(panel.getByRole('heading', { name: 'Files (2)', exact: true })).toBeVisible();
    const tree = panel.getByRole('tree', { name: 'Files in the torrent' });
    await expect(tree.getByRole('treeitem', { name: `${video} 1000 B`, exact: true })).toBeVisible();
    await tree.getByRole('treeitem', { name: 'Subs', exact: true }).click();
    await expect(tree.getByRole('treeitem', { name: `${subtitle} 1000 B`, exact: true })).toBeVisible();
  } finally {
    await stack.stop();
  }
});

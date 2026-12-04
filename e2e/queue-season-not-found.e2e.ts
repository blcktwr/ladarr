import { expect, test } from './fixtures.ts';
import { configure, MIB, startStack, URL_BASE } from './stack.ts';

test.setTimeout(120_000);
test.use({ actionTimeout: 15_000 });

const release = (number: number) => ({ title: `Show.Name.S01E0${number}.1080p.WEB-DL-GRP`, size: 60 * 45 * MIB, files: [`Show.Name.S01E0${number}.mkv`] });

test('shows how many episodes a season found, and takes the missing one with Try again', async ({ page, context }) => {
  const stack = await startStack();
  try {
    const cookie = await stack.createOwner();
    await context.addCookies([{ ...cookie, url: URL_BASE }]);
    await configure(stack);
    // The indexer has the first two episodes. The third one comes later.
    const releases = [release(1), release(2)];
    stack.tracker.state.answer = (url) => releases.filter((item) => item.title.includes(`S01E0${url.searchParams.get('ep')}`));
    expect((await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'all' })).status).toBe(201);
    const group = async () => (await stack.call('GET', '/queue/groups/tv:1?season=1')).body.group;
    // The found episodes go to the client while the third one is missing.
    await expect.poll(() => stack.qbit.torrents.size, { timeout: 60_000 }).toBe(2);
    await expect.poll(async () => (await group())?.status).toBe('not_found');

    await page.goto(`${URL_BASE}/activity`);
    const row = page.locator('[data-row="group:tv:1:1"]');
    await expect(row).toContainText('Not found');
    await row.click();
    const main = page.getByRole('main');
    await expect(main.getByText('2 / 3 episodes found', { exact: true })).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Show Name (2020) Season 1 Download' })).toHaveCount(0);
    const actions = main.getByRole('button', { name: 'Actions for Show Name (2020) Season 1', exact: true });
    const retry = page.getByRole('menuitem', { name: 'Try again', exact: true });
    await expect(main.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
    await expect(main.getByText(/No release in \d+ searches/)).toHaveCount(0);

    expect((await stack.call('PATCH', '/settings', { language: 'es' })).status).toBe(200);
    await page.reload();
    await row.click();
    await expect(main.getByText('2 / 3 episodios encontrados', { exact: true })).toBeVisible();
    await main.getByRole('button', { name: /^Acciones para Show Name/ }).click();
    await expect(page.getByRole('menuitem', { name: 'Reintentar', exact: true })).toBeVisible();
    expect((await stack.call('PATCH', '/settings', { language: 'en' })).status).toBe(200);
    await page.reload();
    await row.click();

    // The dialog names the missing episode. Cancel does not start a search.
    const searches = stack.tracker.state.searches.length;
    await actions.click();
    await retry.click();
    const question = page.getByRole('dialog', { name: 'Try again 1 target?', exact: true });
    await expect(question).toContainText('Show Name S01E03');
    await expect(question).not.toContainText('Show Name S01E01');
    await question.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(question).toBeHidden();
    expect(stack.tracker.state.searches).toHaveLength(searches);

    releases.push(release(3));
    await actions.click();
    await retry.click();
    await question.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(question).toBeHidden();

    await expect.poll(() => stack.qbit.torrents.size, { timeout: 60_000 }).toBe(3);
    await expect(row).toContainText('Downloading');
    await expect(page.getByRole('progressbar', { name: 'Show Name (2020) Season 1 Download' })).toBeVisible();
    await actions.click();
    await expect(page.getByRole('menuitem', { name: 'Logs', exact: true })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(main.getByText('2 / 3 episodes found', { exact: true })).toHaveCount(0);
    // Each release went to the client once.
    expect(stack.addRequests()).toHaveLength(3);
  } finally {
    await stack.stop();
  }
});

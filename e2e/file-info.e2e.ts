import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Data } from '../packages/server/src/types.ts';
import { expect, test } from './fixtures.ts';
import { configure, startStack, URL_BASE } from './stack.ts';

for (const mediaType of ['movie', 'tv'] as const) {
  test(`the quality badge shows only files of that quality on a ${mediaType} title`, async ({ page, context }) => {
    const stack = await startStack();
    try {
      const cookie = await stack.createOwner();
      await context.addCookies([{ ...cookie, url: URL_BASE }]);
      await configure(stack, { client: false });
      const series = mediaType === 'tv';
      const id = series ? 1 : 2;
      const key = `${mediaType}:${id}`;
      const added = await stack.call('POST', '/library', { mediaType, tmdbId: id, add: 'paused' });
      expect(added.status).toBe(201);
      if (series) await expect.poll(async () => (await stack.call('GET', `/library/${key}/episodes?season=1`)).body.episodes?.length).toBe(3);
      await stack.server.stop();
      const database = join(stack.folders.config, 'db.json');
      const data: Data = JSON.parse(readFileSync(database, 'utf8'));
      const title = data.titles[key]!;
      const source = { name: 'Original.Release.1080p', file: 'release/feature.mkv', hash: 'a'.repeat(40), clientId: 'retired', external: false };
      const sources = series ? ['WEB-DL', 'WEB-DL', 'BluRay'] : ['WEB-DL', null];
      for (const [index, qualitySource] of sources.entries()) {
        const number = index + 1;
        const path = `Library.File.${number}.1080p${qualitySource ? `.${qualitySource}` : ''}.mkv`;
        const abs = join(series ? stack.folders.tv : stack.folders.movies, path);
        writeFileSync(abs, 'video');
        const { size, mtimeMs } = statSync(abs);
        data.files[path] = {
          id: path, titleKey: key, path, sizeBytes: size, mtimeMs, addedAt: Date.now(), missing: false,
          // A series has header badges only when it is whole in one torrent, so its other files come from that torrent too.
          episodes: series ? [{ season: 1, number }] : [], download: number === 1 ? source : series ? { ...source, file: 'release/other.mkv' } : null,
        };
        if (series) title.episodes.find((e) => e.season === 1 && e.number === number)!.fileId = path;
        else if (number === 1) title.fileId = path;
      }
      // The search read the first file only. The profile of the title asks for one more language.
      data.languageProfiles.demo = { id: 'demo', name: 'Demo', languages: ['es', 'en', 'fr', 'de', 'it', 'ja'] };
      title.languageProfile = 'demo';
      data.files['Library.File.1.1080p.WEB-DL.mkv']!.subtitles = [
        { language: 'es', source: 'opensubtitlescom', path: 'Library.File.1.1080p.WEB-DL.es.srt', sync: 'match' },
        { language: 'en', source: 'file', path: 'Library.File.1.1080p.WEB-DL.en.srt' },
        { language: 'fr', source: 'opensubtitlescom', path: 'Library.File.1.1080p.WEB-DL.fr.srt', sync: 'synced' },
        { language: 'de', source: 'opensubtitlescom', path: 'Library.File.1.1080p.WEB-DL.de.srt', sync: 'none' },
        { language: 'it', source: 'embedded' },
      ];
      writeFileSync(database, JSON.stringify(data));
      await stack.server.start();

      await page.goto(`${URL_BASE}/catalog/${mediaType}/${id}`);
      const web = page.getByRole('button', { name: 'Show details of WEB-DL 1080p', exact: true });
      const otherQuality = series ? 'BluRay 1080p' : '1080p';
      const other = page.getByRole('button', { name: `Show details of ${otherQuality}`, exact: true });
      // Each file is 5 bytes, and the badge adds the size of the files of its quality.
      await expect(web).toHaveText(`WEB-DL 1080p (${series ? '10' : '5'} B)`);
      await expect(other).toHaveText(`${otherQuality} (5 B)`);
      await expect(page.getByRole('button', { name: /^Show details of / })).toHaveCount(2);

      await web.click();
      const dialog = page.getByRole('dialog', { name: 'Downloaded file 1080p', exact: true });
      const file = dialog.getByRole('tab', { name: 'File', exact: true });
      const torrent = dialog.getByRole('tab', { name: 'Torrent', exact: true });
      const picker = dialog.getByRole('combobox', { name: 'File', exact: true });
      await expect(dialog.getByRole('tab')).toHaveText(['File', 'Torrent', 'Subtitles']);
      await expect(file).toHaveAttribute('aria-selected', 'true');
      await expect(dialog.getByRole('tabpanel', { name: 'File' })).toContainText('matroska,webm');
      if (!series) await expect(picker).toHaveCount(0);
      await torrent.click();
      const panel = dialog.getByRole('tabpanel', { name: 'Torrent' });
      for (const field of [source.name, source.hash, source.file]) await expect(panel.getByText(field, { exact: true })).toBeVisible();

      if (series) {
        await file.click();
        await picker.click();
        await expect(page.getByRole('option')).toHaveCount(2);
        await expect(page.getByRole('option', { name: 'S01E01', exact: true })).toBeVisible();
        await page.getByRole('option', { name: 'S01E02', exact: true }).click();
        await torrent.click();
        await expect(panel.getByText('release/other.mkv', { exact: true })).toBeVisible();
      }

      // The tab Subtitles has the file picker for a series, and a table of the languages for the file that the search read.
      const subtitles = dialog.getByRole('tab', { name: 'Subtitles', exact: true });
      const subtitlesPanel = dialog.getByRole('tabpanel', { name: 'Subtitles' });
      const empty = subtitlesPanel.getByText('No subtitle was read for this file.', { exact: true });
      const table = subtitlesPanel.getByRole('table', { name: 'Subtitles' });
      await subtitles.click();
      if (series) {
        // The file of S01E02 is the one that is chosen, and the search did not read it.
        await expect(picker).toBeVisible();
        await expect(empty).toBeVisible();
        await expect(table).toHaveCount(0);
        await picker.click();
        await page.getByRole('option', { name: 'S01E01', exact: true }).click();
      } else {
        await expect(picker).toHaveCount(0);
      }
      await expect(empty).toHaveCount(0);
      await expect(table.getByRole('columnheader')).toHaveText(['Language', 'Source', 'Sync']);
      // The rows are sorted by the name of the language. A missing source and a sync that is not known show as Missing and as an empty cell.
      await expect(table.getByRole('cell')).toHaveText([
        'English', 'File', '',
        'French', 'OpenSubtitles.com', 'Synced',
        'German', 'OpenSubtitles.com', 'Not synced',
        'Italian', 'In the video', '',
        'Japanese', 'Missing', '',
        'Spanish', 'OpenSubtitles.com', 'Hash match',
      ]);

      await dialog.getByText('Close', { exact: true }).click();
      await other.click();
      await expect(dialog.getByRole('tabpanel', { name: 'File' })).toContainText('matroska,webm');
      await expect(picker).toHaveCount(0);
      await torrent.click();
      if (series) {
        await expect(panel.getByText('release/other.mkv', { exact: true })).toBeVisible();
      } else {
        await expect(panel).not.toContainText(source.hash);
        await expect(panel).toContainText(/no .*torrent|torrent.*not |no .*download/i);
      }
      await subtitles.click();
      await expect(empty).toBeVisible();
      await expect(table).toHaveCount(0);
    } finally {
      await stack.stop();
    }
  });
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the quality badges of a title wrap inside the window', async ({ page, context }) => {
    const stack = await startStack();
    try {
      const cookie = await stack.createOwner();
      await context.addCookies([{ ...cookie, url: URL_BASE }]);
      await configure(stack, { client: false });
      expect((await stack.call('POST', '/library', { mediaType: 'tv', tmdbId: 1, add: 'paused' })).status).toBe(201);
      await expect.poll(async () => (await stack.call('GET', '/library/tv:1/episodes?season=1')).body.episodes?.length).toBe(3);
      await stack.server.stop();
      const database = join(stack.folders.config, 'db.json');
      const data: Data = JSON.parse(readFileSync(database, 'utf8'));
      const qualities = ['2160p.WEB-DL', '1080p.WEB-DL', '1080p.BluRay'];
      for (const [index, quality] of qualities.entries()) {
        const number = index + 1;
        const path = `Library.File.${number}.${quality}.mkv`;
        const abs = join(stack.folders.tv, path);
        writeFileSync(abs, 'video');
        const { size, mtimeMs } = statSync(abs);
        // A series has header badges only when it is whole in one torrent.
        const download = { name: 'Original.Release', file: path, hash: 'a'.repeat(40), clientId: 'retired', external: false };
        data.files[path] = { id: path, titleKey: 'tv:1', path, sizeBytes: size, mtimeMs, addedAt: Date.now(), missing: false, episodes: [{ season: 1, number }], download };
        data.titles['tv:1']!.episodes.find((e) => e.season === 1 && e.number === number)!.fileId = path;
      }
      writeFileSync(database, JSON.stringify(data));
      await stack.server.start();

      await page.goto(`${URL_BASE}/catalog/tv/1`);
      const badges = page.getByRole('button', { name: /^Show details of / });
      await expect(badges).toHaveCount(3);
      const { width } = await page.evaluate(() => ({ width: document.documentElement.clientWidth }));
      for (const badge of await badges.all()) {
        const { x, width: size } = (await badge.boundingBox())!;
        expect(x + size).toBeLessThanOrEqual(width - 24 + 1);
      }
    } finally {
      await stack.stop();
    }
  });
});

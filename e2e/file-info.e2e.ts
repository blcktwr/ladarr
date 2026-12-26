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
        // The badge names a language one time, and leaves out a subtitle with no language.
        { language: 'es', source: 'file', path: 'Library.File.1.1080p.WEB-DL.es.forced.srt' },
        { language: 'und', source: 'file', path: 'Library.File.1.1080p.WEB-DL.srt' },
      ];
      // Only these files of the record are on the disk.
      for (const language of ['es', 'en', 'fr']) writeFileSync(join(series ? stack.folders.tv : stack.folders.movies, `Library.File.1.1080p.WEB-DL.${language}.srt`), 'subtitle');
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

      // The subtitle badge names the languages that the title has, sorted by name. Japanese is missing, so it does not show.
      const subtitleBadge = page.getByText('English, French, German, Italian, Spanish', { exact: true });
      await expect(subtitleBadge).toBeVisible();
      // It is text only, with the neutral tone of the quality badges, and a click opens no dialog.
      await expect(page.getByRole('button').filter({ hasText: 'English, French' })).toHaveCount(0);
      await expect(subtitleBadge).toHaveCSS('background-color', await web.evaluate((element) => getComputedStyle(element).backgroundColor));
      await subtitleBadge.click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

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

      // The tab Subtitles has the file picker for a series, and a table of the subtitles that exist for the file.
      const subtitles = dialog.getByRole('tab', { name: 'Subtitles', exact: true });
      const subtitlesPanel = dialog.getByRole('tabpanel', { name: 'Subtitles' });
      const empty = subtitlesPanel.getByText('No subtitle was read for this file.', { exact: true });
      const table = subtitlesPanel.getByRole('table', { name: 'Subtitles' });
      await subtitles.click();
      if (series) {
        // The file of S01E02 is the one that is chosen, and it has no subtitle.
        await expect(picker).toBeVisible();
        await expect(empty).toBeVisible();
        await expect(table).toHaveCount(0);
        await picker.click();
        await page.getByRole('option', { name: 'S01E01', exact: true }).click();
      } else {
        await expect(picker).toHaveCount(0);
      }
      await expect(empty).toHaveCount(0);
      // The client of the torrent of this file is gone, so its file list cannot be read.
      const noList = subtitlesPanel.getByText('The file list of the torrent is not available.', { exact: true });
      await expect(noList).toBeVisible();
      await expect(table.getByRole('columnheader')).toHaveText(['Language', 'Source']);
      // The rows are sorted by the name of the language, not by its flag. Only the files on the disk show: no row comes from
      // the record or the profile alone. A file that ladarr did not write has its name as its source.
      await expect(table.getByRole('cell')).toHaveText([
        '🇺🇸 English', 'Library.File.1.1080p.WEB-DL.en.srt',
        '🇫🇷 French', 'OpenSubtitles.com',
        '🇪🇸 Spanish', 'OpenSubtitles.com',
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
      // Only a file with a torrent has a file list to read, and the client of that torrent is gone.
      await expect(noList).toHaveCount(series ? 1 : 0);
    } finally {
      await stack.stop();
    }
  });
}

for (const profile of [false, true]) {
  test(`the tab Subtitles lists every subtitle of a download ${profile ? 'with' : 'without'} a language profile`, async ({ page, context }) => {
    const stack = await startStack();
    try {
      // ffprobe finds these tracks in the 1080p file, and none in the 2160p file.
      const probe = (tracks: object[]) => `echo '${JSON.stringify({ format: { duration: '2700.0', format_name: 'matroska,webm' }, streams: [{ codec_type: 'video', codec_name: 'h264' }, ...tracks] })}'`;
      const tracks = [
        { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'spa' } },
        { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' },
        { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' } },
        { codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng' } },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'spa' } },
        { codec_type: 'audio', codec_name: 'ac3', tags: { language: 'kor' } },
        // No flag: no language, a language with no country, the region of the world (001), and a tag that is not valid.
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'und' } },
        { codec_type: 'audio', codec_name: 'aac' },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'zxx' } },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'epo' } },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: '???' } },
      ];
      writeFileSync(join(stack.folders.bin, 'ffprobe'), `#!/bin/sh
if [ "$1" = "-version" ]; then echo "ffprobe version fake"; exit 0; fi
case "$*" in
*2160p*) ${probe([])} ;;
*) ${probe(tracks)} ;;
esac
`);
      const cookie = await stack.createOwner();
      await context.addCookies([{ ...cookie, url: URL_BASE }]);
      await configure(stack);
      expect((await stack.call('POST', '/library', { mediaType: 'movie', tmdbId: 2, add: 'paused' })).status).toBe(201);
      await stack.server.stop();

      const stem = 'Movie.Name.2019.1080p.BluRay';
      const video = `${stem}.mkv`;
      const otherVideo = 'Movie.Name.2019.2160p.WEB-DL.mkv';
      const sidecars = [`${stem}.es.forced.srt`, `${stem}.es.srt`, `${stem}.fr.ass`, `${stem}.srt`];
      for (const name of [video, otherVideo, ...sidecars]) writeFileSync(join(stack.folders.movies, name), 'video');

      // The client has the torrent of the 1080p file, with one subtitle file of each extension. Their names say a
      // language, and the tab does not read it.
      const torrentName = 'Movie.Name.2019.1080p.BluRay-GRP';
      const inTorrent = ['Arabic.idx', 'Dutch.smi', 'English.srt', 'French.ASS', 'German.ssa', 'Italian.sub', 'Japanese.sup', 'Korean.VTT'].map((name) => `Subs/${name}`);
      const manifest = [video, `${stem}.nfo`, ...inTorrent];
      const hash = 'a'.repeat(40);
      stack.qbit.torrents.set(hash, {
        hash, name: torrentName, size: 1_000, progress: 1, state: 'stoppedUP', category: '', tags: '', dlspeed: 0, eta: 0, num_seeds: 0, num_leechs: 0, added_on: 0,
        save_path: stack.folders.downloads, content_path: join(stack.folders.downloads, torrentName),
      });
      stack.qbit.setFiles(hash, manifest.map((name) => ({ name: `${torrentName}/${name}`, size: 100, progress: 1 })));

      const database = join(stack.folders.config, 'db.json');
      const data: Data = JSON.parse(readFileSync(database, 'utf8'));
      const record = (id: string, path: string, clientId: string) => {
        const { size, mtimeMs } = statSync(join(stack.folders.movies, path));
        data.files[id] = {
          id, titleKey: 'movie:2', path, sizeBytes: size, mtimeMs, addedAt: Date.now(), missing: false, episodes: [],
          download: { name: torrentName, file: video, hash, clientId, external: false },
        };
      };
      record('main', video, data.downloadClients[0]!.id);
      // The client of the other file is gone, so its torrent cannot be read.
      record('other', otherVideo, 'retired');
      data.titles['movie:2']!.fileId = 'main';
      // The record holds a file that ladarr wrote, a file that is not on the disk, and a track that the search read.
      data.files.main!.subtitles = [
        { language: 'es', source: 'opensubtitlescom', path: `${stem}.es.srt`, sync: 'match' },
        { language: 'de', source: 'opensubtitlescom', path: `${stem}.de.srt`, sync: 'match' },
        { language: 'en', source: 'embedded' },
      ];
      // The search read the other file, and it found nothing.
      data.files.other!.subtitles = [];
      if (profile) {
        data.languageProfiles.demo = { id: 'demo', name: 'Demo', languages: ['es', 'en', 'fr', 'de'] };
        data.titles['movie:2']!.languageProfile = 'demo';
      }
      writeFileSync(database, JSON.stringify(data));
      await stack.server.start();
      expect((await stack.call('GET', '/library/movie:2/files/main/torrent')).body.files).toHaveLength(manifest.length);
      expect((await stack.call('GET', '/library/movie:2/files/other/torrent')).status).toBe(409);

      await page.goto(`${URL_BASE}/catalog/movie/2`);
      await page.getByRole('button', { name: 'Show details of BluRay 1080p', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Downloaded file 1080p', exact: true });
      const filePanel = dialog.getByRole('tabpanel', { name: 'File' });
      await expect(filePanel).toContainText('matroska,webm');
      await expect(filePanel).not.toContainText('Subtitles');
      await expect(filePanel.getByRole('region', { name: 'Audio' }).getByRole('definition')).toHaveText([
        '🇺🇸 eng · eac3 · 6 ch',
        '🇪🇸 spa · aac',
        '🇰🇷 kor · ac3',
        'und · aac',
        'und · aac',
        'zxx · aac',
        'epo · aac',
        '??? · aac',
      ]);

      await dialog.getByRole('tab', { name: 'Subtitles', exact: true }).click();
      const panel = dialog.getByRole('tabpanel', { name: 'Subtitles' });
      const table = panel.getByRole('table', { name: 'Subtitles' });
      await expect(table.getByRole('columnheader')).toHaveText(['Language', 'Source']);
      // The rows are sorted by the name of the language, with no name first. For one name, the order is: the tracks of the
      // video, the files next to the video, and the files of the torrent. The language profile does not change the rows.
      const unnamed = [
        ['', 'In the video'],
        ['', `${stem}.srt`],
        ...inTorrent.map((path) => ['', path]),
      ];
      const named = [
        ['🇺🇸 English', 'In the video'],
        ['🇫🇷 French', `${stem}.fr.ass`],
        ['🇪🇸 Spanish', 'In the video'],
        ['🇪🇸 Spanish', `${stem}.es.forced.srt`],
        ['🇪🇸 Spanish', 'OpenSubtitles.com'],
      ];
      await expect(table.getByRole('cell')).toHaveText([...unnamed, ...named].flat());
      await expect(panel.getByText('No subtitle was read for this file.', { exact: true })).toHaveCount(0);
      await expect(panel.getByText('The file list of the torrent is not available.', { exact: true })).toHaveCount(0);

      // A file with no subtitle at all, and with a torrent that cannot be read, shows both texts.
      await dialog.getByText('Close', { exact: true }).click();
      await page.getByRole('button', { name: 'Show details of WEB-DL 2160p', exact: true }).click();
      const otherDialog = page.getByRole('dialog', { name: 'Downloaded file 2160p', exact: true });
      await otherDialog.getByRole('tab', { name: 'Subtitles', exact: true }).click();
      const otherPanel = otherDialog.getByRole('tabpanel', { name: 'Subtitles' });
      await expect(otherPanel.getByText('The file list of the torrent is not available.', { exact: true })).toBeVisible();
      // The profile gives no row for the languages that this file lacks.
      await expect(otherPanel.getByText('No subtitle was read for this file.', { exact: true })).toBeVisible();
      await expect(otherPanel.getByRole('table')).toHaveCount(0);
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

import type { SubtitleProvider } from '../../types.ts';
import { AGENT, bytesOf, check, get, NO_FLAGS } from './shared.ts';

const API = 'https://api.subt.is/v1/subtitle';

type Answer = { title?: { title_name?: string }; subtitle?: { subtitle_link?: string; title_file_name?: string } };

export const subtis: SubtitleProvider = {
  id: 'subtis',
  name: 'Subtis',
  media: ['movie'],
  interval: 1000,
  fields: [],
  async search(query, context) {
    // The service has Spanish only.
    if (!query.languages.includes('es')) return [];
    // The service takes a file name with a video extension only, and it reads the name and not the file.
    const name = encodeURIComponent(`${query.fileName}.mkv`);
    // From the best match to the worst.
    const paths = [
      ...(query.hash ? [`find/file/hash/${query.hash}`] : []),
      `find/file/bytes/${query.size}`,
      `find/file/name/${name}`,
      `file/alternative/${name}`,
    ];
    for (const path of paths) {
      const response = await context.fetch(`${API}/${path}`, { headers: { 'User-Agent': AGENT } });
      if (response.status === 404) continue;
      const { title, subtitle } = (await (await check('Subtis', response)).json()) as Answer;
      const link = subtitle?.subtitle_link;
      if (!link) continue;
      return [{
        ...NO_FLAGS,
        language: 'es',
        release: subtitle.title_file_name?.replace(/\.\w+$/, '') || title?.title_name || '',
        hashMatch: path.startsWith('find/file/hash/'),
        download: async () => bytesOf(await get('Subtis', context, link)),
      }];
    }
    return [];
  },
};

import { formatBytes } from '../../lib/format.ts';
import { t } from '../../i18n/index.ts';

export const GIB = 1024 ** 3;

// A correction is a negative amount.
export const sizeText = (bytes: number) => `${bytes < 0 ? '-' : ''}${formatBytes(Math.abs(bytes))}`;

// No limit when nothing was downloaded.
export const ratioText = (uploaded: number, downloaded: number) => (downloaded > 0 ? (uploaded / downloaded).toFixed(2) : t('No limit'));

export const torrentsText = (count: number) => (count === 1 ? t('1 torrent') : t('{count} torrents', { count }));

// What the server and the pages share about the ratio.

// A rule on the buffer holds as soon as the upload does not cover the download, and releases a little above, so it does
// not change at each read.
export const BUFFER = { holdBelow: 1, releaseAbove: 1.1 };

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

// A domain, or the domain of a pasted announce address, so a passkey is never stored. Null when the text is neither.
export function toDomain(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim().toLowerCase();
  if (text.includes('/')) {
    try {
      text = new URL(text).hostname;
    } catch {
      return null;
    }
  }
  return DOMAIN.test(text) ? text : null;
}

// True when one domain is equal to, under, or over the other.
export const overlaps = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

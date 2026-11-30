import type { ReactNode } from 'react';

// A group of thumbnails, such as a catalog or a cast. They go on more than one row, with the same space between them on each page.
// The thumbnails align to the left of the row, also when the row is not full.
// It lies on the page without a pane, as a Thumbnail does.
// On a narrow screen the gallery takes the full width, in columns of at least 4.5rem, and a thumbnail shrinks to the width of its column.
export function Gallery({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-start justify-start gap-x-6 gap-y-8 max-sm:grid max-sm:w-full max-sm:grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] max-sm:gap-x-2 max-sm:gap-y-3">{children}</div>;
}

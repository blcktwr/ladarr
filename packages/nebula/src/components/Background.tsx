import type { ReactNode } from 'react';

type BackgroundProps = { children?: ReactNode };

// The page under everything: near-black with haze, as --backdrop sets it for the theme. It fills the screen at least.
// The haze is on a fixed layer with the size of the window, so it does not stretch or move with the height of the content.
// On a narrow screen the page ends with 64px free for the tab bar of the navbar. The padding also keeps the bottom
// margin of the content inside the page when the content is shorter than the screen, so the end can scroll above the bar.
export function Background({ children }: BackgroundProps) {
  return (
    <div className="isolate min-h-screen max-sm:pb-16">
      <div aria-hidden="true" className="fixed inset-0 -z-10 bg-(image:--backdrop)" />
      {children}
    </div>
  );
}

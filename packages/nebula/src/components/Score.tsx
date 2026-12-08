import type { ReactNode } from 'react';

// A wide logo has a height. A square one has a larger box, because its parts are small.
const sizes = { md: 'h-7 w-auto', lg: 'size-10' };
// The value of a large score has a fixed width, wide enough for 100%, so a value that arrives moves nothing.
const widths = { md: '', lg: 'w-[4.5ch]' };

type ScoreProps = {
  // The logo of the source of the score, and its name for a screen reader.
  image: string;
  label: string;
  // The score. With none, the logo shows alone.
  children?: ReactNode;
  // The address that the logo opens in a new tab.
  href?: string;
  size?: keyof typeof sizes;
  className?: string;
};

// The score that a source gives to a film or a series: the logo of the source at the left and the score at the right.
// It has no block, so it does not look like a key. className is for layout only, such as a margin.
// The size lg gives the value a fixed width.
export function Score({ image, label, children, href, size = 'md', className = '' }: ScoreProps) {
  const logo = <img src={image} alt={label} className={sizes[size]} />;
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="flex rounded-md focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2">
          {logo}
        </a>
      ) : (
        logo
      )}
      {children !== undefined && <strong className={`text-ink text-lg font-bold ${widths[size]}`}>{children}</strong>}
    </div>
  );
}

import { Children, type ReactNode } from 'react';
import { branch } from '../theme/stone.ts';

type BranchesProps = { source: ReactNode; below?: ReactNode; children?: ReactNode };

// The line from the trunk to a setting is at --at: the middle of a control with a label above it, or of a toggle.
const item = `relative grid grid-cols-[minmax(0,1fr)] justify-items-start pl-6 pb-5 last:pb-0 [--at:43px] has-[>label]:[--at:16px] ${branch} before:absolute before:left-0 before:top-(--at) before:w-6 before:h-px after:absolute after:left-0 after:w-px after:top-0 after:bottom-0`;
// The trunk goes from the first line to the last one. On a wide screen, it also meets the line of the source, at 43px.
const trunk = 'first:after:top-[min(var(--at),43px)] last:after:bottom-auto last:after:h-(--at) only:after:h-[calc(max(var(--at),43px)-min(var(--at),43px)+1px)] max-sm:first:after:-top-5 max-sm:first:last:after:h-[calc(var(--at)+--spacing(5))]';

// A control, the source, and at its right the settings that depend on it. Lines join the source to each setting.
// below is content under the source that no line joins. On a narrow screen the settings go below the source, and below comes last.
// Without settings, there are no lines.
export function Branches({ source, below, children }: BranchesProps) {
  const joined = Children.toArray(children).length > 0;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 sm:grid-rows-[auto_1fr] w-full">
      <div className={`grid grid-cols-[minmax(0,1fr)] content-start min-w-0 sm:pr-6 ${joined ? `sm:relative ${branch} sm:after:absolute sm:after:right-0 sm:after:top-[43px] sm:after:w-6 sm:after:h-px` : ''}`}>
        {source}
      </div>
      {joined && <ul className="min-w-0 sm:col-start-2 sm:row-start-1 sm:row-span-2">{Children.map(children, (child) => child && <li className={`${item} ${trunk}`}>{child}</li>)}</ul>}
      {below && <div className="grid grid-cols-[minmax(0,1fr)] content-start min-w-0 max-sm:mt-5 sm:col-start-1 sm:row-start-2 sm:pr-6">{below}</div>}
    </div>
  );
}

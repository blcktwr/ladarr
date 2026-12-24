import { Children, type ReactNode } from 'react';

// Controls that act on one thing, joined so they look like one control, such as a Dropdown and an icon-only Button.
// Each control keeps its own action, state and name. The 1px between them lets their edges make one line.
// Only the outer corners stay round. The control with the focus goes on top, so its outline shows whole.
export function Group({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-px [&_button]:relative [&_button]:rounded-none [&_button:focus-visible]:z-10 [&>div:first-child_button]:rounded-l-md [&>div:last-child_button]:rounded-r-md">
      {Children.map(children, (child) => child && <div>{child}</div>)}
    </div>
  );
}

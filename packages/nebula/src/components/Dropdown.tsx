import { Select } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { ghost, key, raised, sunk } from '../theme/stone.ts';

const widths = { md: 'justify-items-start', full: 'w-full min-w-0 grid-cols-[minmax(0,1fr)] justify-items-stretch' };

type DropdownProps = Omit<Select.Root.Props<string>, 'children' | 'items'> & {
  options: { value: string; label?: ReactNode; disabled?: boolean }[];
  label?: string;
  hideLabel?: boolean;
  width?: keyof typeof widths;
  // The dropdown keeps the place of the error row of a Field under its trigger, so it aligns with a Field beside it.
  reserve?: boolean;
  // On a narrow screen the trigger shows only this icon, with the size of an icon button.
  icon?: ReactNode;
};

// The trigger is a raised key, and it stays pressed in while its list is open. The list is a slab of stone over the page.
// Its options are ghost keys, and the selected one stays pressed in. A disabled option only fades.
// A long list is 20rem tall, or as tall as the space on the screen when that is less, and it scrolls inside.
// options is a list of { value, label, disabled }. The label is the value when there is no label, and it can hold a node, such as a flag and a name.
// label is a visible label above the trigger, as the label of a field. With a label, the dropdown also keeps the place of the error row of a Field.
// Thus a Field and a Dropdown side by side have the same height, and their controls align. reserve=false leaves that row out, for a dropdown that stands alone.
// The trigger has the height of a key, as a button, so the two align side by side.
// width is md, the width of its content, or full for the width of its container.
// With an icon, the trigger on a narrow screen is a square key with the icon, and the label names it for a screen reader.
export function Dropdown({ options, label, hideLabel, width = 'md', reserve = true, icon, ...props }: DropdownProps) {
  return (
    <Select.Root {...props} items={options.map(option => ({ value: option.value, label: option.label ?? option.value }))}>
      <div className={`grid content-start gap-2 ${widths[width]}`}>
        {label && <Select.Label className={hideLabel ? 'sr-only' : 'text-ink text-[13px]/none font-[550]'}>{label}</Select.Label>}
        <Select.Trigger className={({ open }) => `${key} ${open ? sunk : raised} inline-flex items-center justify-between ${width === 'full' ? 'w-full min-w-0' : 'min-w-50'} h-11 px-3.5 gap-4 rounded-md cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-3 data-disabled:opacity-35 data-disabled:struck data-disabled:cursor-not-allowed ${icon ? 'max-sm:min-w-0 max-sm:w-11 max-sm:px-0 max-sm:justify-center' : ''}`}>
          {icon && <span className="hidden max-sm:flex [&>svg]:size-4.5">{icon}</span>}
          <Select.Value className={`min-w-0 truncate ${icon ? 'max-sm:hidden' : ''}`} />
          <Select.Icon className={`${icon ? 'max-sm:hidden' : ''} flex shrink-0 text-fog transition-[rotate] duration-200 ease-stone data-popup-open:rotate-180 [&>svg]:size-4`}>
            <ChevronDown />
          </Select.Icon>
        </Select.Trigger>
        {label && reserve && <div className="h-3.5" />}
      </div>
      <Select.Portal>
        <Select.Positioner alignItemWithTrigger={false} align="start" sideOffset={6}>
          <Select.Popup className="box-border min-w-(--anchor-width) max-h-[min(20rem,var(--available-height))] overflow-y-auto overscroll-contain p-1 rounded-lg outline-none bg-(image:--grain) bg-slab shadow-(--slab-shadow) text-ink">
            {options.map(({ value, label: text = value, disabled }) => (
              <Select.Item
                key={value}
                value={value}
                disabled={disabled}
                className={({ selected }) => `${key} ${selected ? sunk : ghost} flex items-center justify-between gap-6 w-full h-10 px-3 rounded-[5px] cursor-pointer data-disabled:opacity-35 data-disabled:cursor-not-allowed`}
              >
                <Select.ItemText>{text}</Select.ItemText>
                <Select.ItemIndicator className={`flex text-accent [&>svg]:size-4`}>
                  <Check />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Check } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { key, off, on, toggle } from '../theme/stone.ts';

// deactivated is off, and a line strikes out the checkbox and its label.
type CheckboxProps = Omit<BaseCheckbox.Root.Props, 'className' | 'children'> & { label?: ReactNode; description?: string; deactivated?: boolean };

// The box of a checkbox. A radio looks the same. With a description, the box stays at the top, and it keeps its width when the description wraps.
export const box = ({ checked, disabled }: { checked: boolean; disabled: boolean }, description?: string) =>
  `${key} ${checked && !disabled ? on : off} ${description ? 'self-start shrink-0' : ''} inline-flex items-center justify-center size-8 rounded-md cursor-[inherit] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-3`;

// The check of a box. On an enabled key it takes the colour of the page.
export const mark = 'flex text-night data-disabled:text-accent transition-[scale] duration-150 ease-stone data-starting-style:scale-0 data-ending-style:scale-0 [&>svg]:size-5 [&>svg]:stroke-3';

type BoxTextProps = { label: ReactNode; description?: string; labelId: string; descriptionId: string };

// The text at the right of a box.
export const BoxText = ({ label, description, labelId, descriptionId }: BoxTextProps) =>
  description ? (
    <span className="self-start grid gap-1">
      <span id={labelId}>{label}</span>
      <span id={descriptionId} className="text-fog text-[13px]/4 font-normal">{description}</span>
    </span>
  ) : label;

// A checkbox is a small slot in the stone. Checking it makes it a key of the accent with a check, which grows in and shrinks out.
// With a description, the label is at the top of the box, and the description shows under the label.
export function Checkbox({ label, description, deactivated, disabled, ...props }: CheckboxProps) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <label className={toggle}>
      <BaseCheckbox.Root
        // The label element holds the description too, so only the text of the label names the checkbox.
        {...(description && { 'aria-labelledby': labelId, 'aria-describedby': descriptionId })}
        {...props}
        disabled={disabled || deactivated}
        data-deactivated={deactivated || undefined}
        className={(state) => box(state, description)}
      >
        <BaseCheckbox.Indicator className={mark}>
          <Check />
        </BaseCheckbox.Indicator>
      </BaseCheckbox.Root>
      <BoxText label={label} description={description} labelId={labelId} descriptionId={descriptionId} />
    </label>
  );
}

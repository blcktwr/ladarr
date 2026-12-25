import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Check } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { key, off, on, toggle } from '../theme/stone.ts';

// deactivated is off, and a line strikes out the checkbox and its label.
type CheckboxProps = Omit<BaseCheckbox.Root.Props, 'className' | 'children'> & { label?: ReactNode; description?: string; deactivated?: boolean };

// A checkbox is a small slot in the stone. Checking it makes it a key of the accent with a check, which grows in and shrinks out.
// With a description, the label is at the top of the box, and the description shows under the label.
export function Checkbox({ label, description, deactivated, disabled, ...props }: CheckboxProps) {
  const labelId = useId();
  const descriptionId = useId();
  // With a description, the box stays at the top, and it keeps its width when the description wraps.
  const box = description ? 'self-start shrink-0' : '';
  return (
    <label className={toggle}>
      <BaseCheckbox.Root
        // The label element holds the description too, so only the text of the label names the checkbox.
        {...(description && { 'aria-labelledby': labelId, 'aria-describedby': descriptionId })}
        {...props}
        disabled={disabled || deactivated}
        data-deactivated={deactivated || undefined}
        className={({ checked, disabled }) => `${key} ${checked && !disabled ? on : off} ${box} inline-flex items-center justify-center size-8 rounded-md cursor-[inherit] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-3`}
      >
        {/* On an enabled key the check takes the colour of the page. */}
        <BaseCheckbox.Indicator className="flex text-night data-disabled:text-accent transition-[scale] duration-150 ease-stone data-starting-style:scale-0 data-ending-style:scale-0 [&>svg]:size-5 [&>svg]:stroke-3">
          <Check />
        </BaseCheckbox.Indicator>
      </BaseCheckbox.Root>
      {description ? (
        <span className="self-start grid gap-1">
          <span id={labelId}>{label}</span>
          <span id={descriptionId} className="text-fog text-[13px]/4 font-normal">{description}</span>
        </span>
      ) : label}
    </label>
  );
}

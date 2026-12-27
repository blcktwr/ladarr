import { Field as BaseField } from '@base-ui/react/field';
import { NumberField as BaseNumberField } from '@base-ui/react/number-field';
import { CircleAlert, Minus, Plus } from 'lucide-react';
import { flat, ghost, key, upright } from '../theme/stone.ts';

const widths = { sm: 'w-32', md: 'w-80 max-w-full', full: 'w-full' };

const stepper = `${key} ${ghost} flex items-center justify-center w-11 shrink-0 cursor-pointer data-disabled:cursor-not-allowed [&>svg]:size-4.5`;

type NumberFieldProps = {
  label: string;
  // null is an empty field.
  value: number | null;
  onValueChange: (value: number | null) => void;
  // What a button or an arrow key adds or takes.
  step?: number;
  min?: number;
  format?: Intl.NumberFormatOptions;
  // The locale that shows and reads the number. Without it, the locale of the system.
  locale?: Intl.LocalesArgument;
  error?: string;
  width?: keyof typeof widths;
  // The field is off, and a line strikes it out.
  deactivated?: boolean;
  onBlur?: () => void;
  // The names of the two buttons.
  decrementLabel?: string;
  incrementLabel?: string;
};

// A number with a label above it, between a button that takes one step and a button that adds one.
export function NumberField({ label, value, onValueChange, step, min, format, locale, error, width = 'md', deactivated, onBlur, decrementLabel = 'Decrease', incrementLabel = 'Increase' }: NumberFieldProps) {
  return (
    <BaseField.Root invalid={Boolean(error)} disabled={deactivated} className={`grid gap-2 ${widths[width]}`}>
      <BaseField.Label className="text-ink text-[13px]/none font-[550]">{label}</BaseField.Label>
      <BaseNumberField.Root value={value} onValueChange={(next) => onValueChange(next)} step={step} min={min} format={format} locale={locale} disabled={deactivated}>
        <BaseNumberField.Group data-invalid={error ? '' : undefined} data-disabled={deactivated ? '' : undefined} data-deactivated={deactivated || undefined} className={`${flat} flex w-full min-w-0 focus-within:inset-ring-3 focus-within:inset-ring-accent`}>
          <BaseNumberField.Decrement aria-label={decrementLabel} className={`${stepper} rounded-l-md`}><Minus /></BaseNumberField.Decrement>
          <span aria-hidden="true" className={upright} />
          <BaseNumberField.Input onBlur={onBlur} className="flex-1 w-full min-w-0 bg-transparent px-3.5 text-[15px]/none tabular-nums outline-none disabled:cursor-not-allowed" />
          <span aria-hidden="true" className={upright} />
          <BaseNumberField.Increment aria-label={incrementLabel} className={`${stepper} rounded-r-md`}><Plus /></BaseNumberField.Increment>
        </BaseNumberField.Group>
      </BaseNumberField.Root>
      <div className="grid min-h-3.5">
        <BaseField.Error match={Boolean(error)} className="flex items-center gap-1.5 min-h-4 -mt-0.5 text-error text-[13px]/4 font-medium [&>svg]:size-3.5 [&>svg]:shrink-0">
          {/* The icon tells the error apart without its colour. */}
          <CircleAlert />{error}
        </BaseField.Error>
      </div>
    </BaseField.Root>
  );
}

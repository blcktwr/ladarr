import { Radio as BaseRadio } from '@base-ui/react/radio';
import { RadioGroup as BaseRadioGroup } from '@base-ui/react/radio-group';
import { Check } from 'lucide-react';
import { useId } from 'react';
import { toggle } from '../theme/stone.ts';
import { box, BoxText, mark } from './Checkbox.tsx';

type Option<Value> = { value: Value; label: string; description?: string };

type RadioGroupProps<Value extends string> = {
  label: string;
  value: Value;
  onValueChange: (value: Value) => void;
  options: Option<Value>[];
  disabled?: boolean;
};

// One choice of a few, with all of them on the screen. Each radio looks as a checkbox, and only one is checked.
export function RadioGroup<Value extends string>({ label, value, onValueChange, options, disabled }: RadioGroupProps<Value>) {
  const labelId = useId();
  return (
    <div className="grid justify-items-start gap-3 w-full">
      <span id={labelId} className="text-ink text-[13px]/none font-[550]">{label}</span>
      <BaseRadioGroup aria-labelledby={labelId} value={value} onValueChange={(next) => onValueChange(next as Value)} disabled={disabled} className="flex flex-wrap gap-x-8 gap-y-4">
        {options.map((option) => <Radio key={option.value} {...option} />)}
      </BaseRadioGroup>
    </div>
  );
}

function Radio({ value, label, description }: Option<string>) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <label className={toggle}>
      {/* The label element holds the description too, so only the text of the label names the radio. */}
      <BaseRadio.Root value={value} aria-labelledby={labelId} aria-describedby={description ? descriptionId : undefined} className={(state) => box(state, description)}>
        <BaseRadio.Indicator className={mark}>
          <Check />
        </BaseRadio.Indicator>
      </BaseRadio.Root>
      {description ? <BoxText label={label} description={description} labelId={labelId} descriptionId={descriptionId} /> : <span id={labelId}>{label}</span>}
    </label>
  );
}

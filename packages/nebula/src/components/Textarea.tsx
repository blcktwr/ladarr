import { Field as BaseField } from '@base-ui/react/field';
import { CircleAlert } from 'lucide-react';
import { flatArea } from '../theme/stone.ts';

const widths = { xs: 'w-12', sm: 'w-32', md: 'w-80 max-w-full', full: 'w-full' };

type TextareaProps = Omit<BaseField.Control.Props, 'className' | 'render'> & {
  label: string;
  description?: string;
  error?: string;
  width?: keyof typeof widths;
  rows?: number;
};

// A Field with several lines of text. The label is above it, and the description and the error are under it.
export function Textarea({ label, description, error, width = 'md', rows = 3, ...props }: TextareaProps) {
  return (
    <BaseField.Root invalid={Boolean(error)} className={`grid gap-2 ${widths[width]}`}>
      <BaseField.Label className="text-ink text-[13px]/none font-[550]">
        {label}{props.required && <span aria-hidden="true" className="ml-1 text-fog">*</span>}
      </BaseField.Label>
      <BaseField.Control {...props} render={<textarea rows={rows} />} className={`${flatArea} w-full min-w-0 px-3.5 py-3 text-[15px]/snug`} />
      {description && <BaseField.Description className="text-fog text-[13px]/4">{description}</BaseField.Description>}
      <div className="grid min-h-3.5">
        <BaseField.Error match={Boolean(error)} className="flex items-center gap-1.5 min-h-4 -mt-0.5 text-error text-[13px]/4 font-medium [&>svg]:size-3.5 [&>svg]:shrink-0">
          <CircleAlert />{error}
        </BaseField.Error>
      </div>
    </BaseField.Root>
  );
}

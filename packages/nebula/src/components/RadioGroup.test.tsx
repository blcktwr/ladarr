import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { RadioGroup } from '../index.ts';

const DESCRIPTION = 'Stops the download';
const OPTIONS = [
  { value: 'throttle', label: 'Throttle', description: 'Keeps seeding' },
  { value: 'stop', label: 'Stop', description: DESCRIPTION },
  { value: 'skip', label: 'Skip' },
];

function Example({ disabled, onValueChange }: { disabled?: boolean; onValueChange?: (value: string) => void }) {
  const [value, setValue] = useState('throttle');
  const change = (next: string) => {
    setValue(next);
    onValueChange?.(next);
  };
  return <RadioGroup label="When held" value={value} onValueChange={change} options={OPTIONS} disabled={disabled} />;
}

// The name is the whole accessible name of the radio.
const radio = (name: string) => screen.getByRole('radio', { name });
const checked = (name: string) => radio(name).getAttribute('aria-checked');

describe('RadioGroup', () => {
  it('is a radio group that its label names, with the radio of the value checked', () => {
    render(<Example />);

    expect(screen.getByRole('radiogroup', { name: 'When held' })).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(checked('Throttle')).toBe('true');
    expect(checked('Stop')).toBe('false');
  });

  it('keeps the label as the only accessible name of a radio, and points aria-describedby to its description', () => {
    render(<Example />);

    const id = radio('Stop').getAttribute('aria-describedby');

    expect(id).toBeTruthy();
    expect(document.getElementById(id as string)?.textContent).toBe(DESCRIPTION);
  });

  it('has no aria-describedby on a radio with no description', () => {
    render(<Example />);

    expect(radio('Skip').hasAttribute('aria-describedby')).toBe(false);
  });

  it('changes when a label or a radio is clicked', () => {
    const changed = vi.fn();
    render(<Example onValueChange={changed} />);

    fireEvent.click(screen.getByText('Stop'));
    expect(changed.mock.lastCall?.[0]).toBe('stop');
    expect(checked('Stop')).toBe('true');
    expect(checked('Throttle')).toBe('false');

    fireEvent.click(radio('Throttle'));
    expect(changed.mock.lastCall?.[0]).toBe('throttle');
    expect(checked('Throttle')).toBe('true');
  });

  it('does not change while it is disabled', () => {
    const changed = vi.fn();
    render(<Example disabled onValueChange={changed} />);

    fireEvent.click(radio('Stop'));
    fireEvent.click(screen.getByText('Stop'));

    expect(changed).not.toHaveBeenCalled();
    expect(checked('Throttle')).toBe('true');
  });
});

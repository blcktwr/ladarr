import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Checkbox } from '../index.ts';

const DESCRIPTION = 'Runs every night.';

function Example({ description }: { description?: string }) {
  const [on, setOn] = useState(false);
  return <Checkbox label="Enabled" description={description} checked={on} onCheckedChange={setOn} />;
}

describe('Checkbox', () => {
  it('changes when the label is clicked', () => {
    render(<Example />);

    screen.getByText('Enabled').click();

    expect(screen.getByRole('checkbox', { name: 'Enabled' }).getAttribute('aria-checked')).toBe('true');
  });

  it('shows the description', () => {
    render(<Example description={DESCRIPTION} />);

    expect(screen.getByText(DESCRIPTION)).toBeTruthy();
  });

  it('keeps the label as the only accessible name when it has a description', () => {
    render(<Example description={DESCRIPTION} />);

    expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Runs every night/ })).toBeNull();
  });

  it('points aria-describedby to the element that holds the description', () => {
    render(<Example description={DESCRIPTION} />);

    const id = screen.getByRole('checkbox').getAttribute('aria-describedby');

    expect(id).toBeTruthy();
    expect(document.getElementById(id as string)?.textContent).toBe(DESCRIPTION);
  });

  it('has no aria-describedby when it has no description', () => {
    render(<Example />);

    expect(screen.getByRole('checkbox', { name: 'Enabled' }).hasAttribute('aria-describedby')).toBe(false);
  });

  it('changes when the label is clicked and it has a description', () => {
    render(<Example description={DESCRIPTION} />);

    screen.getByText('Enabled').click();

    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');
  });
});

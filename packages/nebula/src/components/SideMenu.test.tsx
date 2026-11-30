import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SideMenu } from '../index.ts';

const ITEMS = [
  { value: 'one', label: 'One' },
  { value: 'two', label: 'Two' },
];

function renderMenu(bare?: boolean) {
  const onValueChange = vi.fn();
  render(<SideMenu aria-label="Sections" value="one" onValueChange={onValueChange} items={ITEMS} bare={bare} />);
  return { onValueChange, list: screen.getByRole('tablist', { name: 'Sections' }) };
}

describe('SideMenu', () => {
  it('shows the list as a slab', () => {
    const { list } = renderMenu();

    expect(list.classList.contains('bg-slab')).toBe(true);
  });

  it('shows the list without its own slab when it is bare', () => {
    const { list } = renderMenu(true);

    expect(list.classList.contains('bg-slab')).toBe(false);
    expect(list.classList.contains('min-w-50')).toBe(false);
  });

  it.each([undefined, true])('calls onValueChange with the value of the item that is selected (bare: %s)', (bare) => {
    const { onValueChange } = renderMenu(bare);

    fireEvent.click(screen.getByRole('tab', { name: 'Two' }));

    expect(onValueChange).toHaveBeenCalledWith('two', expect.anything());
  });
});

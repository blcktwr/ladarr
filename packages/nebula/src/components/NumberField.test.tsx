import { fireEvent, render, screen } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NumberField } from '../index.ts';

const ERROR = 'Enter a ratio more than 0.';
const TWO_DECIMALS = { minimumFractionDigits: 2, maximumFractionDigits: 2 };

function Example({ start = 1.1, onValueChange, ...props }: Partial<ComponentProps<typeof NumberField>> & { start?: number | null }) {
  const [value, setValue] = useState(start);
  const change = (next: number | null) => {
    setValue(next);
    onValueChange?.(next);
  };
  return <NumberField label="Hold below" step={0.01} min={0} format={TWO_DECIMALS} locale="en-US" {...props} value={value} onValueChange={change} />;
}

const input = () => screen.getByRole('textbox', { name: 'Hold below' }) as HTMLInputElement;
const button = (name: string) => screen.getByRole('button', { name });
const follows = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('NumberField', () => {
  it('shows a minus button, the number in its format, and a plus button', () => {
    render(<Example />);

    expect(input().value).toBe('1.10');
    expect(follows(button('Decrease'), input())).toBe(true);
    expect(follows(input(), button('Increase'))).toBe(true);
  });

  it('formats the number in its locale', () => {
    render(<Example locale="de-DE" />);

    expect(input().value).toBe('1,10');
  });

  it('names its buttons with the labels that it gets', () => {
    render(<Example decrementLabel="Disminuir" incrementLabel="Aumentar" />);

    expect(button('Disminuir')).toBeTruthy();
    expect(button('Aumentar')).toBeTruthy();
  });

  it('adds and takes one step with its buttons', () => {
    const changed = vi.fn();
    render(<Example onValueChange={changed} />);

    fireEvent.click(button('Increase'));
    expect(input().value).toBe('1.11');
    expect(changed.mock.lastCall?.[0]).toBe(1.11);

    fireEvent.click(button('Decrease'));
    fireEvent.click(button('Decrease'));
    expect(input().value).toBe('1.09');
    expect(changed.mock.lastCall?.[0]).toBe(1.09);
  });

  it('does not go below min', () => {
    const changed = vi.fn();
    render(<Example start={0} onValueChange={changed} />);

    fireEvent.click(button('Decrease'));

    expect(input().value).toBe('0.00');
    expect(changed).not.toHaveBeenCalled();
  });

  it('gives the typed number, and null for an empty field', () => {
    const changed = vi.fn();
    render(<Example onValueChange={changed} />);

    fireEvent.change(input(), { target: { value: '2.5' } });
    expect(changed.mock.lastCall?.[0]).toBe(2.5);

    fireEvent.change(input(), { target: { value: '' } });
    expect(changed.mock.lastCall?.[0]).toBeNull();
  });

  it('is empty with no value', () => {
    render(<Example start={null} />);

    expect(input().value).toBe('');
  });

  it('calls onBlur when the user leaves the input', () => {
    const left = vi.fn();
    render(<Example onBlur={left} />);

    fireEvent.focus(input());
    fireEvent.blur(input());

    expect(left).toHaveBeenCalled();
  });

  it('shows its error and is invalid with it only', () => {
    const { rerender } = render(<Example />);
    expect(input().getAttribute('aria-invalid')).toBeNull();

    rerender(<Example error={ERROR} />);

    expect(screen.getByText(ERROR)).toBeTruthy();
    expect(input().getAttribute('aria-invalid')).toBe('true');
  });

  it('does not change while it is deactivated', () => {
    const changed = vi.fn();
    render(<Example deactivated onValueChange={changed} />);

    fireEvent.click(button('Increase'));
    fireEvent.click(button('Decrease'));

    expect(input().disabled).toBe(true);
    expect(input().value).toBe('1.10');
    expect(changed).not.toHaveBeenCalled();
  });
});

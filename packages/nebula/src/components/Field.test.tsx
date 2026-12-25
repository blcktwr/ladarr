import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Field } from '../index.ts';

describe('Field', () => {
  it('renders the suffix and keeps the label as the accessible name', () => {
    render(<Field label="Timeout" suffix="ms" />);

    expect(screen.getByRole('textbox', { name: 'Timeout' }).tagName).toBe('INPUT');
    expect(screen.getByText('ms')).toBeTruthy();
  });

  it('renders the suffix in the row of the input, not beside the whole field', () => {
    render(<Field label="Timeout" suffix="ms" />);

    const input = screen.getByRole('textbox', { name: 'Timeout' });
    const suffix = screen.getByText('ms');
    const field = screen.getByText('Timeout').parentElement;

    expect(suffix.parentElement).toBe(input.parentElement);
    expect(suffix.parentElement).not.toBe(field);
    expect(input.compareDocumentPosition(suffix) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders no unit text when suffix is not given', () => {
    const { container } = render(<Field label="Timeout" />);

    expect(screen.queryByText('ms')).toBeNull();
    expect(container.textContent?.trim()).toBe('Timeout');
  });

  it('renders the suffix with the error, and the error text still shows', () => {
    render(<Field label="Timeout" suffix="ms" error="Enter a time." />);

    expect(screen.getByText('ms')).toBeTruthy();
    expect(screen.getByText('Enter a time.')).toBeTruthy();
  });

  it('renders the suffix inside the field and the action after it in the same row', () => {
    render(<Field label="Timeout" suffix="ms" action={<button type="button">Apply</button>} />);

    const input = screen.getByRole('textbox', { name: 'Timeout' });
    const suffix = screen.getByText('ms');
    const action = screen.getByRole('button', { name: 'Apply' });
    const field = input.parentElement!;

    expect(field.contains(suffix)).toBe(true);
    expect(field.contains(action)).toBe(false);
    expect(action.parentElement).toBe(field.parentElement);
    expect(field.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  const input = () => screen.getByLabelText('Password') as HTMLInputElement;
  const reveal = () => screen.getByRole('button', { name: 'Show password' }) as HTMLButtonElement;

  it('renders a reveal button that is not pressed for a password', () => {
    render(<Field label="Password" type="password" revealLabel="Show password" />);

    expect(input().type).toBe('password');
    expect(reveal().getAttribute('aria-pressed')).toBe('false');
    expect(reveal().type).toBe('button');
  });

  it('shows the password on a click and hides it on the next, and keeps the value', () => {
    render(<Field label="Password" type="password" revealLabel="Show password" defaultValue="hunter2" />);

    fireEvent.click(reveal());
    expect(input().type).toBe('text');
    expect(input().value).toBe('hunter2');
    expect(reveal().getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(reveal());
    expect(input().type).toBe('password');
    expect(input().value).toBe('hunter2');
    expect(reveal().getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a typed value on a toggle', () => {
    render(<Field label="Password" type="password" revealLabel="Show password" />);

    fireEvent.change(input(), { target: { value: 'typed' } });
    fireEvent.click(reveal());

    expect(input().value).toBe('typed');
  });

  it('does not submit the form on a reveal', () => {
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Field label="Password" type="password" revealLabel="Show password" />
      </form>,
    );

    fireEvent.click(reveal());

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disables the reveal button with the field', () => {
    render(<Field label="Password" type="password" revealLabel="Show password" disabled />);

    expect(reveal().disabled).toBe(true);
    fireEvent.click(reveal());
    expect(input().type).toBe('password');
  });

  it('renders no button for a password without revealLabel', () => {
    render(<Field label="Password" type="password" />);

    expect(screen.queryByRole('button')).toBeNull();
    expect(input().type).toBe('password');
  });

  it.each(['text', 'email', undefined])('renders no button for the type %s', (type) => {
    render(<Field label="Password" type={type} revealLabel="Show password" />);

    expect(screen.queryByRole('button')).toBeNull();
    expect(input().type).toBe(type ?? 'text');
  });
});

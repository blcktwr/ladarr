import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Textarea } from '../index.ts';

describe('Textarea', () => {
  it('renders a multi-line text box with the label as the accessible name', () => {
    render(<Textarea label="Magnet link" />);

    expect(screen.getByRole('textbox', { name: 'Magnet link' }).tagName).toBe('TEXTAREA');
  });

  it('calls onValueChange with the typed text', () => {
    const onValueChange = vi.fn();
    render(<Textarea label="Magnet link" value="" onValueChange={onValueChange} />);

    fireEvent.change(screen.getByRole('textbox', { name: 'Magnet link' }), { target: { value: 'magnet:?xt=urn:btih:abc' } });

    expect(onValueChange).toHaveBeenCalled();
    expect(onValueChange.mock.calls.at(-1)![0]).toBe('magnet:?xt=urn:btih:abc');
  });

  it('shows the error text and makes the control invalid', () => {
    render(<Textarea label="Magnet link" error="Paste a valid magnet link." />);

    expect(screen.getByText('Paste a valid magnet link.')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Magnet link' }).getAttribute('aria-invalid')).toBe('true');
  });

  it('disables the textarea', () => {
    render(<Textarea label="Magnet link" disabled />);

    expect((screen.getByRole('textbox', { name: 'Magnet link' }) as HTMLTextAreaElement).disabled).toBe(true);
  });
});

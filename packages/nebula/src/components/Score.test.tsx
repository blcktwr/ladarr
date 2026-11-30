import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Score } from '../index.ts';

function root(container: HTMLElement) {
  expect(container.children).toHaveLength(1);
  return container.firstElementChild!;
}

describe('Score', () => {
  it('shows the logo with its label, and then the value in a strong', () => {
    const { container } = render(<Score image="/critics.svg" label="Critics">91%</Score>);

    const image = screen.getByRole('img', { name: 'Critics' });
    const value = screen.getByText('91%');
    expect(image.getAttribute('src')).toBe('/critics.svg');
    expect(value.tagName).toBe('STRONG');
    expect(root(container).children).toHaveLength(2);
    expect(root(container).children[0]).toBe(image);
    expect(root(container).children[1]).toBe(value);
  });

  it('shows a value of 0', () => {
    const { container } = render(<Score image="/critics.svg" label="Critics">{0}</Score>);

    expect(root(container).querySelector(':scope > strong')?.textContent).toBe('0');
  });

  it('shows the logo alone when it has no value', () => {
    const { container } = render(<Score image="/tmdb.svg" label="TMDB" />);

    expect(root(container).children).toHaveLength(1);
    expect(root(container).children[0]).toBe(screen.getByRole('img', { name: 'TMDB' }));
    expect(container.querySelector('strong')).toBeNull();
  });

  it('has no link without an href', () => {
    render(<Score image="/critics.svg" label="Critics">91%</Score>);

    expect(screen.queryByRole('link')).toBeNull();
  });

  it('puts the logo, and not the value, in a link that opens a new tab', () => {
    const { container } = render(
      <Score image="/tmdb.svg" label="TMDB" href="https://www.themoviedb.org/movie/2">
        7.5
      </Score>,
    );

    const link = screen.getByRole('link', { name: 'TMDB' });
    expect(link.getAttribute('href')).toBe('https://www.themoviedb.org/movie/2');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(link.contains(screen.getByRole('img', { name: 'TMDB' }))).toBe(true);
    expect(root(container).children).toHaveLength(2);
    expect(root(container).children[0]).toBe(link);
    expect(root(container).children[1]).toBe(screen.getByText('7.5'));
    expect(screen.getByText('7.5').tagName).toBe('STRONG');
  });

  it('puts its className on the root', () => {
    const { container } = render(<Score image="/tmdb.svg" label="TMDB" className="mt-4" />);

    expect(root(container).classList.contains('mt-4')).toBe(true);
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { Branches } from '../index.ts';

const SOURCE = <button type="button">Source</button>;
const BELOW = <input type="checkbox" aria-label="Below" />;

const items = () => screen.getAllByRole('listitem').map((item) => item.textContent);

// The text typed in an input is state that a new mount loses.
function Example() {
  const [extra, setExtra] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setExtra(!extra)}>
        Toggle
      </button>
      <Branches source={SOURCE}>
        {extra && <input aria-label="Extra" />}
        <input aria-label="Name" />
        {(extra ? ['First tag', 'Last tag'] : ['Last tag']).map((tag) => (
          <input key={tag} aria-label={tag} />
        ))}
      </Branches>
    </>
  );
}

describe('Branches', () => {
  it('shows the source outside the list', () => {
    render(
      <Branches source={SOURCE}>
        <p>First</p>
      </Branches>,
    );

    expect(screen.getByRole('button', { name: 'Source' }).closest('ul, li')).toBeNull();
  });

  it('puts each child in its own item of one list, in order', () => {
    render(
      <Branches source={SOURCE}>
        <p>First</p>
        <p>Second</p>
        <p>Third</p>
      </Branches>,
    );

    const list = screen.getByRole('list');
    expect(list.tagName).toBe('UL');
    expect(Array.from(list.children, (child) => child.tagName)).toEqual(['LI', 'LI', 'LI']);
    expect(items()).toEqual(['First', 'Second', 'Third']);
  });

  it('makes no item for a child that is false, null, or undefined', () => {
    render(
      <Branches source={SOURCE}>
        {false}
        <p>First</p>
        {null}
        {undefined}
        <p>Second</p>
        {false}
      </Branches>,
    );

    expect(items()).toEqual(['First', 'Second']);
  });

  it('gives each element of an array its own item', () => {
    render(
      <Branches source={SOURCE}>
        <p>First</p>
        {['Second', 'Third'].map((name) => (
          <p key={name}>{name}</p>
        ))}
        {[false, <p key="Fourth">Fourth</p>, null]}
      </Branches>,
    );

    expect(screen.getAllByRole('list')).toHaveLength(1);
    expect(items()).toEqual(['First', 'Second', 'Third', 'Fourth']);
  });

  it.each<[string, ReactNode]>([
    ['undefined', undefined],
    ['null', null],
    ['false', false],
    ['several empty values', [false, null, undefined]],
    ['an empty array', []],
  ])('shows the source and no list when the children are %s', (_, children) => {
    const { container } = render(<Branches source={SOURCE}>{children}</Branches>);

    expect(screen.getByRole('button', { name: 'Source' })).toBeTruthy();
    expect(container.querySelector('ul, li')).toBeNull();
  });

  it('shows below outside the list and after it', () => {
    render(
      <Branches source={SOURCE} below={BELOW}>
        <p>First</p>
      </Branches>,
    );

    const below = screen.getByRole('checkbox', { name: 'Below' });
    expect(below.closest('ul, li')).toBeNull();
    expect(screen.getByRole('list').compareDocumentPosition(below)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(items()).toEqual(['First']);
  });

  it('shows below and no list when there is no child', () => {
    const { container } = render(
      <Branches source={SOURCE} below={BELOW}>
        {false}
      </Branches>,
    );

    expect(screen.getByRole('checkbox', { name: 'Below' })).toBeTruthy();
    expect(container.querySelector('ul, li')).toBeNull();
  });

  it('keeps below mounted when the children go from none to some', () => {
    const { rerender } = render(
      <Branches source={SOURCE} below={BELOW}>
        {false}
      </Branches>,
    );
    const below = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Below' });
    fireEvent.click(below);

    rerender(
      <Branches source={SOURCE} below={BELOW}>
        <p>First</p>
      </Branches>,
    );

    expect(items()).toEqual(['First']);
    expect(screen.getByRole('checkbox', { name: 'Below' })).toBe(below);
    expect(below.checked).toBe(true);
  });

  it.each([
    ['a child after a conditional sibling', 'Name'],
    ['a keyed element of an array', 'Last tag'],
  ])('keeps the state of %s when a sibling before it is added or removed', (_, label) => {
    render(<Example />);
    const input = () => screen.getByRole<HTMLInputElement>('textbox', { name: label });
    const toggle = screen.getByRole('button', { name: 'Toggle' });
    fireEvent.change(input(), { target: { value: 'typed' } });

    fireEvent.click(toggle);

    expect(screen.getByRole('textbox', { name: 'Extra' })).toBeTruthy();
    expect(input().value).toBe('typed');

    fireEvent.click(toggle);

    expect(screen.queryByRole('textbox', { name: 'Extra' })).toBeNull();
    expect(input().value).toBe('typed');
  });
});

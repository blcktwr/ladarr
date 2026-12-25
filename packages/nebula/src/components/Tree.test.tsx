import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FileText, FileVideo } from 'lucide-react';
import { Tree, type TreeNode } from '../index.ts';

const ITEMS: TreeNode[] = [
  { key: 'Movie/info.nfo', name: 'info.nfo', size: '1000 B', icon: <FileText /> },
  { key: 'Movie/movie.mkv', name: 'movie.mkv', size: '2000 B', icon: <FileVideo /> },
  {
    key: 'Movie/Sample',
    name: 'Sample',
    children: [{ key: 'Movie/Sample/sample.mkv', name: 'sample.mkv', size: '1000 B', icon: <FileVideo /> }],
  },
];

const CHOICES: TreeNode[] = [
  { key: 'Movie/info.nfo', name: 'info.nfo', size: '1000 B', icon: <FileText />, disabled: true },
  { key: 'Movie/one.mkv', name: 'one.mkv', size: '2000 B', icon: <FileVideo /> },
  { key: 'Movie/two.mkv', name: 'two.mkv', size: '3000 B', icon: <FileVideo /> },
  {
    key: 'Movie/Sample',
    name: 'Sample',
    children: [{ key: 'Movie/Sample/sample.mkv', name: 'sample.mkv', size: '1000 B', icon: <FileVideo />, disabled: true }],
  },
];

const open = () => {
  render(<Tree aria-label="Files in the torrent" items={ITEMS} />);
  const folder = screen.getByRole('treeitem', { name: 'Sample' });
  folder.focus();
  return folder;
};

describe('Tree', () => {
  it('shows the files of the top level and keeps the folders closed', () => {
    render(<Tree aria-label="Files in the torrent" items={ITEMS} />);

    expect(screen.getByRole('tree', { name: 'Files in the torrent' })).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'info.nfo 1000 B' })).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'movie.mkv 2000 B' })).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'Sample' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('treeitem', { name: 'sample.mkv 1000 B' })).toBeNull();
  });

  it('opens and closes a folder with a click, and keeps the files of the top level', () => {
    render(<Tree aria-label="Files in the torrent" items={ITEMS} />);
    const folder = screen.getByRole('treeitem', { name: 'Sample' });

    fireEvent.click(folder);
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('treeitem', { name: 'sample.mkv 1000 B' })).toBeTruthy();

    fireEvent.click(folder);
    expect(folder.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('treeitem', { name: 'sample.mkv 1000 B' })).toBeNull();
    expect(screen.getByRole('treeitem', { name: 'info.nfo 1000 B' })).toBeTruthy();
  });

  it('opens and closes a folder with the keyboard', () => {
    const folder = open();

    fireEvent.keyDown(folder, { key: 'ArrowRight' });
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(folder, { key: 'ArrowLeft' });
    expect(folder.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(folder, { key: 'Enter' });
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(folder, { key: ' ' });
    expect(folder.getAttribute('aria-expanded')).toBe('false');
  });

  it('leaves the file rows without an action control', () => {
    open();

    const file = screen.getByRole('treeitem', { name: 'info.nfo 1000 B' });

    expect(file.querySelector('button, a')).toBeNull();
  });

  it('keeps a folder open when the items load again', () => {
    const { rerender } = render(<Tree aria-label="Files in the torrent" items={ITEMS} />);
    fireEvent.click(screen.getByRole('treeitem', { name: 'Sample' }));

    rerender(<Tree aria-label="Files in the torrent" items={[...ITEMS]} />);

    expect(screen.getByRole('treeitem', { name: 'Sample' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('treeitem', { name: 'sample.mkv 1000 B' })).toBeTruthy();
  });

  it('shows the new rows when the items of another torrent replace them', () => {
    const { rerender } = render(<Tree aria-label="Files in the torrent" items={ITEMS} />);
    fireEvent.click(screen.getByRole('treeitem', { name: 'Sample' }));
    screen.getByRole('treeitem', { name: 'sample.mkv 1000 B' }).focus();

    rerender(<Tree aria-label="Files in the torrent" items={[{ key: 'Show/episode.mkv', name: 'episode.mkv', size: '4000 B' }]} />);

    expect(screen.getAllByRole('treeitem').map((row) => row.getAttribute('aria-label'))).toEqual(['episode.mkv 4000 B']);
    // The keyboard must still reach the tree.
    expect(screen.getByRole('treeitem', { name: 'episode.mkv 4000 B' }).getAttribute('tabindex')).toBe('0');
  });

  it('marks no row as selected without onSelect', () => {
    render(<Tree aria-label="Files in the torrent" items={ITEMS} />);
    const file = screen.getByRole('treeitem', { name: 'movie.mkv 2000 B' });

    fireEvent.click(file);
    fireEvent.keyDown(file, { key: 'Enter' });
    fireEvent.keyDown(file, { key: ' ' });

    expect(screen.getAllByRole('treeitem').filter((row) => row.getAttribute('aria-selected') === 'true')).toEqual([]);
  });

  it('selects a file row with a click, Enter, or Space', () => {
    const onSelect = vi.fn();
    render(<Tree aria-label="Files in the torrent" items={CHOICES} onSelect={onSelect} />);
    const one = screen.getByRole('treeitem', { name: 'one.mkv 2000 B' });
    const two = screen.getByRole('treeitem', { name: 'two.mkv 3000 B' });

    fireEvent.click(one);
    two.focus();
    fireEvent.keyDown(two, { key: 'Enter' });
    one.focus();
    fireEvent.keyDown(one, { key: ' ' });

    expect(onSelect.mock.calls).toEqual([['Movie/one.mkv'], ['Movie/two.mkv'], ['Movie/one.mkv']]);
  });

  it('marks only the selected file row as selected', () => {
    const { rerender } = render(<Tree aria-label="Files in the torrent" items={CHOICES} onSelect={() => {}} />);
    const marks = () => ['one.mkv 2000 B', 'two.mkv 3000 B'].map((name) => screen.getByRole('treeitem', { name }).getAttribute('aria-selected'));

    expect(marks()).toEqual(['false', 'false']);

    rerender(<Tree aria-label="Files in the torrent" items={CHOICES} selected="Movie/two.mkv" onSelect={() => {}} />);
    expect(marks()).toEqual(['false', 'true']);

    rerender(<Tree aria-label="Files in the torrent" items={CHOICES} selected="Movie/one.mkv" onSelect={() => {}} />);
    expect(marks()).toEqual(['true', 'false']);
  });

  it('never selects a disabled file row', () => {
    const onSelect = vi.fn();
    render(<Tree aria-label="Files in the torrent" items={CHOICES} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('treeitem', { name: 'Sample' }));
    const disabled = [screen.getByRole('treeitem', { name: 'info.nfo 1000 B' }), screen.getByRole('treeitem', { name: 'sample.mkv 1000 B' })];

    for (const row of disabled) {
      expect(row.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(row);
      row.focus();
      fireEvent.keyDown(row, { key: 'Enter' });
      fireEvent.keyDown(row, { key: ' ' });
    }

    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('treeitem', { name: 'one.mkv 2000 B' }).getAttribute('aria-disabled')).not.toBe('true');
  });

  it('opens and closes a folder and never selects it', () => {
    const onSelect = vi.fn();
    render(<Tree aria-label="Files in the torrent" items={CHOICES} selected="Movie/Sample" onSelect={onSelect} />);
    const folder = screen.getByRole('treeitem', { name: 'Sample' });

    fireEvent.click(folder);
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    folder.focus();
    fireEvent.keyDown(folder, { key: 'Enter' });
    expect(folder.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(folder, { key: ' ' });
    expect(folder.getAttribute('aria-expanded')).toBe('true');

    expect(onSelect).not.toHaveBeenCalled();
    expect(folder.getAttribute('aria-selected')).not.toBe('true');
  });
});

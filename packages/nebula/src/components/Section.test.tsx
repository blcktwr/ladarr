import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Button, Section } from '../index.ts';

describe('Section', () => {
  it('shows the description after the title and before the action', () => {
    render(
      <Section title="Banned countries" description="Content from these countries does not show." action={<Button>Add</Button>}>
        <p>Body</p>
      </Section>,
    );

    // The description is not part of the name of the region.
    const section = screen.getByRole('region', { name: 'Banned countries' });
    expect(section.textContent).toBe('Banned countriesContent from these countries does not show.AddBody');
  });

  it('shows the title, the action, the content, and the actions without a description', () => {
    render(
      <Section title="Folders" action={<Button>Add</Button>} actions={<Button>Save</Button>}>
        <p>Body</p>
      </Section>,
    );

    const section = screen.getByRole('region', { name: 'Folders' });
    expect(section.textContent).toBe('FoldersAddBodySave');
    // No empty text stays in place of the description.
    expect(section.querySelectorAll('p')).toHaveLength(1);
  });
});

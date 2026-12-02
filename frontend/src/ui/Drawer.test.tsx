import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button } from './Button';
import { Drawer } from './Drawer';

afterEach(cleanup);

function Harness({ modal = false, keepMounted = false }: { modal?: boolean; keepMounted?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Open chat
      </Button>
      <Drawer
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Tabularium"
        closeLabel="Close drawer"
        modal={modal}
        keepMounted={keepMounted}
      >
        <button>Send</button>
      </Drawer>
    </div>
  );
}

describe('Drawer (non-modal, in place)', () => {
  it('is a complementary landmark named by its title, rendered only while open', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.queryByRole('complementary')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(screen.getByRole('complementary', { name: 'Tabularium' })).toBeTruthy();
    expect(screen.getByRole('complementary').getAttribute('aria-modal')).toBeNull();
  });

  it('takes focus on open, closes on Escape and gives focus back to the opener', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open chat' });
    await user.click(opener);
    expect(screen.getByRole('complementary').contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('does not take focus when it starts open (the Tabularium on entering a room), also under Strict Mode', () => {
    render(
      <StrictMode>
        <button id="page">page</button>
        <Drawer open onClose={vi.fn()} title="T" closeLabel="Close drawer" />
      </StrictMode>,
    );
    const page = document.getElementById('page') as HTMLElement;
    page.focus();
    expect(document.activeElement).toBe(page);
    expect(screen.getByRole('complementary').contains(document.activeElement)).toBe(false);
  });

  it('takes focus on the closed -> open transition, also under Strict Mode, and gives it back on close', () => {
    function Toggle({ open }: { open: boolean }) {
      return (
        <StrictMode>
          <button id="page">page</button>
          <Drawer open={open} keepMounted onClose={vi.fn()} title="T" closeLabel="Close drawer" />
        </StrictMode>
      );
    }
    const { rerender } = render(<Toggle open={false} />);
    const page = document.getElementById('page') as HTMLElement;
    page.focus();
    rerender(<Toggle open />);
    expect(screen.getByRole('complementary').contains(document.activeElement)).toBe(true);
    rerender(<Toggle open={false} />);
    expect(document.activeElement).toBe(page);
  });

  it('closes with its close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Drawer open onClose={onClose} title="T" closeLabel="Close drawer" />);
    await user.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not trap Tab (the page next to it stays usable)', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button>before</button>
        <Drawer open onClose={vi.fn()} title="T" closeLabel="Close drawer">
          <button>inside</button>
        </Drawer>
        <button>after</button>
      </div>,
    );
    // it starts open, so focus stayed where it was (the page); Tab order: before, close, inside, after - never trapped.
    expect(document.activeElement).toBe(document.body);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'before' }));
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'after' }));
  });

  it('keepMounted hides the closed panel from the accessibility tree but keeps its DOM state', async () => {
    const user = userEvent.setup();
    render(<Harness keepMounted />);
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.querySelector('.ae-drawer')?.hasAttribute('hidden')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(screen.getByRole('complementary')).toBeTruthy();
  });

  it('applies the logical side as a class', () => {
    render(<Drawer open side="start" onClose={vi.fn()} title="T" closeLabel="Close drawer" />);
    expect(screen.getByRole('complementary').className).toContain('ae-drawer--start');
  });
});

describe('Drawer (modal)', () => {
  it('is a modal dialog with a focus trap, Escape and an inert page behind', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness modal />);
    const opener = screen.getByRole('button', { name: 'Open chat' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Tabularium' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(container.hasAttribute('inert')).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('closes on a backdrop click', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { baseElement } = render(<Drawer open modal onClose={onClose} title="T" closeLabel="Close drawer" />);
    await user.click(baseElement.querySelector('.ae-drawer-backdrop') as Element);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('Drawer translate', () => {
  it('passes translate to the panel and leaves it out by default', () => {
    const { rerender } = render(<Drawer open onClose={() => undefined} title="T" closeLabel="x" translate="no" />);
    expect(screen.getByRole('complementary').getAttribute('translate')).toBe('no');
    rerender(<Drawer open onClose={() => undefined} title="T" closeLabel="x" />);
    expect(screen.getByRole('complementary').hasAttribute('translate')).toBe(false);
  });
});

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IconButton } from './IconButton';
import { EllipsisIcon } from './icons';
import { Menu, MenuCheckboxItem, MenuItem, MenuRadioItem, MenuSeparator } from './Menu';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Example({ onSelect = vi.fn(), onSecond = vi.fn() }: { onSelect?: () => void; onSecond?: () => void }) {
  return (
    <div>
      <button>before</button>
      <Menu trigger={<IconButton label="More" icon={<EllipsisIcon />} />} label="Participant actions">
        <MenuItem onSelect={onSelect}>Pin</MenuItem>
        <MenuItem onSelect={onSecond}>Mute</MenuItem>
        <MenuSeparator />
        <MenuItem disabled>Spotlight</MenuItem>
        <MenuItem tone="danger">Remove</MenuItem>
      </Menu>
      <button>after</button>
    </div>
  );
}

describe('Menu', () => {
  it('exposes the menu button pattern: haspopup, expanded, controls, role=menu with an accessible name', async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole('button', { name: 'More' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);
    const menu = screen.getByRole('menu', { name: 'Participant actions' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id);
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Pin', 'Mute', 'Spotlight', 'Remove']);
    expect(screen.getByRole('separator')).toBeTruthy();
  });

  it('opens on the first item with Enter, Space and ArrowDown, and on the last with ArrowUp', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More' }));
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Pin' }));
    await user.keyboard('{Escape}');
    await user.keyboard(' ');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Pin' }));
    await user.keyboard('{Escape}');
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Pin' }));
    await user.keyboard('{Escape}');
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Remove' }));
  });

  it('moves with arrows (wrapping, skipping disabled items), Home and End', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    const focused = () => document.activeElement?.textContent;
    expect(focused()).toBe('Pin');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Mute');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Remove'); // Spotlight is disabled
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Pin'); // wraps
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe('Remove');
    await user.keyboard('{Home}');
    expect(focused()).toBe('Pin');
    await user.keyboard('{End}');
    expect(focused()).toBe('Remove');
  });

  it('jumps to the next item starting with the typed letter', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.keyboard('r');
    expect(document.activeElement?.textContent).toBe('Remove');
    await new Promise((resolve) => setTimeout(resolve, 520)); // the typed buffer resets after 500 ms
    await user.keyboard('mu'); // consecutive letters search by prefix
    expect(document.activeElement?.textContent).toBe('Mute');
  });

  it('selects with Enter, runs onSelect, closes and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    const onSecond = vi.fn();
    render(<Example onSecond={onSecond} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onSecond).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More' }));
  });

  it('selects with a click', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Example onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Pin' }));
    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not run a disabled item and stays open', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <Menu trigger={<button>open</button>} label="m">
        <MenuItem disabled onSelect={onSelect}>
          Off
        </MenuItem>
        <MenuItem>On</MenuItem>
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'open' }));
    const off = screen.getByRole('menuitem', { name: 'Off' });
    expect(off.getAttribute('aria-disabled')).toBe('true');
    await user.click(off);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('closes on Escape with focus back on the trigger, and on Tab', async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole('button', { name: 'More' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.keyboard('{Tab}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'after' }));
  });

  it('closes on a press outside, without stealing focus back', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('button', { name: 'before' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'before' }));
  });

  it('toggles closed when the trigger is clicked again', async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole('button', { name: 'More' });
    await user.click(trigger);
    await user.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('checkbox items expose aria-checked, toggle and keep the menu open', async () => {
    const user = userEvent.setup();
    function Checks() {
      const [on, setOn] = useState(false);
      return (
        <Menu trigger={<button>view</button>} label="View">
          <MenuCheckboxItem checked={on} onCheckedChange={setOn}>
            Mirror my video
          </MenuCheckboxItem>
        </Menu>
      );
    }
    render(<Checks />);
    await user.click(screen.getByRole('button', { name: 'view' }));
    const item = screen.getByRole('menuitemcheckbox', { name: 'Mirror my video' });
    expect(item.getAttribute('aria-checked')).toBe('false');
    await user.click(item);
    expect(screen.getByRole('menuitemcheckbox').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('supports controlled open state and reports changes', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Menu trigger={<button>open</button>} label="m" open={false} onOpenChange={onOpenChange}>
        <MenuItem>One</MenuItem>
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'open' }));
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('menu')).toBeNull(); // the owner did not open it
  });

  it('keeps the trigger own handlers', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Menu trigger={<button onClick={onClick}>open</button>} label="m">
        <MenuItem>One</MenuItem>
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'open' }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('never calls focus() on an element of a floating layer that is still visibility:hidden (browsers ignore it)', async () => {
    const user = userEvent.setup();
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'focus') as PropertyDescriptor;
    const original = descriptor.value as (this: HTMLElement, options?: FocusOptions) => void;
    const hiddenCalls: string[] = [];
    let focusedInMenu = 0;
    Object.defineProperty(HTMLElement.prototype, 'focus', { ...descriptor, value: function (this: HTMLElement, options?: FocusOptions) {
      const layer = this.closest<HTMLElement>('.ae-menu, .ae-tooltip');
      if (layer !== null) {
        focusedInMenu += 1;
        if (layer.style.visibility === 'hidden') hiddenCalls.push(`${this.textContent || this.className} inside ${layer.className}`);
      }
      original.call(this, options);
    } });
    try {
      render(<Example />);
      await user.tab();
      await user.tab();
      await user.keyboard('{ArrowDown}');
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Pin' }));
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'More' }));
      await user.keyboard('{Escape}');
      await user.keyboard('{ArrowUp}');
      expect(focusedInMenu).toBeGreaterThanOrEqual(3);
      expect(hiddenCalls).toEqual([]);
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'focus', descriptor);
    }
  });

  it('does not reset keyboard focus or lose the typed-letters buffer timing when the parent re-renders', () => {
    vi.useFakeTimers();
    function Parent({ tick }: { tick: number }) {
      return (
        <Menu trigger={<button>open {tick}</button>} label="m">
          <MenuItem>Pin</MenuItem>
          <MenuItem>Mute</MenuItem>
          <MenuItem>Remove</MenuItem>
        </Menu>
      );
    }
    const { rerender } = render(<Parent tick={0} />);
    fireEvent.click(screen.getByRole('button'));
    act(() => {
      vi.advanceTimersByTime(0);
    });
    const menu = screen.getByRole('menu');
    expect(document.activeElement?.textContent).toBe('Pin');
    fireEvent.keyDown(menu, { key: 'r' });
    expect(document.activeElement?.textContent).toBe('Remove');
    rerender(<Parent tick={1} />); // a new `onClose` identity used to cancel the timer but keep the text
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.keyDown(menu, { key: 'p' });
    expect(document.activeElement?.textContent).toBe('Pin'); // stale buffer would have searched "rp"
    expect(menu.isConnected).toBe(true);
  });

  it('clears the typeahead timer when the menu closes', () => {
    vi.useFakeTimers();
    render(<Example />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'r' });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses to render an item outside a Menu', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<MenuItem>Orphan</MenuItem>)).toThrow(/inside <Menu>/);
    spy.mockRestore();
  });
});

describe('MenuRadioItem (P5-T21)', () => {
  it('is a menuitemradio reachable with the arrow keys, closes on choice and ignores a disabled option', async () => {
    const user = userEvent.setup();
    const pick = vi.fn();
    render(
      <Menu label="Fit" trigger={<button type="button">open</button>}>
        <MenuItem>first</MenuItem>
        <div role="group" aria-label="Choice">
          <MenuRadioItem checked={false} onSelect={() => {
              pick('a');
            }}>
            A
          </MenuRadioItem>
          <MenuRadioItem checked disabled onSelect={() => {
              pick('b');
            }}>
            B
          </MenuRadioItem>
        </div>
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'open' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'A' }));
    expect(screen.getByRole('menuitemradio', { name: 'B' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('menuitemradio', { name: 'B' }));
    expect(pick).not.toHaveBeenCalled();
    await user.click(screen.getByRole('menuitemradio', { name: 'A' }));
    expect(pick).toHaveBeenCalledWith('a');
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('range input inside a menu (P5-T21)', () => {
  it('is reached by the arrow keys when enabled and skipped when disabled', async () => {
    const user = userEvent.setup();
    render(
      <Menu label="Tile" trigger={<button type="button">open</button>}>
        <MenuItem>first</MenuItem>
        <input type="range" aria-label="Off" disabled />
        <input type="range" aria-label="On" />
        <MenuItem>last</MenuItem>
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'open' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('slider', { name: 'On' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'last' }));
  });
});

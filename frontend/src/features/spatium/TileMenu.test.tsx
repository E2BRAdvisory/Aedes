import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { TileMenu, type TileMenuItem } from './TileMenu';

afterEach(() => {
  cleanup();
  resetI18n();
});

const open = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Actions for Ada' }));
  return user;
};

describe('TileMenu: stateful entries', () => {
  it('keeps plain entries as menuitems (retrocompatible shape) and runs onSelect', async () => {
    const onSelect = vi.fn();
    render(<TileMenu participant="Ada" items={[{ id: 'a', label: 'Do it', onSelect }]} />);
    const user = await open();
    await user.click(screen.getByRole('menuitem', { name: 'Do it' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders checkbox entries as menuitemcheckbox with aria-checked, staying open when toggled', async () => {
    const onSelect = vi.fn();
    render(<TileMenu participant="Ada" items={[{ id: 'm', kind: 'checkbox', checked: true, label: 'Mirror', onSelect }]} />);
    const user = await open();
    const item = screen.getByRole('menuitemcheckbox', { name: 'Mirror' });
    expect(item.getAttribute('aria-checked')).toBe('true');
    await user.click(item);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('groups consecutive radio entries into one named group with menuitemradio and aria-checked', async () => {
    const onSelect = vi.fn();
    const radio = (id: string, checked: boolean): TileMenuItem => ({ id, kind: 'radio', group: 'fit', groupLabel: 'Video fit', checked, label: id, onSelect: () => {
      onSelect(id);
    } });
    render(<TileMenu participant="Ada" items={[radio('cover', true), radio('contain', false), { id: 'x', label: 'Other', onSelect: () => undefined }]} />);
    const user = await open();
    const group = screen.getByRole('group', { name: 'Video fit' });
    const radios = within(group).getAllByRole('menuitemradio');
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(within(group).queryByRole('menuitem')).toBeNull();
    await user.click(radios[1] as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith('contain');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps the menu open for keepOpen actions and closes it for the others', async () => {
    const zoom = vi.fn();
    render(<TileMenu participant="Ada" items={[{ id: 'z', label: 'Zoom in', onSelect: zoom, keepOpen: true }]} />);
    const user = await open();
    await user.click(screen.getByRole('menuitem', { name: 'Zoom in' }));
    await user.click(screen.getByRole('menuitem', { name: 'Zoom in' }));
    expect(zoom).toHaveBeenCalledTimes(2);
  });

  it('renders a slider entry as a labelled range with a text value, reachable with the keyboard', async () => {
    const onValueChange = vi.fn();
    const items: TileMenuItem[] = [
      { id: 'a', label: 'First', onSelect: () => undefined },
      { id: 'v', kind: 'slider', label: 'Volume', onSelect: () => undefined, slider: { value: 40, min: 0, max: 100, step: 5, valueText: (v) => `${v}%`, onValueChange } },
    ];
    render(<TileMenu participant="Ada" items={items} />);
    const user = await open();
    const slider = screen.getByRole('slider', { name: 'Volume' });
    expect(slider.getAttribute('aria-valuetext')).toBe('40%');
    expect((slider as HTMLInputElement).value).toBe('40');
    await user.keyboard('{ArrowDown}'); // from the first item to the slider (the menu's own arrow handling)
    expect(document.activeElement).toBe(slider);
    fireEvent.change(slider, { target: { value: '55' } });
    expect(onValueChange).toHaveBeenCalledWith(55);
  });

  it('disables entries without running them', async () => {
    const onSelect = vi.fn();
    render(<TileMenu participant="Ada" items={[{ id: 'z', label: 'Zoom out', onSelect, disabled: true }]} />);
    const user = await open();
    await user.click(screen.getByRole('menuitem', { name: 'Zoom out' }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menuitem', { name: 'Zoom out' }).getAttribute('aria-disabled')).toBe('true');
  });
});

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getEffects, setEffects, type EffectsApi, type EffectsState } from '../../app/services';
import { VideoEffects } from './VideoEffects';

const CUSTOM = 'custom:00000000-0000-4000-8000-000000000001';

function fakeEffects(initial: Partial<EffectsState> = {}) {
  let state: EffectsState = { mode: 'off', imageId: null, status: 'off', holdingVideo: false, busy: false, images: [], ...initial };
  const listeners = new Set<() => void>();
  const api = {
    getState: vi.fn(() => state),
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    listPresets: () => ['preset:slate', 'preset:obsidian', 'preset:lattice'],
    setVirtualBackground: vi.fn((mode: EffectsState['mode'], imageId?: string | null) => {
      state = { ...state, mode, imageId: mode === 'image' ? (imageId ?? null) : null };
      for (const l of [...listeners]) l();
      return Promise.resolve();
    }),
    saveCustomImage: vi.fn(() => Promise.resolve({ ok: true as const, id: CUSTOM, name: 'room.png' })),
    deleteCustomImage: vi.fn(() => Promise.resolve()),
    refreshImages: vi.fn(() => Promise.resolve()),
  };
  const set = (patch: Partial<EffectsState>) => { state = { ...state, ...patch }; for (const l of [...listeners]) l(); };
  return { api: api as unknown as EffectsApi & typeof api, set, listenerCount: () => listeners.size };
}

afterEach(() => { cleanup(); setEffects(null); });

const radio = (name: string): HTMLInputElement => screen.getByRole<HTMLInputElement>('radio', { name });

describe('VideoEffects', () => {
  it('shows the three modes and the presets as radios; selecting a preset applies it', async () => {
    const f = fakeEffects();
    render(<VideoEffects effects={f.api} />);
    expect(radio('No effect').checked).toBe(true);
    expect(radio('Blur background').checked).toBe(false);
    await userEvent.click(screen.getByRole('radio', { name: 'Obsidian green' }));
    expect(f.api.setVirtualBackground).toHaveBeenCalledWith('image', 'preset:obsidian');
    await waitFor(() => { expect(radio('Obsidian green').checked).toBe(true); });
    expect(radio('Image background').checked).toBe(true);
  });

  it('blur and off go through the facade; "image" picks the first preset when nothing was chosen', async () => {
    const f = fakeEffects();
    render(<VideoEffects effects={f.api} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Blur background' }));
    expect(f.api.setVirtualBackground).toHaveBeenLastCalledWith('blur');
    await userEvent.click(screen.getByRole('radio', { name: 'Image background' }));
    expect(f.api.setVirtualBackground).toHaveBeenLastCalledWith('image', 'preset:slate');
    await userEvent.click(screen.getByRole('radio', { name: 'No effect' }));
    expect(f.api.setVirtualBackground).toHaveBeenLastCalledWith('off');
  });

  it('is operable with the keyboard (arrow keys move within the radio group)', async () => {
    const f = fakeEffects();
    render(<VideoEffects effects={f.api} />);
    screen.getByRole('radio', { name: 'No effect' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(f.api.setVirtualBackground).toHaveBeenLastCalledWith('blur');
  });

  it('announces loading and active states in a polite status region', () => {
    const f = fakeEffects({ mode: 'blur', status: 'loading' });
    render(<VideoEffects effects={f.api} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Starting the effect');
    act(() => { f.set({ status: 'active' }); });
    expect(status.textContent).toContain('Effect active');
    expect(status.getAttribute('aria-live')).toBe('polite');
  });

  it('says that the video is not sent yet while the camera is held back', () => {
    const f = fakeEffects({ mode: 'blur', status: 'loading', holdingVideo: true });
    render(<VideoEffects effects={f.api} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('video is not sent yet');
    act(() => { f.set({ holdingVideo: false, status: 'active' }); });
    expect(status.textContent).toContain('Effect active');
  });

  it('upload: the chosen file goes to saveCustomImage and is then selected; the input only accepts PNG/JPEG/WebP', async () => {
    const f = fakeEffects();
    render(<VideoEffects effects={f.api} />);
    const input = screen.getByLabelText<HTMLInputElement>('Choose an image file');
    expect(input.accept).toBe('image/png,image/jpeg,image/webp');
    const file = new File([new Uint8Array([1, 2, 3])], 'room.png', { type: 'image/png' });
    await userEvent.upload(input, file);
    expect(f.api.saveCustomImage).toHaveBeenCalledWith(file);
    await waitFor(() => { expect(f.api.setVirtualBackground).toHaveBeenCalledWith('image', CUSTOM); });
  });

  it('a refused upload selects nothing', async () => {
    const f = fakeEffects();
    f.api.saveCustomImage.mockResolvedValueOnce({ ok: false, code: 'type' } as never);
    render(<VideoEffects effects={f.api} />);
    await userEvent.upload(screen.getByLabelText('Choose an image file'), new File(['x'], 'x.svg', { type: 'image/svg+xml' }), { applyAccept: false });
    await waitFor(() => { expect(f.api.saveCustomImage).toHaveBeenCalled(); });
    expect(f.api.setVirtualBackground).not.toHaveBeenCalled();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('cannot be used');
  });

  it('quota and storage refusals get their own alert text; a new upload clears it', async () => {
    const f = fakeEffects();
    f.api.saveCustomImage.mockResolvedValueOnce({ ok: false, code: 'quota' } as never);
    render(<VideoEffects effects={f.api} />);
    const input = screen.getByLabelText<HTMLInputElement>('Choose an image file');
    await userEvent.upload(input, new File(['x'], 'a.png', { type: 'image/png' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no room');
    await userEvent.upload(input, new File(['x'], 'b.png', { type: 'image/png' }));
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull(); });
  });

  it('the Upload button opens the file picker', async () => {
    const f = fakeEffects();
    render(<VideoEffects effects={f.api} />);
    const input = screen.getByLabelText<HTMLInputElement>('Choose an image file');
    const click = vi.spyOn(input, 'click');
    await userEvent.click(screen.getByRole('button', { name: 'Upload an image' }));
    expect(click).toHaveBeenCalled();
  });

  it('custom images: names are plain text (never markup), selectable and removable by name', async () => {
    const f = fakeEffects({ images: [{ id: CUSTOM, name: '<img src=x onerror=alert(1)>' }] });
    const { container } = render(<VideoEffects effects={f.api} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).not.toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: '<img src=x onerror=alert(1)>' }));
    expect(f.api.setVirtualBackground).toHaveBeenCalledWith('image', CUSTOM);
    await userEvent.click(screen.getByRole('button', { name: 'Remove <img src=x onerror=alert(1)>' }));
    expect(f.api.deleteCustomImage).toHaveBeenCalledWith(CUSTOM);
  });

  it('marks the selected image and uses no inline style attributes or raw colours in the markup', () => {
    const f = fakeEffects({ mode: 'image', imageId: 'preset:slate' });
    const { container } = render(<VideoEffects effects={f.api} />);
    expect(radio('Slate').checked).toBe(true);
    expect(container.querySelectorAll('[style]')).toHaveLength(0);
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('is inert with the default (unwired) facade and unsubscribes on unmount', () => {
    const f = fakeEffects();
    const { unmount } = render(<VideoEffects effects={f.api} />);
    expect(f.listenerCount()).toBe(1);
    unmount();
    expect(f.listenerCount()).toBe(0);
    render(<VideoEffects />);
    expect(radio('No effect').checked).toBe(true);
    expect(getEffects().listPresets()).toEqual([]);
  });

  it('uses the registered facade when none is passed', async () => {
    const f = fakeEffects();
    setEffects(f.api);
    render(<VideoEffects />);
    await userEvent.click(screen.getByRole('radio', { name: 'Blur background' }));
    expect(f.api.setVirtualBackground).toHaveBeenCalledWith('blur');
  });
});

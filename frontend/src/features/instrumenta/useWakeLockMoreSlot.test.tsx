import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWakeLock, setMediaTools, type MediaTools } from '../../app/services';
import { fakeMediaTools } from '../spatium/testing';
import { mediaStore } from '../../store/mediaStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { useWakeLockMoreSlot } from './useWakeLockMoreSlot';

/** A real controller over a fake `navigator.wakeLock` and a fake document: what the hook drives is the production class. */
function rig(options: { api?: boolean; reject?: boolean } = {}) {
  const sentinels: { released: boolean; release: () => Promise<void> }[] = [];
  const request = vi.fn(() => {
    if (options.reject === true) return Promise.reject(new DOMException('no', 'NotAllowedError'));
    const sentinel = { released: false, release: vi.fn(() => Promise.resolve()), addEventListener: vi.fn(), removeEventListener: vi.fn() };
    sentinels.push(sentinel);
    return Promise.resolve(sentinel);
  });
  const doc = { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const nav = options.api === false ? {} : { wakeLock: { request } };
  const controller = createWakeLock({ nav, doc });
  const tools: MediaTools = fakeMediaTools({ wakeLock: controller });
  setMediaTools(tools);
  return { controller, request, doc, sentinels };
}

beforeEach(() => {
  uiStore.setState({ layout: { mobile: false, landscape: false }, toasts: [] });
  roomStore.setState({ connection: 'joined' });
  mediaStore.getState().reset();
});
afterEach(() => {
  cleanup();
  setMediaTools(null);
});

describe('useWakeLockMoreSlot', () => {
  it('offers a "Keep screen on" row only where the browser has the API', () => {
    rig({ api: false });
    expect(renderHook(() => useWakeLockMoreSlot()).result.current.visible).toBe(false);
    cleanup();
    rig();
    const slot = renderHook(() => useWakeLockMoreSlot()).result.current;
    expect(slot.visible).toBe(true);
    expect(slot.label).toBe('Keep screen on');
    expect(slot.pressed).toBe(false);
  });

  it('the row toggles the lock; leaving the room releases it', async () => {
    const { controller, request, sentinels } = rig();
    const view = renderHook(() => useWakeLockMoreSlot());
    await act(async () => {
      view.result.current.onSelect();
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe('active');
    expect(view.result.current.pressed).toBe(true);
    await act(async () => {
      view.result.current.onSelect();
      await Promise.resolve();
    });
    expect(controller.getState()).toBe('off');
    expect(sentinels[0]?.release).toHaveBeenCalled(); // the sentinel went back to the browser
    // on again, then the page unmounts: nothing stays held
    await act(async () => {
      view.result.current.onSelect();
      await Promise.resolve();
    });
    view.unmount();
    expect(controller.getState()).toBe('off');
  });

  it('a refused request is reported and leaves the row off', async () => {
    const { controller } = rig({ reject: true });
    const view = renderHook(() => useWakeLockMoreSlot());
    await act(async () => {
      view.result.current.onSelect();
      await vi.waitFor(() => {
        expect(uiStore.getState().toasts).toHaveLength(1);
      });
    });
    expect(controller.isManual()).toBe(false);
    expect(view.result.current.pressed).toBe(false);
  });

  it('keeps the screen on by itself on a phone in an audio-only call, and only then', async () => {
    const { controller } = rig();
    uiStore.setState({ layout: { mobile: true, landscape: false } });
    const view = renderHook(() => useWakeLockMoreSlot());
    await vi.waitFor(() => {
      expect(controller.getState()).toBe('active');
    });
    // the camera comes on: the call is no longer audio-only
    act(() => {
      mediaStore.setState((s) => ({ local: { ...s.local, cam: { ...s.local.cam, enabled: true } } }));
    });
    await vi.waitFor(() => {
      expect(controller.getState()).toBe('off');
    });
    // desktop layout and not joined: never automatic
    act(() => {
      mediaStore.setState((s) => ({ local: { ...s.local, cam: { ...s.local.cam, enabled: false } } }));
      uiStore.setState({ layout: { mobile: false, landscape: false } });
    });
    await vi.waitFor(() => {
      expect(controller.getState()).toBe('off');
    });
    view.unmount();
  });

  it('a page that is not joined yet holds nothing', () => {
    const { controller, request } = rig();
    roomStore.setState({ connection: 'connecting' });
    uiStore.setState({ layout: { mobile: true, landscape: false } });
    renderHook(() => useWakeLockMoreSlot());
    expect(request).not.toHaveBeenCalled();
    expect(controller.getState()).toBe('off');
  });
});

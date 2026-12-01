import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setCaptions } from '../../app/services';
import { resetI18n } from '../../i18n';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { useCaptionsMoreSlot } from './MoreSlot';
import { fakeCaptions, resetCaptionsState, type FakeCaptions } from './testing';

let api: FakeCaptions;
beforeEach(() => {
  resetCaptionsState();
  api = fakeCaptions();
  setCaptions(api);
});
afterEach(() => {
  cleanup();
  resetI18n();
  setCaptions(null);
});

describe('useCaptionsMoreSlot', () => {
  it('is a toggle labelled "Live captions", visible when the browser can caption', () => {
    const { result } = renderHook(() => useCaptionsMoreSlot());
    expect(result.current).toMatchObject({ id: 'captions', label: 'Live captions', pressed: false, visible: true });
  });

  it('selecting it opens the start dialog; while capturing it is pressed and selecting it stops the local captions', () => {
    const { result } = renderHook(() => useCaptionsMoreSlot());
    act(() => {
      result.current.onSelect();
    });
    expect(collabStore.getState().captions.startOpen).toBe(true);
    act(() => {
      collabStore.getState().setCaptionsState({ startOpen: false, capture: 'listening' });
    });
    expect(result.current.pressed).toBe(true);
    act(() => {
      result.current.onSelect();
    });
    expect(api.calls).toEqual([{ name: 'stopLocal', args: [] }]);
    expect(collabStore.getState().captions.startOpen).toBe(false);
  });

  it('a paused capture (microphone off) is still on: pressed', () => {
    collabStore.getState().setCaptionsState({ capture: 'paused' });
    const { result } = renderHook(() => useCaptionsMoreSlot());
    expect(result.current.pressed).toBe(true);
  });

  it('stops through the engine of the click, not the one of the render', () => {
    collabStore.getState().setCaptionsState({ capture: 'listening' });
    const { result } = renderHook(() => useCaptionsMoreSlot());
    const next = fakeCaptions();
    setCaptions(next);
    act(() => {
      result.current.onSelect();
    });
    expect(api.calls).toEqual([]);
    expect(next.calls).toEqual([{ name: 'stopLocal', args: [] }]);
  });

  it('is hidden in a browser that cannot caption unless the user can ask the room', () => {
    api.supportedNow = false;
    const guest = renderHook(() => useCaptionsMoreSlot());
    expect(guest.result.current.visible).toBe(false);
    act(() => {
      roomStore.setState({ role: 'presenter' });
    });
    expect(guest.result.current.visible).toBe(true);
  });

  it('is hidden when the server turns Web Speech off', () => {
    act(() => {
      roomStore.setState({ serverInfo: { features: { captions: { webSpeech: false, whisper: { enabled: false, segmentSeconds: 0 } } } } as never });
    });
    const { result } = renderHook(() => useCaptionsMoreSlot());
    expect(result.current.visible).toBe(false);
  });
});

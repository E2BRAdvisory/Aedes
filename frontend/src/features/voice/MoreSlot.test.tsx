import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setVoice } from '../../app/services';
import { resetI18n } from '../../i18n';
import { uiStore } from '../../store/uiStore';
import { PANEL_VOICE } from './actions';
import { useVoiceMoreSlot } from './MoreSlot';
import { fakeVoice, putVoice, resetVoiceState } from './testing';

beforeEach(() => {
  resetVoiceState();
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetVoiceState();
});

describe('useVoiceMoreSlot', () => {
  it('is the "Voice commands" entry, hidden outside a room visit (the facade is inert) and where the browser cannot recognise speech', () => {
    const { result } = renderHook(() => useVoiceMoreSlot());
    expect(result.current).toMatchObject({ id: 'voice', label: 'Voice commands', pressed: false, visible: false });
    act(() => {
      setVoice(fakeVoice());
    });
    expect(result.current.visible).toBe(true);
    act(() => {
      setVoice(fakeVoice({ supported: false }));
    });
    expect(result.current.visible).toBe(false);
  });

  it('is pressed while the listening is on, and selecting it opens the panel', () => {
    setVoice(fakeVoice());
    const { result } = renderHook(() => useVoiceMoreSlot());
    putVoice({ enabled: true, status: 'listening' });
    expect(result.current.pressed).toBe(true);
    act(() => {
      result.current.onSelect();
    });
    expect(uiStore.getState().panels).toContain(PANEL_VOICE);
  });
});

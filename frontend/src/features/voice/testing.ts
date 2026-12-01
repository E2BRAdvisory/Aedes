/** Test doubles of the voice commands facade (shared by the component tests). Not shipped: only tests import it. */
import { act } from '@testing-library/react';

import { setVoice, type VoiceApi, type VoiceLangId, type VoiceView } from '../../app/services';
import { collabStore } from '../../store/collabStore';
import { uiStore } from '../../store/uiStore';

export interface FakeVoice extends VoiceApi {
  calls: { name: string; args: unknown[] }[];
  supportedNow: boolean;
}

export function fakeVoice(over: { supported?: boolean } = {}): FakeVoice {
  const calls: FakeVoice['calls'] = [];
  const log =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push({ name, args });
    };
  const api: FakeVoice = {
    calls,
    supportedNow: over.supported ?? true,
    active: true,
    supported: () => api.supportedNow,
    enable: log('enable'),
    disable: log('disable'),
    setLanguage: (lang: VoiceLangId) => {
      log('setLanguage')(lang);
    },
    confirmLeave: log('confirmLeave'),
    cancelLeave: log('cancelLeave'),
    dismissBanner: log('dismissBanner'),
  };
  return api;
}

/** Publishes a voice view the way the controller does (a patch over the initial one). */
export function putVoice(patch: Partial<VoiceView>): void {
  act(() => {
    collabStore.getState().setVoiceView({ ...collabStore.getState().voice, ...patch });
  });
}

export function resetVoiceState(): void {
  setVoice(null);
  collabStore.getState().reset();
  uiStore.getState().resetRoom();
}

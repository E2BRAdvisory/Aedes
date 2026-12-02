import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { resetI18n } from '../../i18n';
import { aiStore } from '../../store/aiStore';
import { uiStore } from '../../store/uiStore';
import { Tabularium } from '../tabularium/Drawer';
import { useAITabulariumTabs } from './tab';
import { cleanupAI, jsonResponse, resetAI } from './testing';

function Host() {
  return <Tabularium extraTabs={useAITabulariumTabs()} />;
}

beforeEach(() => {
  resetAI();
  uiStore.getState().resetRoom();
  uiStore.getState().openTabularium('chat');
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ provider: 'x', source: 'static', stale: false, models: [] }))));
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
});

describe('the Assistant tab of the Tabularium', () => {
  it('is offered next to Chat, Files and Participants when the assistant is on, and opens its (lazy) panel', async () => {
    render(<Host />);
    expect(screen.getByRole('tab', { name: 'Assistant' })).toBeTruthy();
    act(() => {
      uiStore.getState().openTabularium('assistant');
    });
    expect(await screen.findByRole('region', { name: 'Assistant' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Assistant' }).getAttribute('aria-selected')).toBe('true');
  });

  it('is not offered when the room policy and the server have it off, or the operator switched chat and summary off', () => {
    aiStore.setState({ policy: null });
    aiStore.getState().setConfig({ enabled: false });
    render(<Host />);
    expect(screen.queryByRole('tab', { name: 'Assistant' })).toBeNull();
    cleanup();

    resetAI();
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { chat: false, summary: false } }) });
    render(<Host />);
    expect(screen.queryByRole('tab', { name: 'Assistant' })).toBeNull();
  });

  it('stays when only one of chat and summary is switched off', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { chat: false } }) });
    render(<Host />);
    expect(screen.getByRole('tab', { name: 'Assistant' })).toBeTruthy();
  });
});

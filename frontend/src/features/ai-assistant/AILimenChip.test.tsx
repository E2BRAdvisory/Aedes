import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { aiStore } from '../../store/aiStore';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { AILimenChip } from './AILimenChip';
import { cleanupAI, resetAI } from './testing';

beforeEach(() => {
  resetAI();
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  collabStore.getState().resetCaptions();
});

describe('AILimenChip', () => {
  it('is absent while nothing is going to an AI provider', () => {
    const { container } = render(<AILimenChip />);
    expect(container.firstChild).toBeNull();
  });

  it('shows "AI · provider" while a room answer streams, and goes away when it is done', () => {
    render(<AILimenChip />);
    act(() => {
      aiStore.getState().appendChunk({ requestId: 'r', seq: 0, delta: 'x', requestedBy: 'p2', providerName: 'Local Ollama' });
    });
    expect(screen.getByRole('status').textContent).toBe('AI · Local Ollama');
    act(() => {
      aiStore.getState().finish('r', 'x', 'stop');
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows while a summary is generated and while the server transcribes the captions (not for the browser engine)', () => {
    render(<AILimenChip />);
    act(() => {
      aiStore.getState().setSummaryJob({ status: 'streaming' });
    });
    expect(screen.getByRole('status').textContent).toBe('AI · Local Ollama');
    act(() => {
      aiStore.getState().setSummaryJob({ status: 'done' });
      collabStore.getState().setCaptionsState({ running: true, engine: 'webspeech' });
    });
    expect(screen.queryByRole('status')).toBeNull();
    act(() => {
      collabStore.getState().setCaptionsState({ running: true, engine: 'whisper' });
    });
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('adds "outside E2EE" in a room with #clavis', () => {
    roomStore.setState({ clavis: { enabled: true, fingerprint: 'ab' } });
    aiStore.getState().appendChunk({ requestId: 'r', seq: 0, delta: 'x', requestedBy: 'p2', providerName: 'P' });
    render(<AILimenChip />);
    expect(screen.getByRole('status').textContent).toBe('AI · Poutside E2EE');
    expect(screen.getByText('outside E2EE')).toBeTruthy();
    roomStore.setState({ clavis: { enabled: false, fingerprint: null } });
  });
});

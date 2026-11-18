import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EffectsApi, EffectsState } from '../../app/services';
import { fakeStream, installMediaStubs } from '../spatium/testing';
import { EffectPreview } from './EffectPreview';

const STATE: EffectsState = { mode: 'blur', imageId: null, status: 'active', holdingVideo: false, busy: false, images: [] };
const effects: EffectsApi = {
  getState: () => STATE,
  subscribe: () => () => undefined,
  listPresets: () => ['preset:slate'],
  setVirtualBackground: () => Promise.resolve(),
  saveCustomImage: () => Promise.resolve({ ok: false, code: 'storage' }),
  deleteCustomImage: () => Promise.resolve(),
  refreshImages: () => Promise.resolve(),
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('EffectPreview', () => {
  it('asks to turn the camera on when there is no stream, and still offers the effect controls', () => {
    render(<EffectPreview stream={null} effects={effects} />);
    expect(screen.getByText('Turn the camera on to preview the effect.')).not.toBeNull();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Blur background' }).checked).toBe(true);
  });

  it('plays the stream from the store in a muted inline video and releases it on unmount', () => {
    const stubs = installMediaStubs();
    const stream = fakeStream('local');
    const { container, unmount } = render(<EffectPreview stream={stream} effects={effects} />);
    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.srcObject).toBe(stream);
    expect(video?.muted).toBe(true);
    expect(stubs.playSpy).toHaveBeenCalled();
    expect(screen.getByLabelText('Camera preview')).toBe(video);
    unmount();
    expect(video?.srcObject).toBeNull();
    stubs.restore();
  });
});

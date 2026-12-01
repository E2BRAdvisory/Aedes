import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGeo, type GeoIncoming } from '../../app/services';
import { resetI18n } from '../../i18n';
import { uiStore } from '../../store/uiStore';
import { installErrorTexts } from '../moderation/testing';
import { GeoConsentDialog } from './ConsentDialog';
import { installFakeGeo, type FakeGeo } from './testing';

let geo: FakeGeo;
beforeEach(() => {
  uiStore.setState({ toasts: [] });
  geo = installFakeGeo();
});
afterEach(() => {
  cleanup();
  setGeo(null);
  resetI18n();
});

const incoming = (n: number, over: Partial<GeoIncoming> = {}): GeoIncoming => ({ requestId: `r${String(n)}`, requesterId: `p${String(n)}`, requesterName: `Asker ${String(n)}`, state: 'asking', ...over });
const toasts = (): string[] => uiStore.getState().toasts.map((t) => t.message);
const dialog = (): HTMLElement => screen.getByRole('alertdialog', { name: 'Share your location?' });

describe('GeoConsentDialog', () => {
  it('shows nothing without a request', () => {
    render(<GeoConsentDialog />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks for the OLDEST request, says who asks, and keeps the others for after (with their number)', () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1), incoming(2), incoming(3)], outgoing: [] });
    expect(dialog().textContent).toContain('Asker 1 is asking for your location. Your browser will ask for permission before anything is shared.');
    expect(within(dialog()).getByText('Other requests waiting: 2')).toBeTruthy();
    geo.set({ incoming: [incoming(2), incoming(3)], outgoing: [] });
    expect(dialog().textContent).toContain('Asker 2 is asking');
  });

  it('is a labelled alertdialog with the focus on the safe answer, and nothing is shared or read before a choice', () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1)], outgoing: [] });
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Decline' }));
    expect(geo.allow).not.toHaveBeenCalled();
    expect(geo.decline).not.toHaveBeenCalled();
  });

  it('the name of the asker is text, never markup', () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1, { requesterName: '<img src=x onerror=alert(1)>' })], outgoing: [] });
    expect(dialog().querySelector('img')).toBeNull();
    expect(dialog().textContent).toContain('<img src=x onerror=alert(1)> is asking');
  });

  it('"Share my location" asks the engine to share (and only then); the toast says it was shared', async () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1)], outgoing: [] });
    await userEvent.setup().click(within(dialog()).getByRole('button', { name: 'Share my location' }));
    expect(geo.allow).toHaveBeenCalledExactlyOnceWith('r1');
    await vi.waitFor(() => {
      expect(toasts()).toContain('Location shared with Asker 1.');
    });
  });

  it('Decline, Escape, the close button and a click outside all decline, once, without a message', async () => {
    const u = userEvent.setup();
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1)], outgoing: [] });
    await u.click(within(dialog()).getByRole('button', { name: 'Decline' }));
    expect(geo.decline).toHaveBeenLastCalledWith('r1');
    geo.set({ incoming: [incoming(2)], outgoing: [] });
    await u.keyboard('{Escape}');
    expect(geo.decline).toHaveBeenLastCalledWith('r2');
    geo.set({ incoming: [incoming(3)], outgoing: [] });
    await u.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(geo.decline).toHaveBeenLastCalledWith('r3');
    geo.set({ incoming: [incoming(4)], outgoing: [] });
    const backdrop = document.querySelector('.ae-dialog-backdrop') as HTMLElement;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(geo.decline).toHaveBeenLastCalledWith('r4');
    expect(geo.decline).toHaveBeenCalledTimes(4);
    await Promise.resolve();
    expect(toasts()).toEqual([]);
  });

  it('while the browser works: Share is busy and cannot be pressed again, the wait is announced, declining is still possible', async () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1, { state: 'locating' })], outgoing: [] });
    const share = within(dialog()).getByRole<HTMLButtonElement>('button', { name: /Share my location/ });
    expect(share.disabled).toBe(true);
    expect(within(dialog()).getByText('Waiting for your browser…')).toBeTruthy();
    expect((within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Decline' })).disabled).toBe(false);
    await userEvent.setup().click(within(dialog()).getByRole('button', { name: 'Decline' }));
    expect(geo.decline).toHaveBeenCalledWith('r1');
    expect(geo.allow).not.toHaveBeenCalled();
  });

  it('once the answer is on its way nothing can be declined any more (Escape included)', async () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1, { state: 'sending' })], outgoing: [] });
    expect((within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Decline' })).disabled).toBe(true);
    await userEvent.setup().keyboard('{Escape}');
    expect(geo.decline).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: true, sent: 'deny', reason: 'unavailable' }, 'Your location is not available. Asker 1 was told.'],
    [{ ok: true, sent: 'deny', reason: 'timeout' }, 'Your location could not be read in time. Asker 1 was told.'],
    [{ ok: true, sent: 'deny', reason: 'denied' }, 'Your browser did not allow access to your location. Asker 1 was told you declined.'],
    [{ ok: false, code: 'geo.expired' }, 'The location request is no longer open.'],
    [{ ok: false, code: 'geo.no_pending_request' }, 'There is no pending location request.'],
  ] as const)('after Share, the outcome %j is told to the user', async (answer, text) => {
    await installErrorTexts({ 'error.geo.no_pending_request': 'There is no pending location request.' });
    geo.allow.mockResolvedValueOnce(answer);
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1)], outgoing: [] });
    await userEvent.setup().click(within(dialog()).getByRole('button', { name: 'Share my location' }));
    await vi.waitFor(() => {
      expect(toasts()).toContain(text);
    });
  });

  it('a request that ends under the open prompt closes it; the next one starts fresh (not busy)', () => {
    render(<GeoConsentDialog />);
    geo.set({ incoming: [incoming(1, { state: 'locating' }), incoming(2)], outgoing: [] });
    geo.set({ incoming: [incoming(2)], outgoing: [] });
    expect(dialog().textContent).toContain('Asker 2');
    expect((within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Share my location' })).disabled).toBe(false);
    geo.set({ incoming: [], outgoing: [] });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

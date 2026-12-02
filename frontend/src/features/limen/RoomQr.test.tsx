import { cleanup, render, screen, waitFor } from '@testing-library/react';
import jsQR from 'jsqr';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { mockCanvas2d, pixelSink, type PixelSink } from './canvasTesting';
import { RoomQr } from './RoomQr';

afterEach(() => {
  cleanup();
  resetI18n();
  vi.restoreAllMocks();
});

const read = (sink: PixelSink): string | undefined => (sink.last === null ? undefined : jsQR(sink.last.data, sink.last.width, sink.last.width)?.data);

describe('RoomQr', () => {
  it('draws the text it is given at draw time and redraws when the revision changes; the text is never in the DOM', async () => {
    const sink = pixelSink();
    let text = 'https://a.test/join/one#clavis=SECRETKEY';
    const { rerender } = render(<RoomQr getText={() => text} revision="1" />);
    await waitFor(() => {
      expect(sink.draws).toBe(1);
    });
    expect(read(sink)).toBe('https://a.test/join/one#clavis=SECRETKEY');
    text = 'https://a.test/join/two';
    rerender(<RoomQr getText={() => text} revision="2" />);
    await waitFor(() => {
      expect(sink.draws).toBe(2);
    });
    expect(read(sink)).toBe('https://a.test/join/two');
    expect(document.body.innerHTML).not.toContain('SECRETKEY');
    expect(document.body.innerHTML).not.toContain('join/two');
    expect(screen.getByRole('img', { name: 'QR code of the room link' }).hasAttribute('hidden')).toBe(false);
  });

  it('says so when the link is too long for a code, and when there is nothing to draw it shows nothing', async () => {
    pixelSink();
    const { rerender } = render(<RoomQr getText={() => 'https://a.test/' + 'x'.repeat(3000)} revision="long" />);
    expect((await screen.findByRole('note')).textContent).toBe('The link is too long for a QR code.');
    rerender(<RoomQr getText={() => null} revision="none" />);
    await waitFor(() => {
      expect(screen.queryByRole('note')).toBeNull();
    });
    expect(screen.getByLabelText('QR code of the room link').hasAttribute('hidden')).toBe(true);
  });

  it('without a canvas context (no 2d support) it reports it and throws nothing', async () => {
    mockCanvas2d(null);
    render(<RoomQr getText={() => 'https://a.test/join/x'} />);
    expect((await screen.findByRole('note')).textContent).toBe('The QR code could not be drawn.');
  });

  it('a draw that finishes after unmount touches nothing', async () => {
    const sink = pixelSink();
    const { unmount } = render(<RoomQr getText={() => 'https://a.test/join/x'} />);
    unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(sink.draws).toBe(0);
  });
});

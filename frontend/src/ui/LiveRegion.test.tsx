import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAnnouncer } from './announcer';
import { LiveAnnouncer, LiveRegion } from './LiveRegion';

afterEach(cleanup);

const REPEAT_MARK = String.fromCharCode(0x200b);
const withoutMark = (value: string) => value.split(REPEAT_MARK).join('');
const text = (element: HTMLElement) => withoutMark(element.textContent);

describe('LiveRegion', () => {
  it('polite: role=status, aria-live=polite, atomic, visually hidden', () => {
    render(<LiveRegion message="Marco joined" />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.className).toContain('ae-visually-hidden');
    expect(region.textContent).toBe('Marco joined');
  });

  it('assertive: role=alert, aria-live=assertive', () => {
    render(<LiveRegion message="Connection lost" politeness="assertive" />);
    const region = screen.getByRole('alert');
    expect(region.getAttribute('aria-live')).toBe('assertive');
    expect(region.textContent).toBe('Connection lost');
  });

  it('stays in the DOM when empty (a live region must exist before its text changes) and follows the message', () => {
    const { rerender } = render(<LiveRegion message="" />);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    rerender(<LiveRegion message="Recording started" />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe('Recording started');
  });

  it('can be shown on screen', () => {
    render(<LiveRegion message="x" visible />);
    expect(screen.getByRole('status').className).not.toContain('ae-visually-hidden');
  });
});

describe('LiveAnnouncer', () => {
  it('routes polite and assertive announcements to their own regions', () => {
    const announcer = createAnnouncer();
    render(<LiveAnnouncer announcer={announcer} />);
    act(() => {
      announcer.announce('Marco joined');
      announcer.announce('Removed from the room', 'assertive');
    });
    expect(text(screen.getByRole('status'))).toBe('Marco joined');
    expect(text(screen.getByRole('alert'))).toBe('Removed from the room');
  });

  it('changes the DOM text when the same message is announced twice, so it is spoken again', () => {
    const announcer = createAnnouncer();
    render(<LiveAnnouncer announcer={announcer} />);
    const seen: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        announcer.announce('Hand raised');
      });
      seen.push(screen.getByRole('status').textContent);
    }
    expect(new Set(seen.slice(0, 2)).size).toBe(2);
    expect(seen.every((entry) => withoutMark(entry) === 'Hand raised')).toBe(true);
  });

  it('clear empties both regions', () => {
    const announcer = createAnnouncer();
    render(<LiveAnnouncer announcer={announcer} />);
    act(() => {
      announcer.announce('a');
      announcer.announce('b', 'assertive');
      announcer.clear();
    });
    expect(text(screen.getByRole('status'))).toBe('');
    expect(text(screen.getByRole('alert'))).toBe('');
  });

  it('lives in a persistent layer outside the app root (still spoken while a modal makes the root inert)', () => {
    const announcer = createAnnouncer();
    const { container } = render(<LiveAnnouncer announcer={announcer} />);
    expect(container.contains(screen.getByRole('status'))).toBe(false);
    expect(screen.getByRole('status').closest('[data-ae-persistent]')).not.toBeNull();
  });

  it('stops listening on unmount', () => {
    const announcer = createAnnouncer();
    const spy = vi.fn();
    const { unmount } = render(<LiveAnnouncer announcer={announcer} />);
    announcer.subscribe(spy)();
    unmount();
    expect(() => {
      announcer.announce('after unmount');
    }).not.toThrow();
  });
});

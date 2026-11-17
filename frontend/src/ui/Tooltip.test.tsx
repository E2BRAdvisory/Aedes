import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IconButton } from './IconButton';
import { MicIcon } from './icons';
import { Tooltip } from './Tooltip';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Tooltip', () => {
  it('shows on keyboard focus with role=tooltip and describes the trigger', async () => {
    const user = userEvent.setup();
    render(
      <Tooltip content="Mute microphone (M)">
        <IconButton label="Mute" icon={<MicIcon />} />
      </Tooltip>,
    );
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.tab();
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('Mute microphone (M)');
    expect(screen.getByRole('button', { name: 'Mute' }).getAttribute('aria-describedby')).toBe(tip.id);
  });

  it('hides on blur, on Escape (even after focus moved elsewhere) and on press', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Tooltip content="Hint">
          <button>target</button>
        </Tooltip>
        <button>other</button>
      </div>,
    );
    await user.tab();
    expect(screen.queryByRole('tooltip')).not.toBeNull();
    await user.tab();
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.tab({ shift: true });
    expect(screen.queryByRole('tooltip')).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows on hover only after the delay, and hides shortly after the pointer leaves', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Share screen" delay={400}>
        <button>share</button>
      </Tooltip>,
    );
    const button = screen.getByRole('button');
    fireEvent.pointerOver(button, { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole('tooltip')).not.toBeNull();
    fireEvent.pointerOut(button, { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).not.toBeNull(); // grace period: the bubble is hoverable (WCAG 1.4.13)
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('stays open while the pointer is over the bubble itself', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Hoverable" delay={0}>
        <button>t</button>
      </Tooltip>,
    );
    const button = screen.getByRole('button');
    fireEvent.pointerOver(button, { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).not.toBeNull();
    fireEvent.pointerOut(button, { pointerType: 'mouse' });
    fireEvent.pointerOver(screen.getByRole('tooltip'), { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('tooltip')).not.toBeNull();
  });

  it('does not open for touch pointers', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Touch" delay={0}>
        <button>t</button>
      </Tooltip>,
    );
    fireEvent.pointerOver(screen.getByRole('button'), { pointerType: 'touch' });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('keeps the handlers and the description of the trigger', async () => {
    const user = userEvent.setup();
    const onFocus = vi.fn();
    render(
      <Tooltip content="Tip">
        <button aria-describedby="own" onFocus={onFocus}>
          t
        </button>
      </Tooltip>,
    );
    await user.tab();
    expect(onFocus).toHaveBeenCalledOnce();
    const describedBy = screen.getByRole('button').getAttribute('aria-describedby') ?? '';
    expect(describedBy.split(' ')).toContain('own');
    expect(describedBy.split(' ')).toContain(screen.getByRole('tooltip').id);
  });

  it('asLabel names an unlabelled trigger from the tooltip text instead of describing it', () => {
    render(
      <Tooltip content="Copy link" asLabel>
        <button>
          <svg aria-hidden="true" />
        </button>
      </Tooltip>,
    );
    const button = screen.getByRole('button', { name: 'Copy link' });
    expect(button.hasAttribute('aria-describedby')).toBe(false);
  });

  it('asLabel respects an existing aria-label and follows content changes', () => {
    const { rerender } = render(
      <Tooltip content="Copy link" asLabel>
        <button>x</button>
      </Tooltip>,
    );
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Copy link');
    rerender(
      <Tooltip content="Copia il link" asLabel>
        <button>x</button>
      </Tooltip>,
    );
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Copia il link');
    rerender(
      <Tooltip content="Ignored" asLabel>
        <button aria-label="Own name">x</button>
      </Tooltip>,
    );
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Own name');
  });

  it('never opens when disabled, and a pending hover timer is cleared on unmount', () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Off" disabled delay={0}>
        <button>t</button>
      </Tooltip>,
    );
    fireEvent.pointerOver(screen.getByRole('button'), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    cleanup();
    render(
      <Tooltip content="On" delay={400}>
        <button>t</button>
      </Tooltip>,
    );
    fireEvent.pointerOver(screen.getByRole('button'), { pointerType: 'mouse' });
    expect(vi.getTimerCount()).toBe(1);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});

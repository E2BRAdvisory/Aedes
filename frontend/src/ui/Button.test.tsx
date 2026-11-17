import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button } from './Button';
import { IconButton } from './IconButton';
import { MicIcon } from './icons';
import { Spinner } from './Spinner';

afterEach(cleanup);

describe('Button', () => {
  it('is a button with the role and the accessible name of its text, type=button by default', () => {
    render(<Button>Join room</Button>);
    const button = screen.getByRole('button', { name: 'Join room' });
    expect(button.getAttribute('type')).toBe('button');
  });

  it('activates with click, Enter and Space', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Go</Button>);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button'));
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(3);
  });

  it('ignores clicks and exposes aria-busy while loading, staying focusable', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    await user.click(button);
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not fire and is skipped by Tab when disabled', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Nope
      </Button>,
    );
    await user.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
    await user.tab();
    expect(document.activeElement).not.toBe(screen.getByRole('button'));
  });

  it('maps variant and size to classes, and keeps the caller className', () => {
    render(
      <Button variant="danger" size="lg" className="extra">
        Leave
      </Button>,
    );
    const classes = screen.getByRole('button').className.split(' ');
    expect(classes).toEqual(expect.arrayContaining(['ae-button', 'ae-button--danger', 'ae-button--lg', 'extra']));
  });
});

describe('IconButton', () => {
  it('takes its accessible name from the mandatory label and hides the glyph from assistive technology', () => {
    render(<IconButton label="Mute microphone" icon={<MicIcon />} />);
    const button = screen.getByRole('button', { name: 'Mute microphone' });
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('is a toggle when pressed is given, and follows it', () => {
    const { rerender } = render(<IconButton label="Camera" icon={<MicIcon />} pressed={false} />);
    expect(screen.getByRole('button', { name: 'Camera' }).getAttribute('aria-pressed')).toBe('false');
    rerender(<IconButton label="Camera" icon={<MicIcon />} pressed />);
    expect(screen.getByRole('button', { name: 'Camera' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('a muted microphone (pressed + danger) and a shared screen (pressed + active) carry both the state and the tone', () => {
    const { rerender } = render(<IconButton label="Mic" icon={<MicIcon />} pressed tone="danger" />);
    let button = screen.getByRole('button', { name: 'Mic' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.className.split(' ')).toContain('ae-button--tone-danger');
    rerender(<IconButton label="Mic" icon={<MicIcon />} pressed tone="active" />);
    button = screen.getByRole('button', { name: 'Mic' });
    expect(button.className.split(' ')).toContain('ae-button--tone-active');
    // that the tone's ground beats [aria-pressed] and :hover in the cascade is asserted by contrast.test.ts
  });

  it('has no aria-pressed for a plain action', () => {
    render(<IconButton label="Copy" icon={<MicIcon />} />);
    expect(screen.getByRole('button').hasAttribute('aria-pressed')).toBe(false);
  });

  it('activates from the keyboard and applies the semantic tone', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<IconButton label="Mic off" icon={<MicIcon />} tone="danger" onClick={onClick} />);
    await user.tab();
    await user.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.getByRole('button').className).toContain('ae-button--tone-danger');
  });
});

describe('Spinner', () => {
  it('is a labelled status when given a label', () => {
    render(<Spinner label="Loading" />);
    expect(screen.getByRole('status', { name: 'Loading' })).toBeTruthy();
  });

  it('is decorative without a label', () => {
    const { container } = render(<Spinner />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });

  it('exposes the size through a custom property', () => {
    const { container } = render(<Spinner size={32} />);
    expect((container.firstElementChild as HTMLElement).style.getPropertyValue('--ae-spinner-size')).toBe('32px');
  });
});

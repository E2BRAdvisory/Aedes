import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Switch } from './Switch';

afterEach(cleanup);

function Controlled({ onChange }: { onChange?: (v: boolean) => void }) {
  const [on, setOn] = useState(false);
  return (
    <Switch
      label="Noise suppression"
      checked={on}
      onCheckedChange={(next) => {
        setOn(next);
        onChange?.(next);
      }}
    />
  );
}

describe('Switch', () => {
  it('is role=switch with aria-checked and the visible label as its name', () => {
    render(<Controlled />);
    const control = screen.getByRole('switch', { name: 'Noise suppression' });
    expect(control.getAttribute('aria-checked')).toBe('false');
  });

  it('toggles with click, Space and Enter', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn<(value: boolean) => void>();
    render(<Controlled onChange={onChange} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('switch'));
    await user.keyboard(' ');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    await user.keyboard('{Enter}');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByRole('switch'));
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([true, false, true]);
  });

  it('toggles when the visible label is clicked', async () => {
    const user = userEvent.setup();
    render(<Controlled />);
    await user.click(screen.getByText('Noise suppression'));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('works with an aria-label and no visible label', () => {
    render(<Switch checked onCheckedChange={vi.fn()} aria-label="Sounds" />);
    expect(screen.getByRole('switch', { name: 'Sounds' }).getAttribute('aria-checked')).toBe('true');
  });

  it('does nothing when disabled', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch checked={false} onCheckedChange={onChange} disabled aria-label="x" />);
    await user.click(screen.getByRole('switch'));
    expect(onChange).not.toHaveBeenCalled();
  });
});

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Select } from './Select';

afterEach(cleanup);

const OPTIONS = [
  { value: 'cam-a', label: 'FaceTime HD Camera' },
  { value: 'cam-b', label: 'USB Camera' },
  { value: 'cam-c', label: 'Virtual Camera', disabled: true },
];

describe('Select', () => {
  it('is a combobox named by its label, with its options and the selected one', () => {
    render(<Select label="Camera" value="cam-b" onValueChange={vi.fn()} options={OPTIONS} />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Camera' });
    expect(select.value).toBe('cam-b');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['FaceTime HD Camera', 'USB Camera', 'Virtual Camera']);
  });

  it('reports the chosen value', async () => {
    const user = userEvent.setup();
    function Live() {
      const [value, setValue] = useState('cam-a');
      return <Select label="Camera" value={value} onValueChange={setValue} options={OPTIONS} />;
    }
    render(<Live />);
    await user.selectOptions(screen.getByRole('combobox'), 'cam-b');
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('cam-b');
  });

  it('is reachable by keyboard (native select: the platform owns the arrow-key behaviour)', async () => {
    const user = userEvent.setup();
    render(<Select label="Camera" value="cam-a" onValueChange={vi.fn()} options={OPTIONS} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
  });

  it('marks disabled options and disables the whole control', () => {
    render(<Select label="Camera" value="cam-a" onValueChange={vi.fn()} options={OPTIONS} disabled />);
    expect(screen.getByRole<HTMLSelectElement>('combobox').disabled).toBe(true);
    expect(screen.getByRole<HTMLOptionElement>('option', { name: 'Virtual Camera' }).disabled).toBe(true);
  });

  it('shows the placeholder (disabled, hidden option) while nothing matches the value, and not afterwards', () => {
    const { container, rerender } = render(<Select label="Camera" value="" onValueChange={vi.fn()} options={OPTIONS} placeholder="Choose a camera" />);
    const placeholder = container.querySelector<HTMLOptionElement>('option[hidden]');
    expect(placeholder?.textContent).toBe('Choose a camera');
    expect(placeholder?.disabled).toBe(true);
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('');
    rerender(<Select label="Camera" value="cam-a" onValueChange={vi.fn()} options={OPTIONS} placeholder="Choose a camera" />);
    expect(container.querySelector('option[hidden]')).toBeNull();
  });

  it('hides the decorative chevron from assistive technology', () => {
    const { container } = render(<Select label="Camera" value="cam-a" onValueChange={vi.fn()} options={OPTIONS} />);
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});

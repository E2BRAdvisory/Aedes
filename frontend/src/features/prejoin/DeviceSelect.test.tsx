import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeviceSelect } from './DeviceSelect';
import { NameField } from './NameField';

afterEach(cleanup);

const devices = [
  { deviceId: 'default', label: 'Default - Built-in', groupId: 'g' },
  { deviceId: 'a', label: 'Built-in', groupId: 'g' },
  { deviceId: 'b', label: '', groupId: 'h' },
];

describe('DeviceSelect', () => {
  it('lists the system default first, hides the virtual "default" entry and numbers unlabeled devices', () => {
    render(<DeviceSelect label="Microphone" devices={devices} value={null} onChange={vi.fn()} />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['System default', 'Built-in', 'Device 2']);
  });

  it('reports null for the default and the id otherwise; an unknown id shows the default', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<DeviceSelect label="Microphone" devices={devices} value="gone" onChange={onChange} />);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Microphone' }).value).toBe('');
    await userEvent.selectOptions(screen.getByRole('combobox'), 'Built-in');
    expect(onChange).toHaveBeenLastCalledWith('a');
    rerender(<DeviceSelect label="Microphone" devices={devices} value="a" onChange={onChange} />);
    await userEvent.selectOptions(screen.getByRole('combobox'), 'System default');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});

describe('NameField', () => {
  it('links the error and the lock hint to the input', () => {
    render(<NameField value="Ada" onChange={vi.fn()} locked error="Nope" />);
    const input = screen.getByLabelText('Your name');
    const described = input.getAttribute('aria-describedby') ?? '';
    expect(described.split(' ')).toHaveLength(2);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Nope');
    expect(screen.getByText('Your name comes from your sign-in and cannot be changed.')).toBeTruthy();
  });

  it('is editable when not locked and renders the value as text', async () => {
    const onChange = vi.fn();
    render(<NameField value="<b>x</b>" onChange={onChange} onRandom={vi.fn()} />);
    expect(document.querySelector('b')).toBeNull();
    await userEvent.type(screen.getByLabelText('Your name'), 'y');
    expect(onChange).toHaveBeenCalledWith('<b>x</b>y');
  });
});

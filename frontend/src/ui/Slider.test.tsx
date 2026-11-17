import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Slider } from './Slider';

afterEach(cleanup);

describe('Slider', () => {
  it('is a slider with name, range and value text', () => {
    render(<Slider label="Volume" value={40} onValueChange={vi.fn()} min={0} max={100} valueText={(v) => `${v} percent`} />);
    const slider = screen.getByRole('slider', { name: 'Volume' });
    expect(slider.getAttribute('min')).toBe('0');
    expect(slider.getAttribute('max')).toBe('100');
    expect((slider as HTMLInputElement).value).toBe('40');
    expect(slider.getAttribute('aria-valuetext')).toBe('40 percent');
  });

  it('can be named by another element', () => {
    render(
      <div>
        <span id="vol">Speaker volume</span>
        <Slider labelledBy="vol" value={1} onValueChange={vi.fn()} />
      </div>,
    );
    expect(screen.getByRole('slider', { name: 'Speaker volume' })).toBeTruthy();
  });

  it('reports numeric changes', () => {
    const onValueChange = vi.fn();
    render(<Slider label="Volume" value={10} onValueChange={onValueChange} />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '55' } });
    expect(onValueChange).toHaveBeenCalledWith(55);
  });

  it('is reachable by Tab and not when disabled', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Slider label="Volume" value={10} onValueChange={vi.fn()} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('slider'));
    rerender(<Slider label="Volume" value={10} onValueChange={vi.fn()} disabled />);
    cleanup();
    render(<Slider label="Volume" value={10} onValueChange={vi.fn()} disabled />);
    await user.tab();
    expect(document.activeElement).not.toBe(screen.getByRole('slider'));
  });

  it('feeds the filled part of the track from the value', () => {
    function Live() {
      const [value, setValue] = useState(25);
      return <Slider label="Volume" value={value} onValueChange={setValue} min={0} max={50} />;
    }
    render(<Live />);
    const slider = screen.getByRole('slider');
    expect(slider.style.getPropertyValue('--ae-slider-fill')).toBe('50%');
    fireEvent.change(slider, { target: { value: '10' } });
    expect(screen.getByRole('slider').style.getPropertyValue('--ae-slider-fill')).toBe('20%');
  });

  it('clamps the fill for out-of-range values and an empty range', () => {
    const { rerender } = render(<Slider label="v" value={500} onValueChange={vi.fn()} max={100} />);
    expect(screen.getByRole('slider').style.getPropertyValue('--ae-slider-fill')).toBe('100%');
    rerender(<Slider label="v" value={5} onValueChange={vi.fn()} min={5} max={5} />);
    expect(screen.getByRole('slider').style.getPropertyValue('--ae-slider-fill')).toBe('0%');
  });
});

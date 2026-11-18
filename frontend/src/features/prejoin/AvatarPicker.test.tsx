import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Avatar } from './Avatar';
import { AvatarPicker, INITIALS_CHOICE, type AvatarChoice } from './AvatarPicker';
import type { AvatarCanvasDeps } from './avatarImage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(cleanup);

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function Harness({ canvasDeps, onChange }: { canvasDeps?: AvatarCanvasDeps; onChange?: (c: AvatarChoice) => void }) {
  const [choice, setChoice] = useState<AvatarChoice>(INITIALS_CHOICE);
  return (
    <AvatarPicker
      name="Marco Rossi"
      choice={choice}
      onChange={(c) => {
        setChoice(c);
        onChange?.(c);
      }}
      {...(canvasDeps === undefined ? {} : { canvasDeps })}
    />
  );
}

const mode = (name: string) => screen.getByRole('radio', { name });

describe('Avatar', () => {
  it('draws initials as SVG text and never interprets the name as markup', () => {
    render(<Avatar name={'<img src=x onerror=alert(1)> Zed'} />);
    expect(document.querySelector('img')).toBeNull();
    const svg = screen.getByTestId('pj-avatar-initials');
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.querySelector('text')?.textContent).toBe('<Z');
    expect(svg.querySelector('script')).toBeNull();
  });

  it('shows a safe picture without referrer, and falls back to initials for an unsafe or broken one', () => {
    const { rerender } = render(<Avatar name="Al" src="https://img.example/a.png" />);
    const img = screen.getByRole<HTMLImageElement>('img');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    const onImageError = vi.fn();
    rerender(<Avatar name="Al" src="https://img.example/a.png" onImageError={onImageError} />);
    fireEvent.error(screen.getByRole('img'));
    expect(onImageError).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pj-avatar-initials')).toBeTruthy();
    for (const bad of ['http://img.example/a.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'https://127.0.0.1/a.png']) {
      rerender(<Avatar name="Al" src={bad} />);
      expect(document.querySelector('img'), bad).toBeNull();
      expect(screen.getByTestId('pj-avatar-initials')).toBeTruthy();
    }
  });
});

describe('AvatarPicker', () => {
  it('starts on initials, with a radio group of the four sources', () => {
    render(<Harness />);
    expect(screen.getByRole('radiogroup', { name: 'Profile picture' })).toBeTruthy();
    expect(mode('Initials').getAttribute('aria-checked')).toBe('true');
    for (const name of ['Gravatar', 'Image link', 'Upload']) expect(mode(name).getAttribute('aria-checked')).toBe('false');
  });

  it('radiogroup: roving tabindex and arrow keys (wrapping)', async () => {
    render(<Harness />);
    expect(mode('Initials').tabIndex).toBe(0);
    expect(mode('Gravatar').tabIndex).toBe(-1);
    mode('Initials').focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(mode('Gravatar').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(mode('Gravatar'));
    expect(mode('Gravatar').tabIndex).toBe(0);
    expect(mode('Initials').tabIndex).toBe(-1);
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(mode('Upload'));
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(mode('Initials'));
  });

  it('accepts an https image address and refuses http, scripts and private hosts', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(mode('Image link'));
    const input = screen.getByLabelText('Image address');
    for (const bad of ['http://img.example/a.png', 'javascript:alert(1)', 'https://localhost/a.png', 'data:image/svg+xml;base64,PHN2Zz4=']) {
      await userEvent.clear(input);
      await userEvent.type(input, bad);
      await userEvent.click(screen.getByRole('button', { name: 'Use image' }));
      expect(screen.getByRole('alert').textContent, bad).toBe('That image address is not allowed. Use a public https address.');
    }
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, 'https://img.example/a.png{Enter}');
    expect(onChange).toHaveBeenCalledWith({ kind: 'url', src: 'https://img.example/a.png' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Gravatar: only the hash is kept, the field is emptied, the notice about visibility is shown', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(mode('Gravatar'));
    expect(screen.getByText(/Only a hash of your address is used/)).toBeTruthy();
    const input = screen.getByLabelText<HTMLInputElement>('Email for Gravatar');
    expect(input.autocomplete).toBe('off');
    await userEvent.type(input, 'not-an-email{Enter}');
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid email address.');
    await userEvent.clear(input);
    await userEvent.type(input, 'Marco@Example.com{Enter}');
    await act(async () => {
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    const choice = onChange.mock.calls[0]?.[0] as { kind: string; src: string };
    expect(choice.kind).toBe('gravatar');
    expect(choice.src).toMatch(/^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{64}\?s=128&d=identicon$/);
    expect(JSON.stringify(choice).toLowerCase()).not.toContain('marco');
    expect(screen.getByLabelText<HTMLInputElement>('Email for Gravatar').value).toBe('');
  });

  it('Upload: runs the pipeline on the chosen file and shows a clear error for a refused one', async () => {
    const onChange = vi.fn();
    const render1 = vi.fn(() => Promise.resolve({}));
    const deps: AvatarCanvasDeps = {
      render: render1,
      encode: () => Promise.resolve(new Blob([Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2, 3])], { type: 'image/webp' })),
      toDataUrl: () => Promise.resolve(`data:image/webp;base64,${btoa('RIFF\0\0\0\0WEBP\u0001\u0002\u0003')}`),
    };
    render(<Harness canvasDeps={deps} onChange={onChange} />);
    await userEvent.click(mode('Upload'));
    const input = screen.getByLabelText<HTMLInputElement>('Picture file');
    expect(input.accept).toBe('image/png,image/jpeg,image/webp');

    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'x.svg', { type: 'image/svg+xml' });
    await act(async () => {
      fireEvent.change(input, { target: { files: [svg] } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('alert').textContent).toBe('Choose a PNG, JPEG or WebP image.');
    expect(render1).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    const png = new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 6, 0, 0, 0])], 'a.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Picture file'), { target: { files: [png] } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((onChange.mock.calls[0]?.[0] as { kind: string }).kind).toBe('upload');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('switching source cancels a pending upload so a late result is ignored', async () => {
    const onChange = vi.fn();
    let release: () => void = () => undefined;
    const deps: AvatarCanvasDeps = {
      render: () => new Promise((resolve) => { release = () => { resolve({}); }; }),
      encode: () => Promise.resolve(new Blob([Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1])], { type: 'image/webp' })),
      toDataUrl: () => Promise.resolve(`data:image/webp;base64,${btoa('RIFF\0\0\0\0WEBP\u0001')}`),
    };
    render(<Harness canvasDeps={deps} onChange={onChange} />);
    await userEvent.click(mode('Upload'));
    const png = new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 6, 0, 0, 0])], 'a.png');
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Picture file'), { target: { files: [png] } });
      await new Promise((r) => setTimeout(r, 0));
    });
    await userEvent.click(mode('Image link'));
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload' }));
  });

  it('choosing initials again clears the picture', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(mode('Image link'));
    await userEvent.type(screen.getByLabelText('Image address'), 'https://img.example/a.png{Enter}');
    await userEvent.click(mode('Initials'));
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'initials' });
  });

  it('a picture that fails to load drops back to initials with an explanation', async () => {
    render(<Harness />);
    await userEvent.click(mode('Image link'));
    await userEvent.type(screen.getByLabelText('Image address'), 'https://img.example/broken.png{Enter}');
    fireEvent.error(screen.getByAltText(/Profile picture of/));
    expect(screen.getByTestId('pj-avatar-initials')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('That picture could not be loaded. Initials are used instead.');
    expect(mode('Initials').getAttribute('aria-checked')).toBe('true');
  });

  it('a data URL avatar from the query is displayed only when it passes the image rule', () => {
    render(<Avatar name="Al" src={PNG_1PX} />);
    expect(screen.getByRole('img').tagName.toLowerCase()).toBe('img');
  });
});

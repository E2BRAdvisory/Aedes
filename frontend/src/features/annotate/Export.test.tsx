import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { uiStore } from '../../store/uiStore';
import { ExportButtons } from './Export';
import type { ExportDeps } from './tools/exportImage';
import { recorder, shape, viewOf } from './tools/testing';

afterEach(() => {
  cleanup();
  uiStore.getState().resetRoom();
});

function canvasDeps(over: Partial<ExportDeps> = {}) {
  const downloads: string[] = [];
  const deps: ExportDeps = {
    createCanvas: () => {
      const r = recorder();
      return { width: 0, height: 0, getContext: () => r.ctx, toBlob: (cb: (b: Blob | null) => void) => { cb(new Blob(['x'], { type: 'image/png' })); } } as unknown as HTMLCanvasElement;
    },
    encodePdf: () => Uint8Array.of(1),
    download: (_b, name) => { downloads.push(name); },
    now: () => 0,
    ...over,
  };
  return { deps, downloads };
}

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};

const props = (deps: ExportDeps, view = viewOf({ shapes: [shape('a')] })) => ({ view, video: null, theme: () => ({ accent: 'A' }), background: () => 'B', deps });

describe('ExportButtons', () => {
  it('two buttons with names; a click exports and says where the file went', async () => {
    const { deps, downloads } = canvasDeps();
    render(<ExportButtons {...props(deps)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export as PNG image' }));
    await flush();
    expect(downloads).toEqual(['aedes-annotations-19700101-000000.png']);
    expect(uiStore.getState().toasts.map((t) => t.message)).toEqual(['Saved aedes-annotations-19700101-000000.png']);
  });

  it('PDF goes through the one-page encoder', async () => {
    const { deps, downloads } = canvasDeps({ encodePdf: vi.fn(() => Uint8Array.of(1)) });
    render(<ExportButtons {...props(deps)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export as PDF' }));
    await flush();
    expect(downloads).toEqual(['aedes-annotations-19700101-000000.pdf']);
  });

  it('nothing to export, and a failure, are toasts (the app does not throw)', async () => {
    const { deps } = canvasDeps();
    const { rerender } = render(<ExportButtons {...props(deps, viewOf())} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export as PNG image' }));
    await flush();
    expect(uiStore.getState().toasts.at(-1)?.message).toBe('There are no annotations to export yet.');
    const failing = canvasDeps({ createCanvas: () => ({ width: 0, height: 0, getContext: () => null }) as unknown as HTMLCanvasElement });
    rerender(<ExportButtons {...props(failing.deps)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export as PNG image' }));
    await flush();
    expect(uiStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', message: 'Could not export the picture.' });
  });

  it('the buttons are disabled while an export runs, so a double click makes one file', async () => {
    let release: (() => void) | null = null;
    const { deps, downloads } = canvasDeps({
      createCanvas: () => {
        const r = recorder();
        return { width: 0, height: 0, getContext: () => r.ctx, toBlob: (cb: (b: Blob | null) => void) => { release = () => { cb(new Blob(['x'])); }; } } as unknown as HTMLCanvasElement;
      },
    });
    render(<ExportButtons {...props(deps)} />);
    const png = screen.getByRole('button', { name: 'Export as PNG image' });
    fireEvent.click(png);
    await flush();
    expect((png as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(png);
    act(() => {
      release?.();
    });
    await flush();
    expect(downloads).toHaveLength(1);
    expect((png as HTMLButtonElement).disabled).toBe(false);
  });
});

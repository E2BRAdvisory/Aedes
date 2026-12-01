/** P5-T08: the text tool and the toolbar (keyboard, drag) against the real engine. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AnnotateOverlay } from '../features/annotate/Overlay';
import { initI18n, resetI18n } from '../i18n';
import { srv } from '../store/testing';
import { uiStore } from '../store/uiStore';
import { ME, OWNER, PEER, setup, startMode, type Harness } from './annotateHarness';

beforeAll(async () => {
  await initI18n({
    languages: ['en'],
    storage: null,
    root: null,
    loader: async (language, namespace) => JSON.parse(await readFile(join(import.meta.dirname, '../../public/lang', language, `${namespace}.json`), 'utf8')) as unknown,
  });
});
afterAll(() => {
  resetI18n();
});

let h: Harness | null = null;
afterEach(() => {
  cleanup();
  h?.dispose();
  h = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

const TEXT = { text: 'first', x: 0.1, y: 0.1, color: '#ffffff', fontSize: 12, bold: true, italic: false, underline: false, strikethrough: false, boxWidth: 0.3, textAlign: 'center', backgroundColor: 'transparent', rotation: 15 } as const;

function mount(over: Parameters<typeof setup>[0] = {}, owner = OWNER) {
  h = setup(over);
  act(() => {
    startMode(owner);
  });
  const r = render(<AnnotateOverlay ownerPeerId={owner} contentSize={{ width: 1600, height: 900 }} />);
  return { ...r, h };
}

const surfaceOf = (c: HTMLElement): HTMLElement => {
  const el = c.querySelector<HTMLElement>('.ae-annotate__surface');
  if (el === null) throw new Error('no surface');
  return el;
};

/** Opens the text editor by clicking with the text tool. */
async function openEditor(c: HTMLElement, x = 200, y = 100): Promise<HTMLTextAreaElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  const s = surfaceOf(c);
  fireEvent.pointerDown(s, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0 });
  fireEvent.pointerUp(s, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0 });
  await settle();
  return screen.getByRole('textbox', { name: 'Text of the annotation' });
}

describe('the text tool', () => {
  it('a click with the text tool opens the editor with the focus in the text field', async () => {
    const { container } = mount();
    const field = await openEditor(container);
    expect(screen.getByRole('dialog', { name: 'Annotation text' })).toBeTruthy();
    expect(document.activeElement).toBe(field);
  });

  it('typing shows a draft to the others (throttled); Add text creates the annotation with the id of the draft, as full body', async () => {
    const { container, h: hh } = mount();
    const field = await openEditor(container, 160, 90);
    fireEvent.change(field, { target: { value: 'he' } });
    fireEvent.change(field, { target: { value: 'hello' } });
    const drafts = hh.sent.filter((m) => m.type === 'annotate.text.draft');
    expect(drafts).toHaveLength(1); // the second keystroke is inside the throttle gap
    expect((drafts[0]?.payload['text'] as { text: string }).text).toBe('he');
    act(() => {
      hh.clock.advance(100);
    });
    const latest = hh.sent.filter((m) => m.type === 'annotate.text.draft').at(-1);
    expect((latest?.payload['text'] as { text: string }).text).toBe('hello');
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));
    await settle();
    const create = hh.sent.find((m) => m.type === 'annotate.text.create');
    expect(create?.payload).toMatchObject({ screenOwnerId: OWNER, annotationId: latest?.payload['annotationId'], text: { text: 'hello', x: 0.2, y: 0.2, bold: true, fontSize: 20, textAlign: 'left', backgroundColor: 'transparent', rotation: 0, boxWidth: 0.3 } });
    expect(screen.queryByRole('dialog', { name: 'Annotation text' })).toBeNull();
    expect(hh.handle.api.view(OWNER).texts.map((t) => t.body.text)).toEqual(['hello']);
  });

  it('every style member can be set: size, italic, underline, strike-through, alignment, rotation, colours and the width of the box', async () => {
    const { container, h: hh } = mount();
    const field = await openEditor(container);
    fireEvent.change(field, { target: { value: 'styled' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Font size' }), { target: { value: '32' } });
    fireEvent.click(screen.getByRole('button', { name: 'Italic' }));
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Strikethrough' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Alignment' }), { target: { value: 'right' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Rotation' }), { target: { value: '-30' } });
    const dialog = within(screen.getByRole('dialog', { name: 'Annotation text' }));
    fireEvent.click(dialog.getByRole('radio', { name: 'Ochre' }));
    fireEvent.click(dialog.getByRole('radio', { name: 'Background Azure' }));
    fireEvent.change(screen.getByRole('slider', { name: 'Box width' }), { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));
    await settle();
    expect(hh.sent.find((m) => m.type === 'annotate.text.create')?.payload['text']).toMatchObject({
      text: 'styled', fontSize: 32, italic: true, underline: true, strikethrough: true, textAlign: 'right', rotation: -30, color: '#d99b52', backgroundColor: '#4f8fd6', boxWidth: 0.5,
    });
  });

  it('Escape and Cancel withdraw the draft (an empty draft goes out) and create nothing', async () => {
    const { container, h: hh } = mount();
    const field = await openEditor(container);
    fireEvent.change(field, { target: { value: 'oops' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog', { name: 'Annotation text' })).toBeNull();
    expect(hh.sent.some((m) => m.type === 'annotate.text.create')).toBe(false);
    expect((hh.sent.filter((m) => m.type === 'annotate.text.draft').at(-1)?.payload['text'] as { text: string }).text).toBe('');
  });

  it('Ctrl+Enter saves; an empty text is not created; the text stops at 1000 code points', async () => {
    const { container, h: hh } = mount();
    const field = await openEditor(container);
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
    await settle();
    expect(hh.sent.some((m) => m.type === 'annotate.text.create')).toBe(false); // empty: closes, nothing created
    const again = await openEditor(container);
    fireEvent.change(again, { target: { value: '😀'.repeat(1200) } });
    expect(Array.from(again.value)).toHaveLength(1000);
    expect(screen.getByText('1000 / 1000')).toBeTruthy();
    fireEvent.keyDown(again, { key: 'Enter', ctrlKey: true });
    await settle();
    expect(Array.from((hh.sent.find((m) => m.type === 'annotate.text.create')?.payload['text'] as { text: string }).text)).toHaveLength(1000);
  });

  it('a refusal keeps the editor open and says why', async () => {
    const { container, h: hh } = mount();
    hh.refuse('annotate.text.create', 'annotate.limit_reached');
    const field = await openEditor(container);
    fireEvent.change(field, { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));
    await settle();
    expect(screen.getByRole('dialog', { name: 'Annotation text' })).toBeTruthy();
    expect(uiStore.getState().toasts.map((t) => t.message)).toContain('The annotation limit has been reached.');
  });

  it('a guest cannot edit the text of somebody else: select next skips it and Enter opens nothing', () => {
    const { container, h: hh } = mount();
    act(() => {
      hh.bus.emit('annotate.text.create', srv('annotate.text.create', { screenOwnerId: OWNER, annotationId: 'theirs', text: TEXT }, { senderId: PEER }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select and move' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select next annotation' }));
    fireEvent.keyDown(surfaceOf(container), { key: 'Enter' });
    expect(screen.queryByRole('dialog', { name: 'Annotation text' })).toBeNull();
    expect(hh.sent).toEqual([]);
  });

  it('the owner of the screen edits any text: select next, Enter, change, Update sends one annotate.text.update with the whole body', async () => {
    const { container, h: hh } = mount({ sharer: 'self' }, ME);
    act(() => {
      hh.bus.emit('annotate.text.create', srv('annotate.text.create', { screenOwnerId: ME, annotationId: 'theirs', text: TEXT }, { senderId: PEER }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select and move' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select next annotation' }));
    fireEvent.keyDown(surfaceOf(container), { key: 'Enter' });
    const field = screen.getByRole('textbox', { name: 'Text of the annotation' });
    expect((field as HTMLTextAreaElement).value).toBe('first');
    fireEvent.change(field, { target: { value: 'second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update text' }));
    await settle();
    expect(hh.sent.find((m) => m.type === 'annotate.text.update')?.payload).toMatchObject({
      annotationId: 'theirs',
      text: { text: 'second', bold: true, fontSize: 12, textAlign: 'center', rotation: 15 },
    });
  });
});

describe('the editor is a dialog: focus trap', () => {
  it('Tab on the last control goes to the first and Shift+Tab on the first to the last; the focus never leaves the panel', async () => {
    const { container } = mount();
    const field = await openEditor(container);
    const dialog = screen.getByRole('dialog', { name: 'Annotation text' });
    const items = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), select, textarea, input')];
    const first = items[0];
    const last = items[items.length - 1];
    expect(first).toBe(field);
    expect(last).toBe(screen.getByRole('button', { name: 'Add text' }));
    last?.focus();
    fireEvent.keyDown(last ?? dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first ?? dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    // in the middle the browser moves the focus by itself: the trap does not interfere
    const middle = items[3];
    middle?.focus();
    const proceed = fireEvent.keyDown(middle ?? dialog, { key: 'Tab' });
    expect(proceed).toBe(true);
    // from outside the panel (the focus was lost) Tab brings it back in
    (document.body).focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
  });
});

describe('the toolbar by keyboard and drag', () => {
  it('is a toolbar: arrow keys, Home and End walk its controls', () => {
    mount();
    const bar = screen.getByRole('toolbar', { name: 'Annotation tools' });
    const first = bar.querySelector<HTMLElement>('.ae-annotate__handle');
    first?.focus();
    // the handle keeps the arrow keys for moving the toolbar: start from the first tool
    const select = screen.getByRole('button', { name: 'Select and move' });
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pencil' }));
    fireEvent.keyDown(document.activeElement ?? select, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(select);
    fireEvent.keyDown(select, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stop annotating' }));
    fireEvent.keyDown(document.activeElement ?? select, { key: 'Home' });
    expect(document.activeElement).toBe(first);
  });

  it('the handle moves the toolbar with the arrow keys (Shift = bigger steps, Home puts it back), with the pointer, and never out of the overlay', () => {
    mount();
    const bar = screen.getByRole('toolbar', { name: 'Annotation tools' });
    // the overlay is 800 x 450; the toolbar is 300 x 40 and sits at (100, 10) plus whatever offset it has been given
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('ae-annotate__toolbar')) {
        const left = 100 + Number.parseFloat(this.style.getPropertyValue('--ae-tb-x') || '0');
        const top = 10 + Number.parseFloat(this.style.getPropertyValue('--ae-tb-y') || '0');
        return { x: left, y: top, left, top, right: left + 300, bottom: top + 40, width: 300, height: 40, toJSON: () => ({}) };
      }
      return { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450, toJSON: () => ({}) };
    });
    const handle = screen.getByRole('button', { name: /Move the toolbar/ });
    const at = (): [string, string] => [bar.style.getPropertyValue('--ae-tb-x'), bar.style.getPropertyValue('--ae-tb-y')];
    expect(at()).toEqual(['0px', '0px']);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(at()).toEqual(['16px', '16px']);
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(at()).toEqual(['-48px', '16px']);
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(at()).toEqual(['0px', '0px']);
    // never out of the overlay: 800 - 100 - 300 = 400 to the right, -100 to the left, -10 up, 450 - 10 - 40 = 400 down
    for (let i = 0; i < 20; i++) fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    for (let i = 0; i < 20; i++) fireEvent.keyDown(handle, { key: 'ArrowDown', shiftKey: true });
    expect(at()).toEqual(['400px', '400px']);
    for (let i = 0; i < 20; i++) fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    for (let i = 0; i < 20; i++) fireEvent.keyDown(handle, { key: 'ArrowUp', shiftKey: true });
    expect(at()).toEqual(['-100px', '-10px']);
    fireEvent.keyDown(handle, { key: 'Home' });
    // with the pointer
    fireEvent.pointerDown(handle, { clientX: 10, clientY: 10, pointerId: 3 });
    fireEvent.pointerMove(handle, { clientX: 60, clientY: 30, pointerId: 3 });
    expect(at()).toEqual(['50px', '20px']);
    fireEvent.pointerUp(handle, { clientX: 60, clientY: 30, pointerId: 3 });
    fireEvent.pointerMove(handle, { clientX: 200, clientY: 200, pointerId: 3 }); // released: no more dragging
    expect(at()).toEqual(['50px', '20px']);
  });

  it('the controls have accessible names; tools are pressed toggles with a constant name; the colour and width are radio groups', () => {
    mount();
    expect(screen.getByRole('button', { name: 'Pencil' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Rectangle' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('radiogroup', { name: 'Color' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Line width' })).toBeTruthy();
    // the default is a neutral colour: in the brand Terracotta means error, mute and leaving
    expect(screen.getByRole('radio', { name: 'Azure' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'Terracotta' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('radio', { name: 'Terracotta' }));
    expect(screen.getByRole('radio', { name: 'Terracotta' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Thick line' }));
    expect(screen.getByRole('radio', { name: 'Thick line' }).getAttribute('aria-checked')).toBe('true');
    // the name of a toggle that changes (hide/show) is not announced as a pressed state
    expect(screen.getByRole('button', { name: 'Hide annotations' }).getAttribute('aria-pressed')).toBeNull();
  });
});

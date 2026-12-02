import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { chatStore } from '../../store/chatStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { TABULARIUM_WIDTH_DEFAULT, TABULARIUM_WIDTH_MAX, TABULARIUM_WIDTH_MIN, UI_STORAGE_KEY, createUIStore, uiStore } from '../../store/uiStore';
import { Tabularium, tabulariumMaxFor } from './Drawer';

beforeEach(() => {
  window.innerWidth = 2000;
  localStorage.clear();
  uiStore.setState({ tabularium: { open: false, tab: 'chat', width: TABULARIUM_WIDTH_DEFAULT }, layout: { mobile: false, landscape: false } });
  chatStore.getState().reset();
  peersStore.getState().reset();
  roomStore.setState({ connection: 'joined', serverInfo: null });
});
afterEach(cleanup);

const open = (tab?: 'chat' | 'files' | 'participants') => {
  act(() => {
    uiStore.getState().openTabularium(tab);
  });
};
const widthOf = (container: HTMLElement) => container.querySelector<HTMLElement>('.ae-tabularium')?.style.getPropertyValue('--ae-drawer-width');

describe('Tabularium drawer', () => {
  it('renders nothing while closed and a labelled complementary landmark with the default width when open', () => {
    const { container } = render(<Tabularium />);
    expect(screen.queryByRole('complementary')).toBeNull();
    open();
    expect(screen.getByRole('complementary', { name: 'Tabularium' })).toBeTruthy();
    expect(widthOf(container)).toBe('340px');
    // CSP: the dynamic width is a CSSOM custom property, never a style attribute in the markup.
    expect([...container.querySelectorAll('[style]')].filter((el) => !el.classList.contains('ae-tabularium'))).toEqual([]);
  });

  it('is not text for an in-page translator: wrapper and panel carry translate="no" (chat, names, files)', () => {
    const { container } = render(<Tabularium />);
    open();
    expect(container.querySelector('.ae-tabularium')?.getAttribute('translate')).toBe('no');
    expect(screen.getByRole('complementary', { name: 'Tabularium' }).getAttribute('translate')).toBe('no');
  });

  it('moves focus in on open, closes on Escape and returns focus to the opener', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button
          onClick={() => {
            uiStore.getState().openTabularium();
          }}
        >
          Open
        </button>
        <Tabularium />
      </>,
    );
    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    const panel = screen.getByRole('complementary');
    expect(panel.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(uiStore.getState().tabularium.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('closes with the close button', async () => {
    const user = userEvent.setup();
    render(<Tabularium />);
    open();
    await user.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(uiStore.getState().tabularium.open).toBe(false);
  });

  it('implements the tabs pattern: arrows, Home/End, aria-selected and labelled panels, mirrored into uiStore', async () => {
    const user = userEvent.setup();
    render(<Tabularium />);
    open('chat');
    expect(screen.getByRole('tablist', { name: 'Tabularium sections' })).toBeTruthy();
    const chat = screen.getByRole('tab', { name: 'Chat' });
    expect(chat.getAttribute('aria-selected')).toBe('true');
    chat.focus();
    await user.keyboard('{ArrowRight}');
    expect(uiStore.getState().tabularium.tab).toBe('files');
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{End}');
    expect(uiStore.getState().tabularium.tab).toBe('participants');
    expect(screen.getByRole('tabpanel', { name: 'Participants' })).toBeTruthy();
    await user.keyboard('{Home}');
    expect(uiStore.getState().tabularium.tab).toBe('chat');
  });

  it('shows the panels given by the Chat and Files owners and extra tabs through local state', async () => {
    const user = userEvent.setup();
    render(<Tabularium chatPanel={<p>real chat</p>} filesPanel={<p>real files</p>} extraTabs={[{ id: 'ai', label: 'AI', panel: <p>assistant</p> }]} />);
    open('chat');
    expect(screen.getByText('real chat')).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'AI' }));
    expect(screen.getByText('assistant')).toBeTruthy();
    expect(uiStore.getState().tabularium.tab).toBe('chat');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByText('real files')).toBeTruthy();
    // an external openTabularium(tab) takes over from the extra tab
    await user.click(screen.getByRole('tab', { name: 'AI' }));
    open('chat');
    expect(screen.getByText('real chat')).toBeTruthy();
  });

  it('badges unread chat messages on the tab while it is not selected, with a text alternative', () => {
    render(<Tabularium badges={{ files: 2 }} />);
    open('participants');
    act(() => {
      chatStore.getState().addMessage({ id: 'm1', conversation: 'p9', from: 'p9', kind: 'text', text: 'hi', ts: 1, editedTs: null, deleted: false, reactions: {} });
    });
    expect(screen.getByRole('tab', { name: /Chat.*1 unread/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Files.*2 unread/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Participants' })).toBeTruthy();
  });
});

describe('Tabularium resize', () => {
  it('exposes a separator with value, limits and persists keyboard resizing validated against the limits', async () => {
    const user = userEvent.setup();
    const { container } = render(<Tabularium />);
    open();
    const sep = screen.getByRole('separator');
    expect(sep.getAttribute('aria-valuenow')).toBe('340');
    expect(sep.getAttribute('aria-valuemin')).toBe(String(TABULARIUM_WIDTH_MIN));
    expect(sep.getAttribute('aria-valuemax')).toBe(String(TABULARIUM_WIDTH_MAX));
    sep.focus();
    await user.keyboard('{ArrowLeft}');
    expect(uiStore.getState().tabularium.width).toBe(356);
    expect(widthOf(container)).toBe('356px');
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(uiStore.getState().tabularium.width).toBe(324);
    await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
    expect(uiStore.getState().tabularium.width).toBe(388);
    await user.keyboard('{End}');
    expect(uiStore.getState().tabularium.width).toBe(TABULARIUM_WIDTH_MAX);
    await user.keyboard('{ArrowLeft}');
    expect(uiStore.getState().tabularium.width).toBe(TABULARIUM_WIDTH_MAX);
    await user.keyboard('{Home}{ArrowRight}');
    expect(uiStore.getState().tabularium.width).toBe(TABULARIUM_WIDTH_MIN);
    expect(JSON.parse(localStorage.getItem(UI_STORAGE_KEY) ?? '{}')).toEqual({ version: 1, tabulariumWidth: TABULARIUM_WIDTH_MIN });
  });

  it('Escape on the separator closes the drawer', async () => {
    const user = userEvent.setup();
    render(<Tabularium />);
    open();
    screen.getByRole('separator').focus();
    await user.keyboard('{Escape}');
    expect(uiStore.getState().tabularium.open).toBe(false);
  });

  it('follows the pointer live and commits on release; cancel restores the stored width', () => {
    const { container } = render(<Tabularium />);
    open();
    const sep = screen.getByRole('separator');
    fireEvent.pointerDown(sep, { clientX: 500, pointerId: 1, button: 0 });
    fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1, buttons: 1 });
    expect(widthOf(container)).toBe('390px');
    expect(uiStore.getState().tabularium.width).toBe(340); // not persisted per move
    fireEvent.pointerUp(sep, { clientX: 450, pointerId: 1 });
    expect(uiStore.getState().tabularium.width).toBe(390);

    fireEvent.pointerDown(sep, { clientX: 500, pointerId: 1, button: 0 });
    fireEvent.pointerMove(sep, { clientX: 0, pointerId: 1, buttons: 1 });
    expect(widthOf(container)).toBe(`${TABULARIUM_WIDTH_MAX}px`);
    fireEvent.pointerCancel(sep, { pointerId: 1, buttons: 1 });
    expect(widthOf(container)).toBe('390px');
    expect(uiStore.getState().tabularium.width).toBe(390);
  });

  it('ignores a hostile stored width and a non-finite resize', () => {
    for (const bad of [1e9, -5, '340', null, Number.NaN]) {
      localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ version: 1, tabulariumWidth: bad }));
      expect(createUIStore(localStorage).getState().tabularium.width).toBe(TABULARIUM_WIDTH_DEFAULT);
    }
    localStorage.setItem(UI_STORAGE_KEY, '{not json');
    expect(createUIStore(localStorage).getState().tabularium.width).toBe(TABULARIUM_WIDTH_DEFAULT);
    uiStore.getState().setTabulariumWidth(Number.NaN);
    expect(uiStore.getState().tabularium.width).toBe(TABULARIUM_WIDTH_DEFAULT);
  });
});

describe('Tabularium resize robustness', () => {
  it('ends the drag when capture is lost or the button is no longer pressed', () => {
    const { container } = render(<Tabularium />);
    open();
    const sep = screen.getByRole('separator');
    fireEvent.pointerDown(sep, { clientX: 500, pointerId: 1, button: 0 });
    fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1, buttons: 1 });
    expect(widthOf(container)).toBe('390px');
    fireEvent.lostPointerCapture(sep, { pointerId: 1 });
    expect(widthOf(container)).toBe('340px');
    fireEvent.pointerMove(sep, { clientX: 300, pointerId: 1, buttons: 1 });
    expect(widthOf(container)).toBe('340px');

    fireEvent.pointerDown(sep, { clientX: 500, pointerId: 1, button: 0 });
    fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1, buttons: 0 });
    expect(widthOf(container)).toBe('340px');
    expect(uiStore.getState().tabularium.width).toBe(340);
  });

  it('updates aria-valuenow and a readable aria-valuetext during the drag', () => {
    render(<Tabularium />);
    open();
    const sep = screen.getByRole('separator');
    expect(sep.getAttribute('aria-valuetext')).toBe('340 pixels wide');
    fireEvent.pointerDown(sep, { clientX: 500, pointerId: 1, button: 0 });
    fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1, buttons: 1 });
    expect(sep.getAttribute('aria-valuenow')).toBe('390');
    expect(sep.getAttribute('aria-valuetext')).toBe('390 pixels wide');
    fireEvent.pointerCancel(sep, { pointerId: 1 });
    expect(sep.getAttribute('aria-valuenow')).toBe('340');
  });

  it('limits the width to half of the viewport (never below the minimum) and reports it as aria-valuemax', async () => {
    expect(tabulariumMaxFor(2000)).toBe(TABULARIUM_WIDTH_MAX);
    expect(tabulariumMaxFor(900)).toBe(450);
    expect(tabulariumMaxFor(400)).toBe(TABULARIUM_WIDTH_MIN);
    expect(tabulariumMaxFor(Number.NaN)).toBe(TABULARIUM_WIDTH_MAX);
    const user = userEvent.setup();
    const before = window.innerWidth;
    window.innerWidth = 800;
    try {
      render(<Tabularium />);
      open();
      const sep = screen.getByRole('separator');
      expect(sep.getAttribute('aria-valuemax')).toBe('400');
      sep.focus();
      await user.keyboard('{End}');
      expect(uiStore.getState().tabularium.width).toBe(400);
    } finally {
      window.innerWidth = before;
    }
  });
});

describe('Tabularium on a narrow viewport', () => {
  it('is a modal dialog sheet with a focus trap, no separator, and returns focus on close', async () => {
    const user = userEvent.setup();
    uiStore.setState({ layout: { mobile: true, landscape: false } });
    render(
      <>
        <button
          onClick={() => {
            uiStore.getState().openTabularium();
          }}
        >
          Open
        </button>
        <Tabularium />
      </>,
    );
    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Tabularium' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.className).toContain('ae-tabularium__sheet');
    expect(screen.queryByRole('separator')).toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(uiStore.getState().tabularium.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button } from './Button';
import { Dialog } from './Dialog';
import { Tooltip } from './Tooltip';

afterEach(cleanup);

function Harness({ dismissible = true, role }: { dismissible?: boolean; role?: 'dialog' | 'alertdialog' }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Open
      </Button>
      <Dialog
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Leave the room"
        description="Everyone will see that you left."
        closeLabel="Close"
        dismissible={dismissible}
        {...(role === undefined ? {} : { role })}
        footer={
          <>
            <Button>Stay</Button>
            <Button variant="danger">Leave</Button>
          </>
        }
      >
        <input aria-label="Reason" />
      </Dialog>
    </div>
  );
}

describe('Dialog', () => {
  it('renders nothing while closed', () => {
    render(<Dialog open={false} onClose={vi.fn()} title="T" closeLabel="Close" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a modal dialog named by its title and described by its description', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = screen.getByRole('dialog', { name: 'Leave the room' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy ?? '')?.textContent).toBe('Everyone will see that you left.');
    expect(screen.getByRole('heading', { level: 2, name: 'Leave the room' })).toBeTruthy();
  });

  it('supports the alertdialog role', async () => {
    const user = userEvent.setup();
    render(<Harness role="alertdialog" />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('moves focus inside on open (first tabbable: the close button)', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('traps Tab and Shift+Tab inside the dialog', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const close = screen.getByRole('button', { name: 'Close' });
    const leave = screen.getByRole('button', { name: 'Leave' });
    // forward: Close -> Reason -> Stay -> Leave -> (wrap) Close
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reason' }));
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(leave);
    await user.tab();
    expect(document.activeElement).toBe(close);
    // backward from the first element wraps to the last
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(leave);
    // the opener behind the modal never receives focus
    for (let i = 0; i < 8; i += 1) {
      await user.tab();
      expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    }
  });

  it('pulls focus back when it is moved outside by script', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button id="outside">outside</button>
        <Dialog open onClose={vi.fn()} title="T" closeLabel="Close">
          <button>inside</button>
        </Dialog>
      </div>,
    );
    await user.tab();
    document.getElementById('outside')?.focus();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('closes on Escape and returns focus to the opener', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('closes with the close button and with a click on the backdrop, not with a click inside', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { baseElement } = render(
      <Dialog open onClose={onClose} title="T" closeLabel="Close">
        <p>content</p>
      </Dialog>,
    );
    await user.click(screen.getByText('content'));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    const backdrop = baseElement.querySelector('.ae-dialog-backdrop');
    expect(backdrop).not.toBeNull();
    await user.click(backdrop as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('ignores Escape and the backdrop and shows no close button when not dismissible', async () => {
    const user = userEvent.setup();
    render(<Harness dismissible={false} />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('makes the rest of the page inert and locks scroll while open, and restores both on close', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(container.hasAttribute('inert')).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    await user.keyboard('{Escape}');
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.body.style.overflow).toBe('');
  });

  it('still closes on Escape after the focused element unmounted and focus fell back to <body>', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    function Vanishing() {
      const [shown, setShown] = useState(true);
      return (
        <Dialog open onClose={onClose} title="T" closeLabel="Close">
          {shown ? (
            <button
              onClick={() => {
                setShown(false);
              }}
            >
              vanish
            </button>
          ) : (
            <span>gone</span>
          )}
        </Dialog>
      );
    }
    render(<Vanishing />);
    await user.click(screen.getByRole('button', { name: 'vanish' }));
    expect(screen.getByText('gone')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes only the newest dialog on Escape, even when focus is on <body>', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(
      <Dialog open onClose={outer} title="Outer" closeLabel="Close outer">
        <Dialog open onClose={inner} title="Inner" closeLabel="Close inner" />
      </Dialog>,
    );
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(inner).toHaveBeenCalledOnce();
    expect(outer).not.toHaveBeenCalled();
  });

  it('ignores the Escape that cancels an IME composition (isComposing), and still closes on a normal one', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T" closeLabel="Close">
        <input aria-label="field" />
      </Dialog>,
    );
    const field = screen.getByRole('textbox');
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('a Tooltip does not consume an IME-cancelling Escape either: the dialog is not closed by it, and the tooltip stays', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T" closeLabel="Close">
        <Tooltip content="Hint">
          <button>target</button>
        </Tooltip>
      </Dialog>,
    );
    await user.tab();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: 'target' }), { key: 'Escape', isComposing: true });
    expect(screen.getByRole('tooltip')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close on Escape when a handler inside already consumed it (default prevented)', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T" closeLabel="Close">
        <input aria-label="field" onKeyDown={(event) => { if (event.key === 'Escape') event.preventDefault(); }} />
      </Dialog>,
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape on a Tooltip trigger inside the dialog closes the tooltip first and leaves the dialog open', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T" closeLabel="Close">
        <Tooltip content="Hint">
          <button>target</button>
        </Tooltip>
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    await user.tab(); // the tooltip trigger
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'target' }));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('focuses initialFocusRef when given', async () => {
    const user = userEvent.setup();
    function WithInitial() {
      const ref = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(false);
      return (
        <>
          <button
            onClick={() => {
              setOpen(true);
            }}
          >
            Open
          </button>
          <Dialog
            open={open}
            onClose={() => {
              setOpen(false);
            }}
            title="T"
            closeLabel="Close"
            initialFocusRef={ref}
          >
            <button>first</button>
            <button ref={ref}>cancel</button>
          </Dialog>
        </>
      );
    }
    render(<WithInitial />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'cancel' }));
  });

  it('keeps the older dialog inert and focus inside the newest when dialogs stack, and unwinds in order', async () => {
    const user = userEvent.setup();
    function Stack() {
      const [outer, setOuter] = useState(true);
      const [inner, setInner] = useState(false);
      return (
        <Dialog
          open={outer}
          onClose={() => {
            setOuter(false);
          }}
          title="Outer"
          closeLabel="Close outer"
        >
          <button
            onClick={() => {
              setInner(true);
            }}
          >
            Open inner
          </button>
          <Dialog
            open={inner}
            onClose={() => {
              setInner(false);
            }}
            title="Inner"
            closeLabel="Close inner"
          >
            <button>inner action</button>
          </Dialog>
        </Dialog>
      );
    }
    render(<Stack />);
    await user.click(screen.getByRole('button', { name: 'Open inner' }));
    expect(screen.getByRole('dialog', { name: 'Inner' }).contains(document.activeElement)).toBe(true);
    await user.tab();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('dialog', { name: 'Inner' }).contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Inner' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open inner' }));
  });
});

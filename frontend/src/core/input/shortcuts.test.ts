import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createShortcutController, normalizeKey, PTT_DEF, SHORTCUT_DEFS, type ShortcutController } from './shortcuts';

let ctl: ShortcutController;
let ran: string[];
const handlersFor = (actions: readonly string[]) =>
  Object.fromEntries(
    actions.map((a) => [
      a,
      (phase: string) => {
        ran.push(`${a}:${phase}`);
      },
    ]),
  );

function key(k: string, init: KeyboardEventInit & { keyCode?: number } = {}, target: EventTarget = document.body): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the IME case under test is exactly keyCode 229
  if (init.keyCode !== undefined) Object.defineProperty(e, 'keyCode', { value: init.keyCode });
  target.dispatchEvent(e);
  return e;
}
function keyUp(k: string, target: EventTarget = document.body): KeyboardEvent {
  const e = new KeyboardEvent('keyup', { key: k, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

beforeEach(() => {
  ran = [];
  document.body.innerHTML = '';
  ctl = createShortcutController({ handlers: handlersFor(SHORTCUT_DEFS.map((d) => d.action)) });
});
afterEach(() => {
  ctl.dispose();
});

describe('shortcut table', () => {
  it('lists exactly the twelve letters of the shortcut table, once each', () => {
    expect(SHORTCUT_DEFS.map((d) => d.key).sort().join('')).toBe('acdehkorsvwx');
    expect(new Set(SHORTCUT_DEFS.map((d) => d.action)).size).toBe(12);
  });
});

describe('matching', () => {
  it('runs the action for its key and prevents the default only then', () => {
    const e = key('a');
    expect(ran).toEqual(['mic:down']);
    expect(e.defaultPrevented).toBe(true);
    const other = key('q');
    expect(other.defaultPrevented).toBe(false);
    expect(ran).toEqual(['mic:down']);
  });

  it('is case-insensitive for CapsLock but ignores Shift (capital letters are typing)', () => {
    key('V');
    expect(ran).toEqual(['cam:down']);
    ran.length = 0;
    expect(key('v', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(ran).toEqual([]);
  });

  it('matches the printed key, not the physical position (AZERTY)', () => {
    key('a', { code: 'KeyQ' });
    expect(ran).toEqual(['mic:down']);
  });

  it('falls back to the physical key on a non-Latin layout', () => {
    expect(normalizeKey({ key: 'ф', code: 'KeyA' })).toBe('a');
    expect(normalizeKey({ key: 'Enter', code: 'Enter' })).toBeNull();
    key('ф', { code: 'KeyA' });
    expect(ran).toEqual(['mic:down']);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }])('never intercepts browser/OS combinations %j', (mods) => {
    const e = key('a', mods);
    expect(e.defaultPrevented).toBe(false);
    expect(ran).toEqual([]);
  });

  it('ignores auto-repeat', () => {
    key('a', { repeat: true });
    expect(ran).toEqual([]);
  });

  it('ignores IME composition (isComposing and keyCode 229)', () => {
    expect(key('a', { isComposing: true }).defaultPrevented).toBe(false);
    expect(key('a', { keyCode: 229 }).defaultPrevented).toBe(false);
    expect(ran).toEqual([]);
  });

  it('does not act on an already handled event', () => {
    const handler = (e: Event) => {
      e.preventDefault();
    };
    document.body.addEventListener('keydown', handler, { once: true });
    key('a');
    expect(ran).toEqual([]);
  });
});

describe('where the keyboard belongs to someone else', () => {
  const focusIn = (html: string): HTMLElement => {
    document.body.innerHTML = html;
    const el = document.body.firstElementChild as HTMLElement;
    el.setAttribute('tabindex', '0');
    el.focus();
    return el;
  };

  it.each([
    ['input', '<input />'],
    ['textarea', '<textarea></textarea>'],
    ['select', '<select><option>x</option></select>'],
    ['contenteditable', '<div contenteditable="true"></div>'],
    ['empty contenteditable', '<div contenteditable=""></div>'],
    ['textbox', '<div role="textbox"></div>'],
    ['combobox', '<div role="combobox"></div>'],
    ['searchbox', '<div role="searchbox"></div>'],
    ['slider', '<div role="slider"></div>'],
    ['spinbutton', '<div role="spinbutton"></div>'],
  ])('is silent in a %s', (_name, html) => {
    const el = focusIn(html);
    const e = key('a', {}, el);
    expect(ran).toEqual([]);
    expect(e.defaultPrevented).toBe(false);
  });

  it('still works with the focus on a plain button', () => {
    const el = focusIn('<button>x</button>');
    key('a', {}, el);
    expect(ran).toEqual(['mic:down']);
  });

  it('is silent inside a modal dialog, and while any modal exists', () => {
    document.body.innerHTML = '<div role="dialog" aria-modal="true"><button id="b">x</button></div><button id="out">o</button>';
    key('a', {}, document.getElementById('b') as HTMLElement);
    key('a', {}, document.getElementById('out') as HTMLElement);
    expect(ran).toEqual([]);
  });

  it('is silent while a menu is open', () => {
    document.body.innerHTML = '<div role="menu"><button role="menuitem" id="m">x</button></div>';
    key('a', {}, document.getElementById('m') as HTMLElement);
    expect(ran).toEqual([]);
  });

  it('resumes once the dialog is gone', () => {
    document.body.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    key('a');
    document.body.innerHTML = '';
    key('a');
    expect(ran).toEqual(['mic:down']);
  });
});

describe('switches and availability', () => {
  it('master switch and per-action switches', () => {
    ctl.setEnabled(false);
    expect(key('a').defaultPrevented).toBe(false);
    ctl.setEnabled(true);
    ctl.setActionEnabled('mic', false);
    expect(ctl.isActionEnabled('mic')).toBe(false);
    key('a');
    key('v');
    expect(ran).toEqual(['cam:down']);
    ctl.setActionEnabled('mic', true);
    key('a');
    expect(ran).toEqual(['cam:down', 'mic:down']);
  });

  it('an action without a handler is a silent no-op that leaves the key alone', () => {
    ctl.setHandlers({
      mic: () => {
        ran.push('mic');
      },
    });
    const e = key('w');
    expect(e.defaultPrevented).toBe(false);
    expect(ran).toEqual([]);
  });

  it('respects `when`', () => {
    let allowed = false;
    ctl.register({ key: 'z', action: 'zed', when: () => allowed });
    ctl.setHandlers({
      zed: () => {
        ran.push('zed');
      },
    });
    key('z');
    allowed = true;
    key('z');
    expect(ran).toEqual(['zed']);
  });

  it('a throwing or rejecting handler never escapes', async () => {
    const onError = vi.fn();
    ctl.dispose();
    ctl = createShortcutController({
      onError,
      handlers: {
        mic: () => {
          throw new Error('boom');
        },
        cam: () => Promise.reject(new Error('later')),
      },
    });
    expect(() => key('a')).not.toThrow();
    key('v');
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('`suppress` vetoes everything', () => {
    ctl.dispose();
    ctl = createShortcutController({ handlers: handlersFor(['mic']), suppress: () => true });
    expect(key('a').defaultPrevented).toBe(false);
  });
});

describe('hold entries (space bar)', () => {
  beforeEach(() => {
    ctl.register(PTT_DEF);
    ctl.setHandlers({
      ...handlersFor(['mic']),
      ptt: (p) => {
        ran.push(`ptt:${p}`);
      },
    });
  });

  it('down on keydown, up on keyup, repeat swallowed without re-triggering', () => {
    expect(key(' ').defaultPrevented).toBe(true);
    const repeat = key(' ', { repeat: true });
    expect(repeat.defaultPrevented).toBe(true);
    keyUp(' ');
    expect(ran).toEqual(['ptt:down', 'ptt:up']);
    expect(ctl.held()).toEqual([]);
  });

  it('yields to a focused button (space clicks there) and to switches/checkboxes', () => {
    document.body.innerHTML = '<button id="b">x</button><div role="switch" id="s" tabindex="0"></div>';
    key(' ', {}, document.getElementById('b') as HTMLElement);
    key(' ', {}, document.getElementById('s') as HTMLElement);
    expect(ran).toEqual([]);
  });

  it('is silent in text fields and dialogs', () => {
    document.body.innerHTML = '<input id="i" />';
    key(' ', {}, document.getElementById('i') as HTMLElement);
    expect(ran).toEqual([]);
  });

  it('releases on keyup even when the focus moved into a dialog meanwhile', () => {
    key(' ');
    document.body.innerHTML = '<div role="dialog" aria-modal="true"><button id="b">x</button></div>';
    keyUp(' ', document.getElementById('b') as HTMLElement);
    expect(ran).toEqual(['ptt:down', 'ptt:up']);
  });

  it('releases on window blur, on a hidden page, on releaseAll and on dispose', () => {
    key(' ');
    window.dispatchEvent(new Event('blur'));
    expect(ran).toEqual(['ptt:down', 'ptt:up']);

    ran.length = 0;
    key(' ');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ran).toEqual(['ptt:down', 'ptt:up']);

    ran.length = 0;
    key(' ');
    ctl.releaseAll();
    expect(ran).toEqual(['ptt:down', 'ptt:up']);

    ran.length = 0;
    key(' ');
    ctl.dispose();
    expect(ran).toEqual(['ptt:down', 'ptt:up']);
  });

  it('is not affected by the master switch of the letters (it has its own setting)', () => {
    ctl.setEnabled(false);
    key(' ');
    expect(ran).toEqual(['ptt:down']);
  });

  it('ignores a keyup of a key that is not held', () => {
    keyUp(' ');
    expect(ran).toEqual([]);
  });
});

describe('listeners', () => {
  it('dispose removes the document listeners (no leak, no late calls)', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const second = createShortcutController({ handlers: handlersFor(['mic']) });
    const keyAdds = add.mock.calls.filter(([type]) => type === 'keydown' || type === 'keyup');
    expect(keyAdds).toHaveLength(2);
    second.dispose();
    second.dispose();
    expect(remove.mock.calls.filter(([type]) => type === 'keydown' || type === 'keyup')).toHaveLength(2);
    ctl.dispose();
    ran.length = 0;
    key('a');
    expect(ran).toEqual([]);
  });
});

describe('popups: only open ones take the keyboard', () => {
  it('a permanent visible listbox without focus leaves the shortcuts active', () => {
    document.body.innerHTML = '<div role="listbox" id="l"></div><button id="b">x</button>';
    key('a', {}, document.getElementById('b') as HTMLElement);
    expect(ran).toEqual(['mic:down']);
  });

  it('but the focus inside a listbox keeps them quiet', () => {
    document.body.innerHTML = '<div role="listbox"><div role="option" id="o" tabindex="0"></div></div>';
    key('a', {}, document.getElementById('o') as HTMLElement);
    expect(ran).toEqual([]);
  });

  it.each([
    ['hidden attribute', '<div role="dialog" aria-modal="true" hidden></div>'],
    ['aria-hidden', '<div role="dialog" aria-modal="true" aria-hidden="true"></div>'],
    ['display none', '<div role="dialog" aria-modal="true" style="display:none"></div>'],
    ['hidden ancestor', '<div hidden><div role="dialog" aria-modal="true"></div></div>'],
    ['hidden menu', '<div role="menu" hidden></div>'],
  ])('ignores a modal/menu hidden by %s', (_n, html) => {
    document.body.innerHTML = html;
    key('a');
    expect(ran).toEqual(['mic:down']);
  });
});

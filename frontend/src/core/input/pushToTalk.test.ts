import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPushToTalk, type PushToTalk } from './pushToTalk';
import { createShortcutController, type ShortcutController } from './shortcuts';

let log: string[];
let ptt: PushToTalk;
let keys: ShortcutController;
let onRelease: ReturnType<typeof vi.fn>;

const key = (type: 'keydown' | 'keyup', init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent => {
  const e = new KeyboardEvent(type, { key: ' ', bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};
const pointer = (type: string, pointerId = 1, target: EventTarget = document.body): void => {
  const e = new Event(type, { bubbles: true }) as Event & { pointerId: number };
  Object.defineProperty(e, 'pointerId', { value: pointerId });
  target.dispatchEvent(e);
};

function make(enabled = true): void {
  onRelease = vi.fn(() => {
    keys.releaseAll();
  });
  ptt = createPushToTalk({
    press: (d) => {
      log.push(d ? 'open' : 'close');
    },
    blip: () => {
      log.push('blip');
    },
    onRelease: onRelease as () => void,
  });
  keys = createShortcutController({ handlers: { ptt: ptt.keyHandler }, defs: [ptt.def] });
  ptt.setEnabled(enabled);
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  log = [];
  make();
});
afterEach(() => {
  ptt.dispose();
  keys.dispose();
  vi.useRealTimers();
});

describe('space bar', () => {
  it('opens with a blip, closes on keyup', () => {
    key('keydown');
    expect(log).toEqual(['open', 'blip']);
    expect(ptt.isHeld()).toBe(true);
    key('keydown', { repeat: true });
    key('keyup');
    expect(log).toEqual(['open', 'blip', 'close']);
    expect(ptt.isHeld()).toBe(false);
  });

  it('does nothing when push-to-talk is off', () => {
    ptt.setEnabled(false);
    expect(key('keydown').defaultPrevented).toBe(false);
    expect(log).toEqual([]);
  });

  it('is not triggered by the space bar on a focused button (that is a click)', () => {
    document.body.innerHTML = '<button id="b">x</button>';
    key('keydown', {}, document.getElementById('b') as HTMLElement);
    expect(log).toEqual([]);
  });

  it('turning push-to-talk off while held closes the gate', () => {
    key('keydown');
    ptt.setEnabled(false);
    expect(log).toEqual(['open', 'blip', 'close']);
  });
});

describe('guaranteed release', () => {
  beforeEach(() => {
    key('keydown');
    log.length = 0;
  });

  it('window blur', () => {
    window.dispatchEvent(new Event('blur'));
    expect(log).toEqual(['close']);
    expect(onRelease).toHaveBeenCalledTimes(1);
    // the registry no longer thinks the key is held: a new press works
    key('keydown');
    expect(log).toEqual(['close', 'open', 'blip']);
  });

  it('page hidden', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(log).toEqual(['close']);
  });

  it('a visible-state change does not release', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(log).toEqual([]);
  });

  it('a modal dialog opening', async () => {
    vi.useRealTimers();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(['close']);
  });

  it('releaseAll and dispose', () => {
    ptt.releaseAll();
    expect(log).toEqual(['close']);
    key('keydown');
    log.length = 0;
    ptt.dispose();
    expect(log).toEqual(['close']);
  });

  it('keyup after focus moved elsewhere', () => {
    document.body.innerHTML = '<input id="i" />';
    key('keyup', {}, document.getElementById('i') as HTMLElement);
    expect(log).toEqual(['close']);
  });
});

describe('long press on the button', () => {
  it('a short press is a click: nothing opens, the click goes through', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(200);
    pointer('pointerup');
    expect(log).toEqual([]);
    expect(ptt.consumeClick()).toBe(false);
  });

  it('a long press opens with a blip, release closes, and swallows the following click once', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(350);
    expect(log).toEqual(['open', 'blip']);
    expect(ptt.suppressContextMenu()).toBe(true);
    pointer('pointerup');
    expect(log).toEqual(['open', 'blip', 'close']);
    expect(ptt.consumeClick()).toBe(true);
    expect(ptt.consumeClick()).toBe(false);
  });

  it('pointerup outside the button (another element) still releases', () => {
    const other = document.createElement('div');
    document.body.appendChild(other);
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    pointer('pointerup', 1, other);
    expect(log).toEqual(['open', 'blip', 'close']);
  });

  it('pointercancel releases', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    pointer('pointercancel');
    expect(log).toEqual(['open', 'blip', 'close']);
  });

  it('another pointer ending does not release', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    pointer('pointerup', 2);
    expect(log).toEqual(['open', 'blip']);
  });

  it('a pointerup before the delay cancels the pending long press', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    pointer('pointerup');
    vi.advanceTimersByTime(1000);
    expect(log).toEqual([]);
  });

  it('a swallowed-click flag does not survive a release that produced no click', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    pointer('pointerup');
    vi.advanceTimersByTime(1);
    expect(ptt.consumeClick()).toBe(false);
  });

  it('only the primary button, and not when disabled', () => {
    ptt.pointerDown({ button: 2, pointerId: 1 });
    vi.advanceTimersByTime(400);
    expect(log).toEqual([]);
    ptt.setEnabled(false);
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    expect(log).toEqual([]);
  });

  it('blur and dispose while held, and while pending', () => {
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    window.dispatchEvent(new Event('blur'));
    expect(log).toEqual(['open', 'blip', 'close']);
    log.length = 0;
    ptt.pointerDown({ button: 0, pointerId: 1 });
    ptt.dispose();
    vi.advanceTimersByTime(1000);
    expect(log).toEqual([]);
  });

  it('key and pointer together: the gate closes only when both are released', () => {
    key('keydown');
    ptt.pointerDown({ button: 0, pointerId: 1 });
    vi.advanceTimersByTime(400);
    expect(log).toEqual(['open', 'blip']);
    key('keyup');
    expect(log).toEqual(['open', 'blip']);
    pointer('pointerup');
    expect(log).toEqual(['open', 'blip', 'close']);
  });
});

describe('listeners', () => {
  it('dispose removes the window and document listeners', () => {
    const win = vi.spyOn(window, 'removeEventListener');
    const doc = vi.spyOn(document, 'removeEventListener');
    ptt.dispose();
    expect(win).toHaveBeenCalledWith('blur', expect.any(Function));
    expect(doc.mock.calls.map(([t]) => t)).toEqual(expect.arrayContaining(['pointerup', 'pointercancel', 'visibilitychange']));
  });
});

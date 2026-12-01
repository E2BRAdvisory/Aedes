import { describe, expect, it, vi } from 'vitest';

import { DisplayNameMaxLen } from '../core/signaling/protocol.gen';
import { buildWidgetPageView, loadWidgetPageView, widgetJoinPath } from './widgetPage';

describe('buildWidgetPageView', () => {
  it('the look comes from brand.widget, the room and the join options from the address', () => {
    const view = buildWidgetPageView({ room_id: 'support', title: 'Help desk', theme: 'light' }, '?name=Ada&audio=false&aedes_widget=1&title=Injected&theme=dark');
    expect(view.room).toBe('support');
    expect(view.config).toMatchObject({ title: 'Help desk', theme: 'light', room: 'support' });
    expect(view.join).toEqual({ name: 'Ada', audio: false });
    expect(view.popup).toBe(true);
  });

  it('the address may name another room (the server only reports the brand room as active); an invalid one is no room', () => {
    expect(buildWidgetPageView({ room_id: 'support' }, '?room=other').room).toBe('other');
    expect(buildWidgetPageView({ room_id: 'support' }, '?room=api').room).toBeNull();
    expect(buildWidgetPageView({}, '').room).toBeNull();
  });

  it('the status is asked only for the room that brand.widget.room_id names', () => {
    expect(buildWidgetPageView({ room_id: 'support' }, '').statusRoom).toBe('support');
    expect(buildWidgetPageView({ room_id: 'support' }, '?room=support').statusRoom).toBe('support');
    expect(buildWidgetPageView({ room_id: 'support' }, '?room=other').statusRoom).toBeNull();
    expect(buildWidgetPageView({}, '?room=other').statusRoom).toBeNull();
    expect(buildWidgetPageView({ room_id: 'api' }, '').statusRoom).toBeNull();
  });

  it('popup only for aedes_widget=1 (or another true spelling)', () => {
    expect(buildWidgetPageView({}, '').popup).toBe(false);
    expect(buildWidgetPageView({}, '?aedes_widget=0').popup).toBe(false);
    expect(buildWidgetPageView({}, '?aedes_widget=true').popup).toBe(true);
  });

  it('an invalid join option in the address is dropped', () => {
    expect(buildWidgetPageView({ room_id: 'support' }, '?avatar=javascript:alert(1)&duration=soon&token=bad token').join).toEqual({});
  });
});

describe('widgetJoinPath', () => {
  it('leads to the join page of the room, keeps the options of the address and adds the typed name', () => {
    const view = buildWidgetPageView({ room_id: 'support' }, '?audio=false&aedes_widget=1');
    expect(widgetJoinPath(view, ' Ada & Co ')).toBe('/join/support?name=Ada+%26+Co&audio=false&aedes_widget=1');
    expect(widgetJoinPath(view, '')).toBe('/join/support?audio=false&aedes_widget=1');
  });

  it('the typed name is cleaned like any other', () => {
    const view = buildWidgetPageView({ room_id: 'support' }, '');
    const path = widgetJoinPath(view, 'x'.repeat(200)) ?? '';
    expect(new URLSearchParams(path.split('?')[1]).get('name')).toHaveLength(DisplayNameMaxLen);
  });

  it('is null without a room, and is always an internal path', () => {
    expect(widgetJoinPath(buildWidgetPageView({}, ''), 'Ada')).toBeNull();
    const path = widgetJoinPath(buildWidgetPageView({ room_id: 'support' }, ''), '//evil.example');
    expect(path?.startsWith('/join/support')).toBe(true);
  });
});

describe('loadWidgetPageView', () => {
  it('reads /brand of this server and never rejects', async () => {
    const ok = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ message: { widget: { room_id: 'support' } } }))));
    await expect(loadWidgetPageView('?name=Ada', ok as unknown as typeof fetch)).resolves.toMatchObject({ room: 'support', join: { name: 'Ada' } });
    expect(ok).toHaveBeenCalledWith('/brand', expect.objectContaining({ credentials: 'same-origin' }));
    const down = vi.fn(() => Promise.reject(new TypeError('offline')));
    await expect(loadWidgetPageView('', down as unknown as typeof fetch)).resolves.toMatchObject({ room: null });
  });
});

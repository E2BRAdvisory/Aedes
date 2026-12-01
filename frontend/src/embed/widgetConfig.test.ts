import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_WIDGET_CONFIG,
  canonicalKey,
  fetchWidgetSection,
  parseJoinInput,
  parseWidgetInput,
  resolveWidgetConfig,
  widgetSectionOf,
} from './widgetConfig';

describe('canonicalKey', () => {
  it('maps camelCase, kebab-case and upper case to snake_case', () => {
    expect(['onlineText', 'online-text', 'ONLINE_TEXT', 'online_text'].map(canonicalKey)).toEqual(['online_text', 'online_text', 'online_text', 'online_text']);
  });
});

describe('parseWidgetInput', () => {
  it('reads the look and the behaviour from the three spellings', () => {
    const input = parseWidgetInput({ theme: 'AUTO', state: 'normal', position: 'top-left', 'show-popup': 'no', checkOnlineStatus: true, statusInterval: '45', width: '500', height: 2000 });
    expect(input).toEqual({ theme: 'auto', state: 'normal', position: 'top-left', showPopup: false, checkStatus: true, statusIntervalMs: 45_000, width: 500, height: 900 });
  });

  it('a typo or an unknown value is dropped, never an error', () => {
    expect(parseWidgetInput({ theme: 'neon', state: 'huge', position: 'middle', draggable: 'maybe', width: 'wide', status_interval: '0x10', nothing: 1 })).toEqual({});
    expect(parseWidgetInput('text')).toEqual({});
    expect(parseWidgetInput(null)).toEqual({});
    expect(parseWidgetInput(['a'])).toEqual({});
  });

  it('room and room_id are the same key; the value is checked where it is used', () => {
    expect(parseWidgetInput({ room_id: ' support ' })).toEqual({ room: 'support' });
    expect(parseWidgetInput({ room: 'support' })).toEqual({ room: 'support' });
    expect(parseWidgetInput({ room: '  ' })).toEqual({});
  });

  it('the buttons object sets the three flags', () => {
    expect(parseWidgetInput({ buttons: { minimize: false, close: 'false', popup: true } })).toEqual({ showMinimize: false, showClose: false, showPopup: true });
  });

  it('texts are cleaned and cut', () => {
    const input = parseWidgetInput({ title: '  Help <b>desk</b>  ', subtitle: 'x'.repeat(500), button_label: '' });
    expect(input.title).toBe('Help <b>desk</b>'); // kept as text: it is rendered with textContent
    expect(input.subtitle).toHaveLength(160);
    expect(input).not.toHaveProperty('buttonLabel');
  });

  it('experts: https images only, paired with the names, at most four', () => {
    const input = parseWidgetInput({
      expert_images: 'https://a.example/1.png, http://a.example/2.png, javascript:alert(1), https://a.example/3.png,https://a.example/4.png,https://a.example/5.png,https://a.example/6.png',
      expert_names: 'Ada, Bob, Cy, Dee',
    });
    expect(input.experts).toEqual([
      { image: 'https://a.example/1.png', name: 'Ada' },
      { image: 'https://a.example/3.png', name: 'Dee' },
      { image: 'https://a.example/4.png', name: '' },
      { image: 'https://a.example/5.png', name: '' },
    ]);
    expect(parseWidgetInput({ experts: [{ image: 'https://a.example/x.png', name: 'Eve' }, { image: 'data:image/png;base64,AAAA' }] }).experts).toEqual([
      { image: 'https://a.example/x.png', name: 'Eve' },
    ]);
  });
});

describe('resolveWidgetConfig', () => {
  it('the defaults: minimized, bottom-right, draggable, status off, 30 s', () => {
    const c = resolveWidgetConfig();
    expect(c).toMatchObject({ enabled: true, state: 'minimized', position: 'bottom-right', draggable: true, checkStatus: false, statusIntervalMs: 30_000, popup: false, room: null });
    expect(c).not.toBe(DEFAULT_WIDGET_CONFIG); // a copy: a caller cannot change the defaults
    resolveWidgetConfig({ experts: [{ image: 'https://a.example/x', name: '' }] }).experts.push({ image: 'x', name: 'y' });
    expect(DEFAULT_WIDGET_CONFIG.experts).toEqual([]);
  });

  it('the last input wins key by key: the embedder over brand over defaults', () => {
    const brand = parseWidgetInput({ theme: 'light', position: 'top-right', title: 'Brand title', room_id: 'support' });
    const page = parseWidgetInput({ theme: 'dark', draggable: false });
    const c = resolveWidgetConfig(brand, page);
    expect(c).toMatchObject({ theme: 'dark', position: 'top-right', title: 'Brand title', room: 'support', draggable: false });
  });

  it('join options merge key by key too', () => {
    const c = resolveWidgetConfig({ join: { name: 'A', audio: true } }, { join: { audio: false } });
    expect(c.join).toEqual({ name: 'A', audio: false });
  });
});

describe('join options of the embedder', () => {
  it('are validated like any join parameter, in any spelling', () => {
    expect(parseJoinInput({ name: 'Ada', audio: 'false', token: 'bad token', DURATION: '10:00' })).toEqual({ name: 'Ada', audio: false, duration: '10:00' });
    expect(parseJoinInput(7)).toEqual({});
  });
});

describe('/brand', () => {
  it('takes the widget section of {message: brand}; anything else is empty', () => {
    expect(widgetSectionOf({ message: { widget: { room_id: 'support' } } })).toEqual({ room_id: 'support' });
    expect(widgetSectionOf({ message: false })).toEqual({});
    expect(widgetSectionOf({ message: { widget: 'x' } })).toEqual({});
    expect(widgetSectionOf(null)).toEqual({});
  });

  it('fetchWidgetSection never rejects', async () => {
    const ok = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ message: { widget: { theme: 'light' } } }))));
    await expect(fetchWidgetSection('https://m.example', ok as unknown as typeof fetch)).resolves.toEqual({ theme: 'light' });
    expect(ok).toHaveBeenCalledWith('https://m.example/brand', expect.objectContaining({ credentials: 'omit' }));
    await expect(fetchWidgetSection('', vi.fn(() => Promise.reject(new TypeError('cors'))) as unknown as typeof fetch)).resolves.toEqual({});
    await expect(fetchWidgetSection('', vi.fn(() => Promise.resolve(new Response('x', { status: 500 }))) as unknown as typeof fetch)).resolves.toEqual({});
    await expect(fetchWidgetSection('', vi.fn(() => Promise.resolve(new Response('<html>'))) as unknown as typeof fetch)).resolves.toEqual({});
  });
});

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEventBus, type EventBus } from '../core/events/EventBus';
import { initI18n, resetI18n } from '../i18n';
import { bindStores } from './bindings';
import { uiStore } from './uiStore';

let bus: EventBus;
let unbind: () => void;

const toasts = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../public/lang/en/toasts.json'), 'utf8')) as Record<string, string>;

beforeEach(async () => {
  await initI18n({ supported: ['en'], storage: null, search: '', languages: [], root: null, loader: (_l, ns) => Promise.resolve(ns === 'toasts' ? toasts : {}) });
  uiStore.getState().resetRoom();
  bus = createEventBus();
  unbind = bindStores(bus);
});
afterEach(() => {
  unbind();
  resetI18n();
});

describe('media.notice binding (P4-T15)', () => {
  it('turns a media notice into a toast of the same level with the translated text', () => {
    bus.emit('media.notice', { level: 'warn', code: 'media.screen_denied', source: 'screen', message: 'engine text' });
    const [toast] = uiStore.getState().toasts;
    expect(toast).toMatchObject({ kind: 'warn', message: 'Screen sharing was cancelled or not allowed.' });
  });

  it('falls back to the engine message when the code has no translation, and stops after unbind', () => {
    bus.emit('media.notice', { level: 'error', code: 'media.brand_new', source: 'video', message: 'engine text' });
    expect(uiStore.getState().toasts.map((t) => [t.kind, t.message])).toEqual([['error', 'engine text']]);
    unbind();
    bus.emit('media.notice', { level: 'info', code: 'media.busy', source: 'audio', message: 'x' });
    expect(uiStore.getState().toasts).toHaveLength(1);
  });
});

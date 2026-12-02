import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { AI_BYOK_STORAGE_KEY, aiStore } from '../../store/aiStore';
import { AISettingsModal } from './AISettingsModal';
import { currentKey } from './keyDraft';
import { cleanupAI, jsonResponse, resetAI, bodyText } from './testing';

beforeEach(() => {
  localStorage.clear();
  resetAI();
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  localStorage.clear();
});

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
const stub = (routes: Record<string, Route> = {}) => {
  const fn = vi.fn((url: string, init: RequestInit) => {
    for (const [prefix, route] of Object.entries(routes)) if (url.startsWith(prefix)) return Promise.resolve(route(url, init));
    if (url.endsWith('/models')) return Promise.resolve(jsonResponse({ provider: 'x', source: 'static', stale: false, models: [{ id: 'qwen' }, { id: 'llama' }] }));
    return Promise.resolve(jsonResponse({}, { status: 404 }));
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

const open = (onClose = vi.fn()) => {
  render(<AISettingsModal onClose={onClose} />);
  return onClose;
};
const customTab = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
  await user.click(screen.getByRole('tab', { name: 'Custom endpoint' }));
};

describe('AISettingsModal: shell and keyboard', () => {
  it('is a named modal dialog with the two tabs; the Custom endpoint tab exists only when the operator allows BYOK', () => {
    stub();
    open();
    expect(screen.getByRole('dialog', { name: 'Assistant settings' }).getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Server providers' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Custom endpoint' })).toBeTruthy();
    cleanup();
    aiStore.getState().setConfig({ byokPolicy: { enabled: false, allowHttp: false, allowedBaseUrlPatterns: [] } });
    open();
    expect(screen.queryByRole('tab', { name: 'Custom endpoint' })).toBeNull();
  });

  it('the tabs follow the keyboard pattern: arrows and Home/End move and select, one tab stop', async () => {
    stub();
    const user = userEvent.setup();
    open();
    const server = screen.getByRole('tab', { name: 'Server providers' });
    server.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Custom endpoint' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel')).toBeTruthy();
    await user.keyboard('{Home}');
    expect(server.getAttribute('aria-selected')).toBe('true');
  });

  it('Escape closes a dialog with nothing changed; with unsaved changes it asks first and keeps them if you keep editing', async () => {
    stub();
    const user = userEvent.setup();
    const onClose = open();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    cleanup();
    const again = open(vi.fn());
    await user.click(screen.getByRole('radio', { name: /Cloud/ }));
    await user.keyboard('{Escape}');
    expect(again).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog', { name: 'Discard the changes?' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Cloud/ }).checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(again).toHaveBeenCalledTimes(1);
    expect(aiStore.getState().selected.providerId).toBeNull(); // nothing reached the store
  });
});

describe('AISettingsModal: server providers', () => {
  it('lists the providers with what the server holds and never a key; choosing one picks its default model; Save writes the choice', async () => {
    stub();
    const user = userEvent.setup();
    const onClose = open();
    expect(screen.getByText('Key managed by the server')).toBeTruthy();
    expect(screen.getByText('No key needed')).toBeTruthy();
    expect(screen.getAllByText('chat').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('radio', { name: /Cloud/ }));
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Model' }).value).toBe('big');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(aiStore.getState().selected).toEqual({ providerId: 'cloud', model: 'big' });
    expect(aiStore.getState().source).toBe('server');
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the discovered models of the chosen provider with their source badge', async () => {
    stub({ '/api/v1/ai/providers/local/models': () => jsonResponse({ provider: 'local', source: 'upstream', stale: true, models: [{ id: 'qwen' }, { id: 'phi' }] }) });
    open();
    await waitFor(() => { expect(screen.getByText(/discovered/)).toBeTruthy(); });
    expect(screen.getByText(/cached/)).toBeTruthy();
    expect(document.querySelectorAll('datalist option')).toHaveLength(2);
  });

  it('is a skeleton while the configuration loads, the empty state with no providers, and a retry on a failed load', () => {
    stub();
    aiStore.getState().setConfig({ loadState: 'loading' });
    open();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    cleanup();
    aiStore.setState({ providers: [] });
    aiStore.getState().setConfig({ loadState: 'ready' });
    open();
    expect(screen.getByText('No AI providers configured')).toBeTruthy();
    cleanup();
    aiStore.getState().setConfig({ loadState: 'error', errorCode: 'internal' });
    stub({ '/api/v1/ai/providers': () => jsonResponse({}, { status: 500 }) });
    open();
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('says so when AI is off on the server and offers no Save', () => {
    stub();
    aiStore.getState().setConfig({ enabled: false });
    open();
    expect(screen.getByText('AI features are disabled on this server')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  });
});

describe('AISettingsModal: generation parameters and instructions', () => {
  it('a slider and its number twin edit the same value, the slider speaks in words, and Save keeps it', async () => {
    stub();
    const user = userEvent.setup();
    open();
    const slider = screen.getAllByRole('slider', { name: 'Temperature' })[0] as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '0.2' } });
    expect(slider.getAttribute('aria-valuetext')).toBe('Temperature 0.2, precise');
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Temperature' }).value).toBe('0.2');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Max tokens' }), { target: { value: '300' } });
    await user.type(screen.getByRole('textbox', { name: 'Meeting instructions' }), 'Answer in Italian');
    expect(screen.getByText('17/1000')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(aiStore.getState().params).toMatchObject({ temperature: 0.2, maxTokens: 300 });
    expect(aiStore.getState().meetingInstructions).toBe('Answer in Italian');
  });
});

describe('AISettingsModal: custom endpoint', () => {
  it('a preset fills the URL and shows its hint; an unfilled <host> or a bad address says what is wrong', async () => {
    stub();
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.click(screen.getByRole('radio', { name: 'OpenRouter' }));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Base URL' }).value).toBe('https://openrouter.ai/api/v1');
    expect(screen.getByText('Model ids look like vendor/model.')).toBeTruthy();
    expect(screen.getByText(/The Aedes server connects to this address/)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'LiteLLM' }));
    expect(screen.getByText('Replace <host> with the address of your server')).toBeTruthy();
    const url = screen.getByRole('textbox', { name: 'Base URL' });
    await user.clear(url);
    await user.type(url, 'http://ollama.lan/v1');
    expect(screen.getByText('The address must start with https://')).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    await user.clear(url);
    await user.type(url, 'https://u:p@x.test');
    expect(screen.getByText('The address cannot contain a user name or a password')).toBeTruthy();
  });

  it('the key is a password field with a reveal toggle, no autocomplete, and a note of where it goes', async () => {
    stub();
    const user = userEvent.setup();
    open();
    await customTab(user);
    const key = screen.getByLabelText<HTMLInputElement>('API key');
    expect(key.type).toBe('password');
    expect(key.getAttribute('autocomplete')).toBe('off');
    expect(key.getAttribute('spellcheck')).toBe('false');
    const reveal = screen.getByRole('button', { name: 'Show' });
    expect(reveal.getAttribute('aria-pressed')).toBe('false');
    await user.click(reveal);
    expect(key.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/forwarded to the endpoint you entered/)).toBeTruthy();
  });

  it('the tester sends the typed endpoint and key (header only) and shows latency, count and the models', async () => {
    const fn = stub({ '/api/v1/ai/test': () => jsonResponse({ ok: true, latency_ms: 182, models: ['gpt-a', 'gpt-b'] }) });
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://llm.test/v1');
    await user.type(screen.getByLabelText('API key'), 'sk-typed-1234567890');
    await user.click(screen.getByRole('button', { name: 'Test connection & fetch models' }));
    await waitFor(() => { expect(screen.getByText('Connected')).toBeTruthy(); });
    expect(screen.getByText('182 ms')).toBeTruthy();
    expect(screen.getByText('2 models')).toBeTruthy();
    const call = fn.mock.calls.find(([u]) => u === '/api/v1/ai/test');
    expect((call?.[1].headers as Headers).get('X-Aedes-BYOK-Key')).toBe('sk-typed-1234567890');
    expect((call?.[1].headers as Headers).get('X-Aedes-BYOK-Base-URL')).toBe('https://llm.test/v1');
    expect(bodyText(call?.[1])).not.toContain('sk-typed');
    expect(JSON.stringify(aiStore.getState())).not.toContain('sk-typed');
    expect(document.querySelectorAll('datalist option')).toHaveLength(2);
  });

  it('a blocked address shows the private-network sentence; the tester is disabled until the URL is valid and is busy while it runs', async () => {
    let release: () => void = () => undefined;
    const fetchFn = vi.fn((url: string) => (url === '/api/v1/ai/test'
      ? new Promise<Response>((resolve) => { release = () => { resolve(jsonResponse({ code: 'ai.byok_url_rejected', details: { reason: 'private_address' } }, { status: 400 })); }; })
      : Promise.resolve(jsonResponse({ models: [] }))));
    vi.stubGlobal('fetch', fetchFn);
    const user = userEvent.setup();
    open();
    await customTab(user);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Test connection & fetch models' });
    expect(button.disabled).toBe(true);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://169.254.169.254/v1');
    await user.click(button);
    const busy = screen.getByRole('button', { name: 'Testing…' });
    expect(busy.getAttribute('aria-busy')).toBe('true');
    await user.click(busy); // a click while it runs does nothing: one request only
    release();
    await waitFor(() => { expect(screen.getByText('This address is on a private network and is blocked by the server')).toBeTruthy(); });
    expect(fetchFn.mock.calls.filter(([u]) => u === '/api/v1/ai/test')).toHaveLength(1);
  });

  it.each([
    ['https://169.254.169.254/v1', { reason: 'ip_literal' }, 'This address is on a private network and is blocked by the server'],
    ['https://10.0.0.5/v1', { reason: 'ip_literal' }, 'This address is on a private network and is blocked by the server'],
    ['https://localhost/v1', undefined, 'This address is on a private network and is blocked by the server'],
    ['https://8.8.8.8/v1', { reason: 'ip_literal' }, null],
    ['https://llm.example.com/v1', undefined, null],
  ])('the server refusal of %s (details %j) reads %j', async (url, details, sentence) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((u: string) => Promise.resolve(u === '/api/v1/ai/test' ? jsonResponse({ code: 'ai.byok_url_rejected', ...(details === undefined ? {} : { details }) }, { status: 400 }) : jsonResponse({ models: [] }))),
    );
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), url);
    await user.click(screen.getByRole('button', { name: 'Test connection & fetch models' }));
    await waitFor(() => { expect(document.querySelector('.ae-ai__status[data-tone="error"]')).not.toBeNull(); });
    const shown = document.querySelector('.ae-ai__status[data-tone="error"]')?.textContent ?? '';
    if (sentence === null) expect(shown).not.toContain('private network');
    else expect(shown).toContain(sentence);
  });

  const fill = async (user: ReturnType<typeof userEvent.setup>, key = 'sk-typed-1234567890'): Promise<void> => {
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://llm.test/v1');
    await user.type(screen.getByLabelText('API key'), key);
    await user.type(screen.getByRole('combobox', { name: 'Model' }), 'my-model');
  };

  it('Save needs a model; without "Remember" the key is not in localStorage, with it the key is stored under aedes.ai.byok.v1', async () => {
    stub();
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://llm.test/v1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose or type the model of the endpoint');
    cleanup();

    const onClose = open();
    await fill(await Promise.resolve(user));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onClose).toHaveBeenCalled();
    expect(aiStore.getState()).toMatchObject({ source: 'custom', byok: { baseUrl: 'https://llm.test/v1', model: 'my-model' }, hasByokKey: true, byokKeyHint: 'sk-… (19)', byokRemembered: false });
    expect(aiStore.getByokKey()).toBe('sk-typed-1234567890');
    expect(localStorage.getItem(AI_BYOK_STORAGE_KEY)).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('sk-typed');

    cleanup();
    open();
    await customTab(user);
    expect(screen.getByText(/A key is saved \(sk-… \(19\)\)/)).toBeTruthy();
    await user.click(screen.getByRole('switch', { name: 'Remember on this device' }));
    expect(screen.getByRole('note').textContent).toContain('Stored unencrypted in this browser');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(localStorage.getItem(AI_BYOK_STORAGE_KEY)).toContain('sk-typed-1234567890');
    expect(aiStore.getState().byokRemembered).toBe(true);
  });

  it('"Forget key and endpoint" clears memory and storage and returns to the server providers', async () => {
    stub();
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.7 });
    aiStore.getState().setByokKey('sk-typed-1234567890', true);
    aiStore.getState().setSource('custom');
    const user = userEvent.setup();
    open();
    expect(screen.getByRole('tab', { name: 'Custom endpoint' }).getAttribute('aria-selected')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Forget key and endpoint' }));
    expect(aiStore.getByokKey()).toBeNull();
    expect(localStorage.getItem(AI_BYOK_STORAGE_KEY)).toBeNull();
    expect(aiStore.getState()).toMatchObject({ byok: null, source: 'server' });
    expect(screen.getByRole('tab', { name: 'Server providers' }).getAttribute('aria-selected')).toBe('true');
  });

  it('inside an iframe the "Remember" option is not offered', async () => {
    stub();
    Object.defineProperty(window, 'top', { value: {}, configurable: true });
    try {
      const user = userEvent.setup();
      open();
      await customTab(user);
      expect(screen.queryByRole('switch', { name: 'Remember on this device' })).toBeNull();
    } finally {
      Object.defineProperty(window, 'top', { value: window, configurable: true });
    }
  });

  it('the Remember switch is off and explained for a plain http address, and the key is not stored', async () => {
    stub();
    aiStore.getState().setConfig({ byokPolicy: { enabled: true, allowHttp: true, allowedBaseUrlPatterns: [] } });
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'http://ollama.lan:11434/v1');
    await user.type(screen.getByLabelText('API key'), 'sk-typed-1234567890');
    await user.type(screen.getByRole('combobox', { name: 'Model' }), 'llama3');
    const sw = screen.getByRole<HTMLButtonElement>('switch', { name: 'Remember on this device' });
    expect(sw.disabled).toBe(true);
    expect(screen.getByText(/never remembered/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(aiStore.getState()).toMatchObject({ byokRemembered: false, hasByokKey: true });
    expect(localStorage.getItem(AI_BYOK_STORAGE_KEY)).toBeNull();
  });

  it('the typed key is not a prop: the tester reads it at the click, and a closed dialog leaves none behind', async () => {
    const fn = stub({ '/api/v1/ai/test': () => jsonResponse({ ok: true, latency_ms: 1, models: [] }) });
    const user = userEvent.setup();
    const { unmount } = render(<AISettingsModal onClose={vi.fn()} />);
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://llm.test/v1');
    await user.type(screen.getByLabelText('API key'), 'sk-typed-1234567890');
    await user.click(screen.getByRole('button', { name: 'Test connection & fetch models' }));
    await waitFor(() => { expect(screen.getByText('Connected')).toBeTruthy(); });
    const call = fn.mock.calls.find(([u]) => u === '/api/v1/ai/test');
    expect((call?.[1].headers as Headers).get('X-Aedes-BYOK-Key')).toBe('sk-typed-1234567890');
    unmount();
    expect(currentKey()).toBeNull();
  });

  it('plain http is accepted only when the operator allows it', async () => {
    stub();
    aiStore.getState().setConfig({ byokPolicy: { enabled: true, allowHttp: true, allowedBaseUrlPatterns: [] } });
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'http://ollama.lan:11434/v1');
    expect(screen.queryByText(/must start with/)).toBeNull();
    await user.type(screen.getByRole('combobox', { name: 'Model' }), 'llama3');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(aiStore.getState().byok?.baseUrl).toBe('http://ollama.lan:11434/v1');
  });

  it('warns, without blocking, when the operator limits the endpoints and this one is not listed', async () => {
    stub();
    aiStore.getState().setConfig({ byokPolicy: { enabled: true, allowHttp: false, allowedBaseUrlPatterns: ['https://api.openai.com/v1'] } });
    const user = userEvent.setup();
    open();
    await customTab(user);
    await user.type(screen.getByRole('textbox', { name: 'Base URL' }), 'https://llm.test/v1');
    expect(screen.getByText(/limits which endpoints can be used: this one may be refused/)).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Test connection & fetch models' })).toHaveProperty('disabled', false);
  });
});

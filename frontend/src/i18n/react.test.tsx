import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { getI18n, initI18n, resetI18n, type NamespaceLoader } from './index';
import { useI18n } from './react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loader: NamespaceLoader = (language, namespace) => {
  const bundles: Record<string, Record<string, Record<string, string>>> = {
    it: { labels: { 'Join room': 'Entra nella stanza' }, tooltips: { 'Raise hand': 'Alza la mano' } },
  };
  return Promise.resolve(bundles[language]?.[namespace] ?? {});
};

function Probe() {
  const { t, language, dir } = useI18n();
  return (
    <p data-lang={language} data-dir={dir} title={t('Raise hand', { ns: 'tooltips' })}>
      {t('Join room')}
    </p>
  );
}

describe('useI18n', () => {
  afterEach(() => {
    resetI18n();
    document.body.replaceChildren();
  });

  it('renders the English source first, then re-renders when a lazy namespace and a language change arrive', async () => {
    await initI18n({ supported: ['en', 'it', 'ar'], storage: null, search: '', languages: [], root: document.createElement('html'), loader });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });
    const p = () => host.querySelector('p');
    expect(p()?.textContent).toBe('Join room');
    expect(p()?.getAttribute('data-dir')).toBe('ltr');

    await act(async () => {
      await getI18n()?.changeLanguage('it');
    });
    expect(p()?.textContent).toBe('Entra nella stanza');
    expect(p()?.getAttribute('data-lang')).toBe('it');
    expect(p()?.getAttribute('title')).toBe('Alza la mano');

    await act(async () => {
      await getI18n()?.changeLanguage('ar');
    });
    expect(p()?.getAttribute('data-dir')).toBe('rtl');

    act(() => {
      root.unmount();
    });
  });

  it('works without an initialised instance (English source)', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    act(() => {
      root.render(<Probe />);
    });
    expect(host.querySelector('p')?.textContent).toBe('Join room');
    act(() => {
      root.unmount();
    });
  });
});

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from './App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('App', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('renders the application shell with an accessible landmark and title', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    act(() => {
      root.render(<App />);
    });

    const main = host.querySelector('main');
    expect(main).not.toBeNull();
    expect(main?.getAttribute('aria-labelledby')).toBe('aedes-title');
    expect(host.querySelector('#aedes-title')?.textContent).toBe('Aedes');

    act(() => {
      root.unmount();
    });
    expect(host.childElementCount).toBe(0);
  });
});

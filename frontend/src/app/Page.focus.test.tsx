import { cleanup, render, screen } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { Page } from './Page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(cleanup);

function Focusing() {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return <input ref={input} aria-label="field" />;
}

describe('Page: focus on mount', () => {
  it('lands on the heading by default', () => {
    render(
      <Page title="Join the room">
        <input aria-label="field" />
      </Page>,
    );
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Join the room' }));
  });

  it('leaves the focus on a field that a child took in its own effect (child effects run before the page one)', () => {
    render(
      <Page title="Join the room">
        <Focusing />
      </Page>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('field'));
  });
});

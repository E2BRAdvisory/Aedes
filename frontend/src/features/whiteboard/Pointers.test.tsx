import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Pointers } from './Pointers';
import { FakeWhiteboardApi } from './testing';

afterEach(cleanup);

describe('remote pointers', () => {
  it('draws one marker per peer at its board position scaled to the display, with the name as text', () => {
    const api = new FakeWhiteboardApi();
    const { container } = render(<Pointers api={api} scale={0.5} />);
    expect(container.querySelectorAll('.ae-wb__pointer')).toHaveLength(0);
    act(() => {
      api.setPointers([{ peerId: 'p1', name: 'Bea', x: 200, y: 100 }, { peerId: 'p2', name: '', x: 10, y: 10 }]);
    });
    const markers = container.querySelectorAll<HTMLElement>('.ae-wb__pointer');
    expect(markers).toHaveLength(2);
    expect(markers[0]?.style.getPropertyValue('--ae-wb-x')).toBe('100px');
    expect(markers[0]?.style.getPropertyValue('--ae-wb-y')).toBe('50px');
    expect(markers[0]?.textContent).toBe('Bea');
    expect(markers[1]?.querySelector('.ae-wb__pointer-name')).toBeNull();
  });

  it('a name is rendered as text, never as markup; non-finite coordinates fall back to the origin', () => {
    const api = new FakeWhiteboardApi();
    const { container } = render(<Pointers api={api} scale={1} />);
    act(() => {
      api.setPointers([{ peerId: 'p', name: '<img src=x onerror=alert(1)>', x: Number.NaN, y: Number.POSITIVE_INFINITY }]);
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.ae-wb__pointer-name')?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(container.querySelector<HTMLElement>('.ae-wb__pointer')?.style.getPropertyValue('--ae-wb-x')).toBe('0px');
  });

  it('a pointer that the model drops disappears; the subscription ends at unmount', () => {
    const api = new FakeWhiteboardApi();
    const { container, unmount } = render(<Pointers api={api} scale={1} />);
    act(() => {
      api.setPointers([{ peerId: 'p', name: 'x', x: 1, y: 1 }]);
    });
    act(() => {
      api.setPointers([]);
    });
    expect(container.querySelectorAll('.ae-wb__pointer')).toHaveLength(0);
    unmount();
    expect(() => {
      api.setPointers([{ peerId: 'q', name: 'y', x: 1, y: 1 }]);
    }).not.toThrow();
  });
});

import { describe, expect, it } from 'vitest';

import { canControlWhiteboard, closeWhiteboardForAll, openWhiteboardForAll } from './actions';
import { FakeWhiteboardApi } from './testing';

describe('open and close for everybody', () => {
  it('open and close are wb.action requests of the board model; the board shows when the hub announces them', async () => {
    const api = new FakeWhiteboardApi();
    expect(await openWhiteboardForAll(api)).toMatchObject({ ok: true });
    expect(await closeWhiteboardForAll(api)).toMatchObject({ ok: true });
    expect(api.calls.actions).toEqual([{ action: 'open' }, { action: 'close' }]);
  });

  it('only hosts and presenters are offered the control (the hub decides, this decides what to show)', () => {
    expect(canControlWhiteboard('host')).toBe(true);
    expect(canControlWhiteboard('presenter')).toBe(true);
    expect(canControlWhiteboard('guest')).toBe(false);
    expect(canControlWhiteboard(null)).toBe(false);
    expect(canControlWhiteboard(undefined)).toBe(false);
  });
});

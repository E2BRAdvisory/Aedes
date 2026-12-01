import { getWhiteboard, type WbResult, type WhiteboardApi } from '../../app/services';

/** Hosts and presenters may open, close, lock and clear the board (02 section 5.10: `wb.action` is presenter-level). The hub decides; this only decides what to offer. */
export const canControlWhiteboard = (role: string | null | undefined): boolean => role === 'host' || role === 'presenter';

/** Opens the board for everyone (the dock's menu calls it). The board shows when the hub's `wb.action open` comes back. */
export function openWhiteboardForAll(api: WhiteboardApi = getWhiteboard()): Promise<WbResult> {
  return api.action({ action: 'open' });
}

export function closeWhiteboardForAll(api: WhiteboardApi = getWhiteboard()): Promise<WbResult> {
  return api.action({ action: 'close' });
}

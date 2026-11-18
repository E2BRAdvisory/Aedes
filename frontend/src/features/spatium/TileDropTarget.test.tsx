import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setFileTransfer, type FileTransferCommands } from '../../app/services';
import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';
import { TileDropTarget } from './TileDropTarget';

const file = new File(['hello'], 'hello.txt');
const files = { dataTransfer: { types: ['Files'], files: [file] } };

function grid(onDropFiles?: (peerId: string, files: File[]) => void) {
  return render(
    <TileDropTarget {...(onDropFiles !== undefined ? { onDropFiles } : {})}>
      <div className="sp-grid">
        <div className="sp-tile" data-sp-tile="" data-tile-id="me:cam" data-testid="mine">
          <span data-testid="mine-inner">me</span>
        </div>
        <div className="sp-tile" data-sp-tile="" data-tile-id="p1:cam" data-testid="ada">
          <span data-testid="ada-inner">ada</span>
        </div>
        <div className="sp-tile" data-sp-tile="" data-tile-id="p2:screen" data-testid="bob-screen">
          bob
        </div>
      </div>
      <div data-testid="gap" />
    </TileDropTarget>,
  );
}

beforeEach(() => {
  roomStore.setState({ selfPeerId: 'me' });
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' }), peerInfo('p2', { displayName: 'Bob' })]);
  uiStore.getState().closeTabularium();
});
afterEach(() => {
  cleanup();
  setFileTransfer(null);
  resetI18n();
});

describe('TileDropTarget', () => {
  it('offers dropped files to that peer only and opens the Files tab', () => {
    const send = vi.fn(() => ({ started: 1, refused: [] }));
    setFileTransfer({ send } as unknown as FileTransferCommands);
    const { getByTestId } = grid();
    fireEvent.drop(getByTestId('ada-inner'), files);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith([file], 'p1');
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'files' });
  });

  it('works on a screen tile of a peer too', () => {
    const onDrop = vi.fn();
    const { getByTestId } = grid(onDrop);
    fireEvent.drop(getByTestId('bob-screen'), files);
    expect(onDrop).toHaveBeenCalledWith('p2', [file]);
  });

  it('ignores drops on your own tile and beside the tiles, but still keeps the browser from opening the file', () => {
    const onDrop = vi.fn();
    const { getByTestId } = grid(onDrop);
    fireEvent.drop(getByTestId('mine-inner'), files);
    const gap = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    gap.dataTransfer = files.dataTransfer;
    act(() => {
      getByTestId('gap').dispatchEvent(gap);
    });
    expect(onDrop).not.toHaveBeenCalled();
    expect(gap.defaultPrevented).toBe(true);
  });

  it('marks the tile under the drag and clears the mark on leave and drop, one tile at a time', () => {
    const { getByTestId } = grid(vi.fn());
    const ada = getByTestId('ada');
    fireEvent.dragEnter(getByTestId('ada-inner'), files);
    expect(ada.hasAttribute('data-drop-target')).toBe(true);
    fireEvent.dragOver(getByTestId('bob-screen'), files);
    expect(ada.hasAttribute('data-drop-target')).toBe(false);
    expect(getByTestId('bob-screen').hasAttribute('data-drop-target')).toBe(true);
    fireEvent.dragLeave(getByTestId('bob-screen'), { ...files, relatedTarget: getByTestId('gap') });
    expect(getByTestId('bob-screen').hasAttribute('data-drop-target')).toBe(false);
    fireEvent.dragEnter(ada, files);
    fireEvent.drop(ada, files);
    expect(ada.hasAttribute('data-drop-target')).toBe(false);
    // your own tile is never marked
    fireEvent.dragOver(getByTestId('mine'), files);
    expect(getByTestId('mine').hasAttribute('data-drop-target')).toBe(false);
  });

  it('does not react to drags without files and adds no element to the grid layout', () => {
    const onDrop = vi.fn();
    const { getByTestId, container } = grid(onDrop);
    fireEvent.dragEnter(getByTestId('ada'), { dataTransfer: { types: ['text/plain'], files: [] } });
    fireEvent.drop(getByTestId('ada'), { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(onDrop).not.toHaveBeenCalled();
    expect(getByTestId('ada').hasAttribute('data-drop-target')).toBe(false);
    expect(container.querySelector('.sp-drop-root')?.children[0]?.className).toBe('sp-grid');
  });
});

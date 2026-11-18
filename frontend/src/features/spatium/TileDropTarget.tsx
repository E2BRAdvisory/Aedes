import { useRef, type DragEvent, type ReactNode } from 'react';

import { getFileTransfer } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { announce } from '../../ui/announcer';
import { filesFromDataTransfer, hasFiles } from '../tabularium/files/dataTransfer';
import { parseTileId } from './layout';
import './TileDropTarget.css';

export interface TileDropTargetProps {
  children: ReactNode;
  /** Receives the files dropped on the tile of `peerId`. Default: offers them to that peer only, opens the Files tab and announces. */
  onDropFiles?: (peerId: string, files: File[]) => void;
}

const MARK = 'data-drop-target';

/**
 * Wraps the Spatium grid: dropping files on the tile of another participant offers them to THAT peer only (a private file).
 * It adds no element to the layout (`display: contents`) and reads the tiles through their `data-sp-tile`/`data-tile-id`
 * attributes, so `VideoTile`/`TileMenu` are untouched. Your own tile is not a target. Files dropped anywhere else in the grid are
 * not opened by the browser either (no accidental navigation away from the room).
 */
export function TileDropTarget({ children, onDropFiles }: TileDropTargetProps) {
  const { t } = useI18n();
  const marked = useRef<Element | null>(null);

  const unmark = (): void => {
    marked.current?.removeAttribute(MARK);
    marked.current = null;
  };
  const tileOf = (event: DragEvent): { peerId: string; el: Element } | null => {
    const target = event.target;
    if (!(target instanceof Element)) return null;
    const el = target.closest('[data-sp-tile]');
    if (el === null) return null;
    const id = el.getAttribute('data-tile-id');
    if (id === null) return null;
    const tile = parseTileId(id, roomStore.getState().selfPeerId);
    return tile === null || tile.self ? null : { peerId: tile.peerId, el };
  };

  const over = (event: DragEvent): void => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault(); // also keeps the browser from opening a file dropped beside a tile
    const hit = tileOf(event);
    event.dataTransfer.dropEffect = hit === null ? 'none' : 'copy';
    if (hit?.el === marked.current) return;
    unmark();
    if (hit !== null) {
      hit.el.setAttribute(MARK, '');
      marked.current = hit.el;
    }
  };

  return (
    <div
      className="sp-drop-root"
      onDragEnter={over}
      onDragOver={over}
      onDragLeave={(event) => {
        if (!hasFiles(event.dataTransfer)) return;
        const to = event.relatedTarget;
        if (marked.current !== null && !(to instanceof Node && marked.current.contains(to))) unmark();
      }}
      onDrop={(event) => {
        if (!hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        const hit = tileOf(event);
        unmark();
        if (hit === null) return;
        const files = filesFromDataTransfer(event.dataTransfer);
        if (files.length === 0) return;
        if (onDropFiles !== undefined) {
          onDropFiles(hit.peerId, files);
          return;
        }
        const summary = getFileTransfer().send(files, hit.peerId);
        uiStore.getState().openTabularium('files');
        const name = peersStore.getState().peers.get(hit.peerId)?.name ?? t('A participant', { ns: 'labels' });
        announce(summary.started > 0 ? t('Offering files to {{name}}', { ns: 'labels', vars: { name } }) : t('The files could not be offered to {{name}}', { ns: 'labels', vars: { name } }), 'polite');
      }}
    >
      {children}
    </div>
  );
}

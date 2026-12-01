// Whiteboard (P5-T06). The panel is loaded on demand and Fabric (about 300 KiB) and pdf.js load only when a board is opened and
// a PDF is picked: none of them is in the code the app starts with (`tools/whiteboardBundle.test.ts`).
import { createElement, lazy, Suspense, type ReactElement } from 'react';

import { useCollabStore } from '../../store/collabStore';
// The stylesheet is imported here, in the eager part: esbuild does not link the CSS of a lazy chunk (build.mjs only links app.css).
import './whiteboard.css';
import type { WhiteboardProps } from './Whiteboard';

const LazyWhiteboard = lazy(() => import('./Whiteboard').then((m) => ({ default: m.Whiteboard })));

/** The board panel: nothing is loaded while it is closed; renders a status line while its chunk loads. */
export function WhiteboardPanel(props: WhiteboardProps): ReactElement | null {
  const open = useCollabStore((s) => s.whiteboard.open);
  if (!open) return null;
  return createElement(Suspense, { fallback: createElement('p', { role: 'status' }, '…') }, createElement(LazyWhiteboard, props));
}

export { FrameIcon as WhiteboardIcon } from './icons';
export { whiteboardImages } from './images';
export { canControlWhiteboard, closeWhiteboardForAll, openWhiteboardForAll } from './actions';
export type { WhiteboardProps } from './Whiteboard';

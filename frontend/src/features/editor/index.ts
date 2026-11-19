// Collaborative editor (P5-T07). The panel is loaded on demand: TipTap and ProseMirror (about 550 KiB) are not in the main bundle.
import { createElement, lazy, Suspense, type ReactElement } from 'react';

// The stylesheet is imported here, in the eager part: esbuild does not link the CSS of a lazy chunk (build.mjs only links app.css).
import './editor.css';

import type { EditorProps } from './Editor';

const LazyEditor = lazy(() => import('./Editor').then((m) => ({ default: m.Editor })));

/** The editor panel; renders a status line while its chunk loads. */
export function EditorPanel(props: EditorProps): ReactElement {
  return createElement(Suspense, { fallback: createElement('p', { role: 'status' }, '…') }, createElement(LazyEditor, props));
}

export { LeaveSavePrompt, needsSavePrompt, type LeaveSavePromptProps } from './leave';
export type { EditorProps } from './Editor';

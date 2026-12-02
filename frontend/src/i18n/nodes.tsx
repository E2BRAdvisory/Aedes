/**
 * A sentence with a rendered element inside it (a monospace slug, a clock, a key cap) is ONE translation key with a
 * `{{variable}}` where the element goes: the translator decides the word order (and the right-to-left flow). This helper
 * translates the whole sentence with a marker in place of each element and then splits the text at the markers.
 *
 *   tNode(t, 'The room {{slug}} has not started yet.', {}, { slug: <span className="mono">{id}</span> })
 */
import { Fragment, type ReactNode } from 'react';

import type { TranslateOptions } from './index';

type Translate = (key: string, options?: TranslateOptions) => string;

/** Brackets that no translation contains and that survive i18next interpolation untouched. */
const OPEN = '⟦';
const CLOSE = '⟧';

export function tNode(t: Translate, key: string, options: TranslateOptions, nodes: Readonly<Record<string, ReactNode>>): ReactNode {
  const markers = Object.fromEntries(Object.keys(nodes).map((name) => [name, `${OPEN}${name}${CLOSE}`]));
  // text of the caller (a participant's name, say) must not be able to place an element: the bracket characters are dropped
  const vars = Object.fromEntries(Object.entries(options.vars ?? {}).map(([name, value]) => [name, typeof value === 'string' ? value.replaceAll(OPEN, '').replaceAll(CLOSE, '') : value]));
  const text = t(key, { ...options, vars: { ...vars, ...markers } });
  const parts = text.split(new RegExp(`${OPEN}([A-Za-z0-9_]+)${CLOSE}`));
  return parts.map((part, index) => {
    // odd indexes are the captured names
    if (index % 2 === 0) return part === '' ? null : <Fragment key={index}>{part}</Fragment>;
    // <bdi>: the element reads in its own direction (a latin slug or a clock inside an Arabic sentence) and does not reorder its neighbours
    return <bdi key={index}>{nodes[part] ?? null}</bdi>;
  });
}

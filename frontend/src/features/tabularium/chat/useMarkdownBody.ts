import { useEffect, useState, type ComponentType } from 'react';

export interface MarkdownBodyProps {
  text: string;
  headings?: boolean | undefined;
}
type MarkdownBodyComponent = ComponentType<MarkdownBodyProps>;

let loading: Promise<MarkdownBodyComponent | null> | null = null;
let loaded: MarkdownBodyComponent | null = null;

/** Loads the Markdown chunk once; a failed load is remembered as `null` (the text stays plain, nothing retries in a loop). */
export function preloadMarkdownBody(): Promise<MarkdownBodyComponent | null> {
  loading ??= import('./MarkdownBody').then(
    (m) => (loaded = m.MarkdownBody),
    () => null,
  );
  return loading;
}

/** The Markdown renderer, or `null` until the lazy chunk has arrived (the caller shows the source as plain text meanwhile). */
export function useMarkdownBody(enabled = true): MarkdownBodyComponent | null {
  const [component, setComponent] = useState<MarkdownBodyComponent | null>(loaded);
  useEffect(() => {
    if (!enabled || component !== null) return;
    let live = true;
    void preloadMarkdownBody().then((c) => {
      if (live && c !== null) setComponent(() => c);
    });
    return () => {
      live = false;
    };
  }, [component, enabled]);
  return component;
}

/** Test seam: whether anything has asked for the chunk yet. */
export const markdownBodyRequested = (): boolean => loading !== null;

/** Test seam: forgets the loaded chunk. */
export function resetMarkdownBodyForTests(): void {
  loading = null;
  loaded = null;
}

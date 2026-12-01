import { useEffect, useState } from 'react';

type HighlightPlugin = () => (tree: never) => void;

let loading: Promise<HighlightPlugin | null> | null = null;
let loaded: HighlightPlugin | null = null;

/** Loads the highlighter chunk once; a failed load is remembered as `null` (the code stays plain, nothing retries in a loop). */
function load(): Promise<HighlightPlugin | null> {
  loading ??= import('./highlight').then(
    (m) => (loaded = m.rehypeHighlightCode as unknown as HighlightPlugin),
    () => null,
  );
  return loading;
}

/**
 * The rehype plugin that highlights fenced code, or `null` until the (lazy) chunk has arrived. `wanted` is false for a message
 * without a code fence: nothing is downloaded for it.
 */
export function useCodeHighlighter(wanted: boolean): HighlightPlugin | null {
  const [plugin, setPlugin] = useState<HighlightPlugin | null>(loaded);
  useEffect(() => {
    if (!wanted || plugin !== null) return;
    let live = true;
    void load().then((p) => {
      if (live && p !== null) setPlugin(() => p);
    });
    return () => {
      live = false;
    };
  }, [wanted, plugin]);
  return plugin;
}

/** Test seam: whether anything has asked for the chunk yet. */
export const codeHighlighterRequested = (): boolean => loading !== null;

/** Test seam: forgets the loaded chunk. */
export function resetCodeHighlighterForTests(): void {
  loading = null;
  loaded = null;
}

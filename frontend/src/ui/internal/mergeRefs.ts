import type { Ref, RefCallback } from 'react';

/** Combines several refs (callback or object, any may be undefined) into one callback ref. */
export function mergeRefs<T>(...refs: readonly (Ref<T> | undefined)[]): RefCallback<T> {
  return (node) => {
    const cleanups: (() => void)[] = [];
    for (const ref of refs) {
      if (ref === undefined || ref === null) continue;
      if (typeof ref === 'function') {
        const cleanup = ref(node);
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      } else {
        ref.current = node;
      }
    }
    return cleanups.length === 0
      ? undefined
      : () => {
          for (const cleanup of cleanups) cleanup();
        };
  };
}

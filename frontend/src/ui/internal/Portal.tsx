import { useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface PortalProps {
  children: ReactNode;
  /** Keeps the layer reachable by assistive technology while a modal makes everything else inert (toasts, announcer). */
  persistent?: boolean;
}

/**
 * Renders `children` into a dedicated host appended to `<body>`: popovers are never clipped by `overflow` of the
 * parent, and a modal can make every other body child inert without touching its own layer.
 * Children mount one layout pass after the host exists, so effects of the children can rely on a live DOM subtree.
 */
export function Portal({ children, persistent = false }: PortalProps) {
  const [host, setHost] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const element = document.createElement('div');
    element.className = 'ae-portal';
    if (persistent) element.setAttribute('data-ae-persistent', '');
    document.body.append(element);
    setHost(element);
    return () => {
      element.remove();
      setHost(null);
    };
  }, [persistent]);

  return host === null ? null : createPortal(children, host);
}

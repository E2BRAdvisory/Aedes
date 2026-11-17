import type { AnchorHTMLAttributes, MouseEvent } from 'react';

import { isInternalPath, navigate } from './navigation';

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  state?: Record<string, unknown>;
}

/** Same-origin client-side link. A modified click (new tab) or a non-internal target falls back to the browser. */
export function Link({ to, state, onClick, children, ...rest }: LinkProps) {
  const internal = isInternalPath(to);
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || !internal) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to, state === undefined ? {} : { state });
  };
  return (
    <a {...rest} href={internal ? to : '/'} onClick={handle}>
      {children}
    </a>
  );
}

import { useEffect, useRef, useSyncExternalStore, type InputHTMLAttributes, type ReactNode } from 'react';

import './app.css';
import { BrandMark } from '../ui/BrandMark';
import { getBrand, subscribeBrand, type Brand } from './brand';

export function useBrand(): Brand {
  return useSyncExternalStore(subscribeBrand, getBrand, getBrand);
}

export interface PageProps {
  /** Translated page title: document title and `<h1>`. */
  title: string;
  /** Large display heading (Cormorant Garamond) with the Aedes symbol above it, landing only. */
  display?: boolean;
  wide?: boolean;
  children?: ReactNode;
}

/**
 * Standard entry page: `<main>` landmark, `<h1>` that receives focus on mount (keyboard and screen reader users land at
 * the new content after a client-side navigation) and the document title `<page> - <brand>`.
 */
export function Page({ title, display = false, wide = false, children }: PageProps) {
  const brand = useBrand();
  const heading = useRef<HTMLHeadingElement>(null);
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    document.title = title === brand.name ? brand.title : `${title} - ${brand.name}`;
  }, [title, brand]);
  useEffect(() => {
    // A child that already took the focus in its own effect (they run before this one) keeps it: the page heading is the default landing,
    // not a reason to move the user off the field a page wants focused (e.g. the name field of the prejoin after a refused join).
    if (main.current?.contains(document.activeElement) === true) return;
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <main ref={main} id="main" tabIndex={-1} className={wide ? 'ae-page ae-page--wide' : 'ae-page'} aria-labelledby="ae-page-title">
      {display ? <BrandMark className="ae-page__mark" /> : null}
      <h1 id="ae-page-title" ref={heading} tabIndex={-1} className={display ? 'ae-page__display' : undefined}>
        {title}
      </h1>
      {children}
    </main>
  );
}

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  id: string;
  label: string;
  error?: string | null;
  mono?: boolean;
}

export function TextField({ id, label, error, mono = false, ...rest }: TextFieldProps) {
  const errorId = `${id}-error`;
  return (
    <div className="ae-field">
      <label className="ae-field__label" htmlFor={id}>
        {label}
      </label>
      <input
        {...rest}
        id={id}
        className={mono ? 'ae-field__input ae-field__input--mono' : 'ae-field__input'}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
      />
      {error ? (
        <span id={errorId} className="ae-page__error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

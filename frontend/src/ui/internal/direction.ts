/**
 * Is the writing direction of `element` right-to-left? The computed style is authoritative in browsers; the nearest `dir`
 * attribute covers environments that do not resolve inherited `direction` (happy-dom).
 */
export function isRtl(element: Element): boolean {
  if (getComputedStyle(element).direction === 'rtl') return true;
  const owner = element.closest('[dir]');
  return owner?.getAttribute('dir')?.toLowerCase() === 'rtl';
}

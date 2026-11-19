/**
 * The only colours and alignments a document may carry. A document is data from peers, so a colour is never a CSS
 * value taken from it: the document stores a KEY of these tables, the screen maps the key to a design token
 * (`editor.css`, `[data-ae-color="primary"]`), and the exports map the key to the fixed hex below (a standalone file
 * has no tokens). Anything else is dropped on parse and on render.
 */
export const TEXT_COLOR_KEYS = ['primary', 'warn', 'danger', 'muted'] as const;
export const BG_COLOR_KEYS = ['primary', 'warn', 'danger', 'surface'] as const;
export const ALIGN_KEYS = ['left', 'center', 'right', 'justify'] as const;

export type TextColorKey = (typeof TEXT_COLOR_KEYS)[number];
export type BgColorKey = (typeof BG_COLOR_KEYS)[number];
export type AlignKey = (typeof ALIGN_KEYS)[number];

export const isTextColorKey = (v: unknown): v is TextColorKey => typeof v === 'string' && (TEXT_COLOR_KEYS as readonly string[]).includes(v);
export const isBgColorKey = (v: unknown): v is BgColorKey => typeof v === 'string' && (BG_COLOR_KEYS as readonly string[]).includes(v);
export const isAlignKey = (v: unknown): v is AlignKey => typeof v === 'string' && (ALIGN_KEYS as readonly string[]).includes(v);

/** Fixed values for the exported HTML (the brand palette, light-on-paper variants for backgrounds). */
export const EXPORT_TEXT_COLORS: Readonly<Record<TextColorKey, string>> = { primary: '#2e7d6b', warn: '#a8691c', danger: '#b4543a', muted: '#6e6a61' };
export const EXPORT_BG_COLORS: Readonly<Record<BgColorKey, string>> = { primary: '#d4ebe5', warn: '#f5e3c8', danger: '#f4d8cf', surface: '#e7e3da' };

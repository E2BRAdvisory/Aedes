/**
 * Colours of the annotations. They are DATA, not chrome: a colour is part of what a participant draws and travels as `#rrggbb` in the
 * protocol (02 section 5.11), so it cannot be a CSS variable. The set is the brand palette (Context/Brand.md) plus the neutrals that
 * stay readable on any shared screen; the chrome of the overlay (toolbar, selection) uses tokens only.
 */
export interface SwatchColor {
  /** Key of the translated name (`t()` literal in the toolbar). */
  readonly id: 'terracotta' | 'ocra' | 'obsidian' | 'travertine' | 'slate' | 'azure';
  readonly hex: string;
}

export const PALETTE: readonly SwatchColor[] = [
  { id: 'azure', hex: '#4f8fd6' },
  { id: 'travertine', hex: '#f2efe9' },
  { id: 'slate', hex: '#121417' },
  { id: 'obsidian', hex: '#389882' },
  { id: 'ocra', hex: '#d99b52' },
  { id: 'terracotta', hex: '#c86d51' },
];

/** Azure, a neutral default: in the brand Terracotta means error, mute and leaving, Ochre the relay and Obsidian the direct connection. */
export const DEFAULT_COLOR = PALETTE[0]?.hex ?? '#4f8fd6';

/** The highlighter paints this opaque colour at this alpha. */
export const HIGHLIGHTER_ALPHA = 0.35;
/** The highlighter is this many times wider than the pencil of the same size. */
export const HIGHLIGHTER_FACTOR = 4;

/** Used when the tokens are not loaded (a test, an embed before its CSS): the Verde Ossidiana of the brand. */
export const FALLBACK_ACCENT = '#389882';
/** Likewise for the flat background of an export when no frame can be drawn (Pietra Lavica). */
export const FALLBACK_BACKGROUND = '#1c2026';

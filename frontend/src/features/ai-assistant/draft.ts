import type { AISource, GenParams } from '../../store/aiStore';
import type { PresetId } from './presets';

/** What the settings modal edits before Save: nothing reaches the store (or the key's storage) until then. */
export interface AIDraft {
  source: AISource;
  providerId: string | null;
  /** Model of the selected server provider. */
  model: string;
  params: GenParams;
  instructions: string;
  byok: {
    presetId: PresetId | null;
    baseUrl: string;
    /** The key was edited in this session of the dialog (the text itself is in `keyDraft.ts`, never here); false = keep the saved one. */
    keyTouched: boolean;
    model: string;
    remember: boolean;
  };
}

/** Equality of two drafts (the key counts only when it was touched). */
export function sameDraft(a: AIDraft, b: AIDraft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

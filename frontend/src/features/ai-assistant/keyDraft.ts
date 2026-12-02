import { aiStore } from '../../store/aiStore';

/**
 * The key typed in the settings dialog and not saved yet. It lives here, in module memory, and NEVER travels as a prop or in the draft state:
 * the field writes it, the connection tester and Save read it when they act, the dialog clears it when it closes.
 */
let typed: string | null = null;

export function setTypedKey(key: string): void {
  typed = key;
}

export function clearTypedKey(): void {
  typed = null;
}

/** What the key field shows when it is (re)mounted. */
export const typedKeyText = (): string => typed ?? '';

export const hasTypedKey = (): boolean => typed !== null;

/** The key to use now: the typed one, else the saved one (trimmed; '' means none). */
export function currentKey(): string | null {
  const k = typed !== null ? typed.trim() : aiStore.getByokKey();
  return k === null || k === '' ? null : k;
}

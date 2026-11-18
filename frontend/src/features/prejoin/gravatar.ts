/**
 * Gravatar address of an email, computed in the browser. Gravatar accepts the SHA-256 of the trimmed, lower-cased
 * address, so no MD5 implementation is needed (`crypto.subtle`, available in secure contexts, which the room requires).
 * The email itself goes nowhere: only this hash ends up in the URL, which becomes `room.join.avatar` and is therefore
 * visible to the server and to the other participants (the UI says so). The URL passes `isSafeImageSrc`.
 */
export const GRAVATAR_HOST = 'https://www.gravatar.com';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isPlausibleEmail(email: string): boolean {
  const e = normalizeEmail(email);
  return e.length <= 320 && EMAIL_RE.test(e) && e.includes('.', e.indexOf('@'));
}

export async function sha256Hex(text: string, subtle: Pick<SubtleCrypto, 'digest'> = crypto.subtle): Promise<string> {
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `null` when the email does not look like one. `d=identicon` avoids a 404 for addresses without a Gravatar. */
export async function gravatarUrl(email: string, subtle?: Pick<SubtleCrypto, 'digest'>): Promise<string | null> {
  if (!isPlausibleEmail(email)) return null;
  return `${GRAVATAR_HOST}/avatar/${await sha256Hex(normalizeEmail(email), subtle)}?s=128&d=identicon`;
}

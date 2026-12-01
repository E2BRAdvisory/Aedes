/**
 * Sharing of an invite link outside the page: the Web Share API and a `mailto:` link. The link may carry the `#clavis` key, so it is
 * built by the caller at click time, handed to these functions and never kept: nothing here stores, logs or returns it except inside
 * the `mailto:` URL (key inside the percent-encoded body, never in the query of a web URL) that goes to the user's own mail client.
 */

/** `mailto:?subject=...&body=...`, both parts percent-encoded; line breaks in the body as CRLF (RFC 6068). */
export function buildMailto(subject: string, body: string): string {
  const crlf = body.replace(/\r?\n/g, '\r\n');
  return `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(crlf)}`;
}

export interface ShareData {
  title: string;
  text: string;
  url: string;
}

export type ShareOutcome = 'shared' | 'cancelled' | 'unsupported' | 'failed';

interface ShareNavigator {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data: ShareData) => boolean;
}

/** True when the browser has `navigator.share` (secure contexts; absent on most desktop Firefox builds). */
export function canWebShare(nav: ShareNavigator | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  return typeof nav?.share === 'function';
}

/**
 * Opens the system share sheet. `cancelled` = the user closed it (AbortError, not an error); `unsupported` = no API or the data was
 * refused by `canShare`; `failed` = any other rejection (NotAllowedError without a user gesture, for instance).
 */
export async function shareWithSystem(data: ShareData, nav: ShareNavigator | undefined = typeof navigator === 'undefined' ? undefined : navigator): Promise<ShareOutcome> {
  if (nav === undefined || typeof nav.share !== 'function') return 'unsupported';
  try {
    if (typeof nav.canShare === 'function' && !nav.canShare(data)) return 'unsupported';
    await nav.share(data);
    return 'shared';
  } catch (error) {
    return error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' : 'failed';
  }
}

/** Hands a `mailto:` URL to the browser (the mail client opens; the page stays). Injectable for tests. */
export function openMailto(url: string, assign: (url: string) => void = (u) => { window.location.assign(u); }): void {
  if (!url.startsWith('mailto:')) return;
  assign(url);
}

/** Clipboard write with the failure reported as `false` (API missing in an insecure context, permission denied). */
export async function copyToClipboard(text: string, clip: { writeText?: (t: string) => Promise<void> } | null | undefined = typeof navigator === 'undefined' ? null : navigator.clipboard): Promise<boolean> {
  if (clip == null || typeof clip.writeText !== 'function') return false; // eslint-disable-line eqeqeq -- null and undefined (no Clipboard API in an insecure context)
  try {
    await clip.writeText(text);
    return true;
  } catch {
    return false;
  }
}

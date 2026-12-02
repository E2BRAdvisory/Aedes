/** The GIF CDN allow-list check, kept apart from the rest of the chat extras so that a chat message can use it without loading them. */
import { GIFMediaHosts } from '../signaling/protocol.gen';
import { isSafeHttpsUrl } from '../signaling/safeUrl';

/** True for an https URL on one of the GIF CDN hosts (no credentials, no other port). */
export function isGifCdnUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || !isSafeHttpsUrl(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' && GIFMediaHosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

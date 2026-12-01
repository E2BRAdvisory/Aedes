/**
 * What the embedding page allows this page to do. A page framed without `allow="camera; microphone"` (or whose
 * Permissions-Policy removes them) cannot capture: the room shows a notice instead of failing silently at the first capture.
 */
export type EmbedMediaFeature = 'camera' | 'microphone';

interface PolicyLike {
  allowsFeature(feature: string): boolean;
}

/** True when the window runs inside a frame; reading `top` of a cross-origin parent throws, and that also means framed. */
export function isFramed(win: Window = window): boolean {
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

/** The capture features the embedding page withholds. `[]` when it cannot be told (the browser has no policy API). */
export function blockedMediaFeatures(doc: Document = document): EmbedMediaFeature[] {
  const d = doc as Document & { permissionsPolicy?: PolicyLike; featurePolicy?: PolicyLike };
  const policy = d.permissionsPolicy ?? d.featurePolicy;
  if (policy === undefined || typeof policy.allowsFeature !== 'function') return [];
  const out: EmbedMediaFeature[] = [];
  for (const feature of ['camera', 'microphone'] as const) {
    try {
      if (!policy.allowsFeature(feature)) out.push(feature);
    } catch {
      /* unknown feature name in this browser */
    }
  }
  return out;
}

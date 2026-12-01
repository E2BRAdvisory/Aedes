/**
 * The two public UI configuration documents of the server: `GET /themes` and `GET /buttons` ([04] `ThemesResponse`,
 * `ButtonsResponse`). Both answer `{message: <document>|false}`; `false` means "nothing configured". Same origin, no credential,
 * no secret in the URL. The browser revalidates them with the ETag the server sends.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export type UiConfigResult =
  | { ok: true; message: unknown } // the `message` field as sent (an object, or `false`)
  | { ok: false };

/** Reads `path`; never rejects. A failed request, a non-JSON body or a body without `message` is `{ok:false}`. */
export async function getUiConfig(path: '/themes' | '/buttons', fetchImpl: typeof fetch = (...a) => fetch(...a), signal?: AbortSignal): Promise<UiConfigResult> {
  try {
    const res = await fetchImpl(path, { headers: { Accept: 'application/json' }, credentials: 'same-origin', ...(signal === undefined ? {} : { signal }) });
    if (!res.ok) return { ok: false };
    const body: unknown = await res.json();
    if (!isRecord(body) || !Object.hasOwn(body, 'message')) return { ok: false };
    return { ok: true, message: body['message'] };
  } catch {
    return { ok: false };
  }
}

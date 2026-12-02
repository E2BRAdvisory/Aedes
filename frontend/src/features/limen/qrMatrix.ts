/**
 * QR code of a room link, computed in the browser: no service, no network. The text (which may carry the room key in its `#clavis` part)
 * goes into the generator and out as a bit matrix; nothing keeps it.
 *
 * The generator (`qrcode-generator`, MIT) is loaded on first use: it is a chunk of its own, fetched only when somebody asks for a code.
 */
export type QrMatrix = readonly (readonly boolean[])[];

export type QrResult = { ok: true; matrix: QrMatrix } | { ok: false; reason: 'too_long' | 'unsupported' };

/** Version 40 at level M holds 2331 bytes; room links are far shorter, so this only refuses what cannot be a link. */
export const QR_TEXT_MAX = 1200;

/** Error correction M: a screen scanned from a distance tolerates ~15% damage. */
const LEVEL = 'M';

/** The generator's byte mode would mangle non-Latin-1 text; a room link is ASCII (slug and key are percent-encoded or base64url). */
const ASCII = /^[\x20-\x7e]+$/;

export async function buildQrMatrix(text: string): Promise<QrResult> {
  if (text.length > QR_TEXT_MAX) return { ok: false, reason: 'too_long' };
  if (!ASCII.test(text)) return { ok: false, reason: 'unsupported' };
  const { default: qrcode } = await import('qrcode-generator');
  const qr = qrcode(0, LEVEL);
  qr.addData(text, 'Byte');
  try {
    qr.make();
  } catch {
    return { ok: false, reason: 'too_long' };
  }
  const n = qr.getModuleCount();
  const matrix: boolean[][] = [];
  for (let r = 0; r < n; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < n; c++) row.push(qr.isDark(r, c));
    matrix.push(row);
  }
  return { ok: true, matrix };
}

/**
 * A PDF with ONE page that holds ONE JPEG picture, written by hand (P5-T08 "export PDF"). Nothing else is needed to hand a
 * screenshot with its annotations to somebody who wants a document, and a PDF library would be 100 kB of code for it.
 *
 * The file is the smallest conforming one: header, five objects (catalog, page tree, page, image, content stream), the cross
 * reference table with exact 20-byte entries, trailer and `startxref`. The JPEG goes in as it is (`DCTDecode`), baseline or
 * progressive, 8-bit RGB or grey is the caller's business: the canvas encoder gives RGB. The page is the picture fitted to A4
 * (landscape or portrait as the picture is), the picture fills it.
 *
 * Pure: bytes in, bytes out.
 */

export interface PdfImage {
  /** The encoded JPEG (starts with FF D8 FF, ends with FF D9). */
  readonly jpeg: Uint8Array;
  /** Pixel size of the picture. */
  readonly width: number;
  readonly height: number;
  /** `DeviceGray` for a one-component JPEG; default `DeviceRGB`. */
  readonly colorSpace?: 'DeviceRGB' | 'DeviceGray';
}

/** A4 in PDF units (1/72 inch). */
export const A4_LONG = 842;
export const A4_SHORT = 595;

/** Page size, in PDF units, of a picture of `width` x `height` pixels fitted to A4 without cropping. */
export function pageSizeOf(width: number, height: number): { width: number; height: number } {
  const [maxW, maxH] = width >= height ? [A4_LONG, A4_SHORT] : [A4_SHORT, A4_LONG];
  const scale = Math.min(maxW / width, maxH / height);
  return { width: round2(width * scale), height: round2(height * scale) };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

const isJpeg = (b: Uint8Array): boolean => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9;

/** Throws a `TypeError` for something that is not a JPEG or a picture with no size: the caller reports the export as failed. */
export function encodeImagePdf(image: PdfImage): Uint8Array<ArrayBuffer> {
  const { jpeg, width, height } = image;
  if (!isJpeg(jpeg)) throw new TypeError('the picture is not a JPEG');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 65535 || height > 65535) {
    throw new TypeError('the picture has no valid size');
  }
  const page = pageSizeOf(width, height);
  const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
  const parts: Uint8Array[] = [];
  let length = 0;
  const push = (b: Uint8Array): void => {
    parts.push(b);
    length += b.length;
  };
  const offsets: number[] = [];
  const object = (n: number, dict: string, stream?: Uint8Array): void => {
    offsets[n] = length;
    if (stream === undefined) {
      push(ascii(`${String(n)} 0 obj\n${dict}\nendobj\n`));
      return;
    }
    push(ascii(`${String(n)} 0 obj\n${dict.replace('<<', `<< /Length ${String(stream.length)}`)}\nstream\n`));
    push(stream);
    push(ascii('\nendstream\nendobj\n'));
  };

  push(ascii('%PDF-1.4\n'));
  push(Uint8Array.of(0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a)); // the binary marker line: tells transfer tools the file is not text
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(page.width)} ${String(page.height)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  object(
    4,
    `<< /Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /${image.colorSpace ?? 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode >>`,
    jpeg,
  );
  object(5, '<< >>', ascii(`q ${String(page.width)} 0 0 ${String(page.height)} 0 0 cm /Im0 Do Q`));
  object(6, '<< /Producer (Aedes) >>');

  const xref = length;
  let table = `xref\n0 7\n0000000000 65535 f \n`;
  for (let n = 1; n <= 6; n++) table += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  table += `trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  push(ascii(table));

  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

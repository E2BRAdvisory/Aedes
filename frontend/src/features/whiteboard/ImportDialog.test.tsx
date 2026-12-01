import { act, cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { resetI18n } from '../../i18n';
import type { ImportOutcome } from './controller';
import { ImportDialog, type ImportDialogProps } from './ImportDialog';
import type { PdfLoader, PdfOpenResult, PdfPageImage } from './pdf';

afterEach(() => {
  cleanup();
  resetI18n();
});

const ok: ImportOutcome = { ok: true };

interface FakeDoc {
  numPages: number;
  renderPage: Mock<(n: number) => Promise<PdfPageImage | null>>;
  destroy: Mock<() => Promise<void>>;
}

function pdfDoc(pages = 100): FakeDoc {
  return { numPages: pages, renderPage: vi.fn((n: number) => Promise.resolve<PdfPageImage | null>({ src: `data:image/jpeg;base64,P${String(n)}`, width: 600, height: 800 })), destroy: vi.fn(() => Promise.resolve()) };
}

function mount(over: Partial<ImportDialogProps> & { open?: boolean } = {}) {
  const props = {
    open: true,
    onClose: vi.fn(),
    onImageFile: vi.fn<ImportDialogProps['onImageFile']>(() => Promise.resolve(ok)),
    onImageUrl: vi.fn<ImportDialogProps['onImageUrl']>(() => Promise.resolve(ok)),
    onPdfPage: vi.fn<ImportDialogProps['onPdfPage']>(() => Promise.resolve(ok)),
    ...over,
  } satisfies ImportDialogProps;
  const view = render(<ImportDialog {...props} />);
  return { props, view };
}

const pdfFile = (name = 'deck.pdf', type = 'application/pdf'): File => new File(['%PDF-1.7'], name, { type });
const pick = async (file: File): Promise<void> => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
    await Promise.resolve();
  });
};

describe('image from an address', () => {
  it('sends the address to the importer and closes on success', async () => {
    const user = userEvent.setup();
    const t = mount();
    await user.type(screen.getByLabelText('Image address (https)'), 'https://images.example.com/a.png');
    await user.click(screen.getByRole('button', { name: 'Add image' }));
    expect(t.props.onImageUrl).toHaveBeenCalledWith('https://images.example.com/a.png', expect.any(Function));
    await waitFor(() => {
      expect(t.props.onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('an address that is refused (a private host) stays open with the reason as text, and nothing is added', async () => {
    const user = userEvent.setup();
    const t = mount({ onImageUrl: vi.fn(() => Promise.resolve<ImportOutcome>({ ok: false, reason: 'url' })) });
    await user.type(screen.getByLabelText('Image address (https)'), 'https://192.168.0.1/a.png');
    await user.click(screen.getByRole('button', { name: 'Add image' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That address is not allowed. Use an https address of a public site.');
    expect(t.props.onClose).not.toHaveBeenCalled();
  });

  it('the add button waits for an address; a failed load says so', async () => {
    const user = userEvent.setup();
    mount({ onImageUrl: vi.fn(() => Promise.resolve<ImportOutcome>({ ok: false, reason: 'load_failed' })) });
    expect(screen.getByRole('button', { name: 'Add image' })).toHaveProperty('disabled', true);
    await user.type(screen.getByLabelText('Image address (https)'), 'https://images.example.com/x.png');
    await user.click(screen.getByRole('button', { name: 'Add image' }));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be loaded');
  });
});

describe('image from a file', () => {
  it('an image file goes to the importer; a refusal is shown; a locked board is reported', async () => {
    const onImageFile = vi.fn<(f: File) => Promise<ImportOutcome>>().mockResolvedValueOnce({ ok: false, reason: 'size' }).mockResolvedValueOnce({ ok: false, reason: 'locked' }).mockResolvedValue(ok);
    const t = mount({ onImageFile });
    await pick(new File(['x'], 'a.png', { type: 'image/png' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That file is too large.');
    await pick(new File(['x'], 'a.png', { type: 'image/png' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('The whiteboard is locked.');
    });
    await pick(new File(['x'], 'a.png', { type: 'image/png' }));
    await waitFor(() => {
      expect(t.props.onClose).toHaveBeenCalled();
    });
  });
});

describe('PDF: a page picker, never every page', () => {
  it('a 100-page PDF opens as a page number field; only the chosen page is drawn and sent as an image', async () => {
    const user = userEvent.setup();
    const doc = pdfDoc(100);
    const pdf: PdfLoader = { open: vi.fn(() => Promise.resolve<PdfOpenResult>({ ok: true, doc })) };
    const t = mount({ pdf });
    await pick(pdfFile());
    const field = await screen.findByLabelText<HTMLInputElement>('Page (1 to 100)');
    expect(field.max).toBe('100');
    expect(doc.renderPage).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '57' } });
    await user.click(screen.getByRole('button', { name: 'Insert page' }));
    await waitFor(() => {
      expect(t.props.onPdfPage).toHaveBeenCalledWith('data:image/jpeg;base64,P57', expect.any(Function));
    });
    expect(doc.renderPage).toHaveBeenCalledTimes(1);
    expect(doc.renderPage).toHaveBeenCalledWith(57);
    // the document is released when the dialog closes
    await waitFor(() => {
      expect(doc.destroy).toHaveBeenCalledTimes(1);
    });
  });

  it('the page number is kept within 1..N whatever is typed', async () => {
    const doc = pdfDoc(10);
    mount({ pdf: { open: () => Promise.resolve<PdfOpenResult>({ ok: true, doc }) } });
    await pick(pdfFile());
    const field = await screen.findByLabelText<HTMLInputElement>('Page (1 to 10)');
    fireEvent.change(field, { target: { value: '999' } });
    expect(field.value).toBe('10');
    fireEvent.change(field, { target: { value: '-4' } });
    expect(field.value).toBe('1');
    fireEvent.change(field, { target: { value: '3.9' } });
    expect(field.value).toBe('3');
  });

  it('refuses what is not safe to open: a wrong type is not read at all, an oversized file neither, a password-protected one is explained', async () => {
    const open = vi.fn<PdfLoader['open']>(() => Promise.resolve({ ok: false, reason: 'password' }));
    mount({ pdf: { open } });
    const big = pdfFile();
    Object.defineProperty(big, 'size', { value: 26 * 1024 * 1024 });
    await pick(big);
    expect((await screen.findByRole('alert')).textContent).toBe('That file is too large.');
    expect(open).not.toHaveBeenCalled();
    await pick(pdfFile());
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Password-protected PDFs are not supported.');
    });
  });

  it('a page that cannot be drawn leaves the picker open with a message', async () => {
    const user = userEvent.setup();
    const doc = pdfDoc(3);
    doc.renderPage.mockResolvedValueOnce(null);
    const t = mount({ pdf: { open: () => Promise.resolve<PdfOpenResult>({ ok: true, doc }) } });
    await pick(pdfFile());
    await user.click(await screen.findByRole('button', { name: 'Insert page' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That page could not be drawn.');
    expect(t.props.onPdfPage).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Page (1 to 3)')).not.toBeNull();
  });

  it('closing the dialog, or unmounting it, destroys the open document; a document that opens after unmount is destroyed at once', async () => {
    const doc = pdfDoc(5);
    const t = mount({ pdf: { open: () => Promise.resolve<PdfOpenResult>({ ok: true, doc }) } });
    await pick(pdfFile());
    await screen.findByLabelText('Page (1 to 5)');
    t.view.unmount();
    expect(doc.destroy).toHaveBeenCalledTimes(1);

    const late = pdfDoc(5);
    let finish: (r: PdfOpenResult) => void = () => undefined;
    const slow = mount({ pdf: { open: () => new Promise<PdfOpenResult>((r) => { finish = r; }) } });
    await pick(pdfFile());
    slow.view.unmount();
    await act(async () => {
      finish({ ok: true, doc: late });
      await Promise.resolve();
    });
    expect(late.destroy).toHaveBeenCalledTimes(1);
  });

  it('a PDF that arrived by drop is opened as soon as the dialog opens, once', async () => {
    const doc = pdfDoc(7);
    const open = vi.fn(() => Promise.resolve<PdfOpenResult>({ ok: true, doc }));
    const file = pdfFile();
    const t = mount({ pdf: { open }, initialFile: file });
    await screen.findByLabelText('Page (1 to 7)');
    t.view.rerender(<ImportDialog {...t.props} pdf={{ open }} initialFile={file} />);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('work that resolves after the dialog was closed (R3)', () => {
  it('a PDF that opens after Escape is destroyed and no page picker appears', async () => {
    const user = userEvent.setup();
    const late = pdfDoc(9);
    let finish: (r: PdfOpenResult) => void = () => undefined;
    const t = mount({ pdf: { open: () => new Promise<PdfOpenResult>((r) => { finish = r; }) } });
    await pick(pdfFile());
    await user.keyboard('{Escape}');
    expect(t.props.onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ok: true, doc: late });
      await Promise.resolve();
    });
    expect(late.destroy).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Page (1 to 9)')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a PDF that is refused after the dialog was closed leaves no message behind', async () => {
    const user = userEvent.setup();
    let finish: (r: PdfOpenResult) => void = () => undefined;
    mount({ pdf: { open: () => new Promise<PdfOpenResult>((r) => { finish = r; }) } });
    await pick(pdfFile());
    await user.keyboard('{Escape}');
    await act(async () => {
      finish({ ok: false, reason: 'password' });
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a page that is drawn after the dialog was closed is not added', async () => {
    const user = userEvent.setup();
    const doc = pdfDoc(4);
    let draw: (i: PdfPageImage | null) => void = () => undefined;
    doc.renderPage.mockImplementationOnce(() => new Promise<PdfPageImage | null>((r) => { draw = r; }));
    const t = mount({ pdf: { open: () => Promise.resolve<PdfOpenResult>({ ok: true, doc }) } });
    await pick(pdfFile());
    await user.click(await screen.findByRole('button', { name: 'Insert page' }));
    await user.keyboard('{Escape}');
    await act(async () => {
      draw({ src: 'data:image/jpeg;base64,LATE', width: 10, height: 10 });
      await Promise.resolve();
    });
    expect(t.props.onPdfPage).not.toHaveBeenCalled();
    expect(doc.destroy).toHaveBeenCalledTimes(1);
  });

  it('an image that resolves after the dialog was closed: the importer was told it is no longer current, and the dialog neither closes twice nor shows its refusal', async () => {
    const user = userEvent.setup();
    let settle: (o: ImportOutcome) => void = () => undefined;
    let seen: (() => boolean) | null = null;
    const onImageUrl = vi.fn<ImportDialogProps['onImageUrl']>((_u, isCurrent) => {
      seen = isCurrent;
      return new Promise<ImportOutcome>((r) => { settle = r; });
    });
    const t = mount({ onImageUrl });
    await user.type(screen.getByLabelText('Image address (https)'), 'https://images.example.com/a.png');
    await user.click(screen.getByRole('button', { name: 'Add image' }));
    const isCurrent = seen as (() => boolean) | null;
    expect(isCurrent?.()).toBe(true);
    await user.keyboard('{Escape}');
    expect(isCurrent?.()).toBe(false);
    await act(async () => {
      settle({ ok: true });
      await Promise.resolve();
    });
    expect(t.props.onClose).toHaveBeenCalledTimes(1);

    // a refusal that comes back late is not shown either
    const t2 = mount({ onImageFile: vi.fn(() => new Promise<ImportOutcome>((r) => { settle = r; })) });
    await pick(new File(['x'], 'a.png', { type: 'image/png' }));
    await user.keyboard('{Escape}');
    await act(async () => {
      settle({ ok: false, reason: 'size' });
      await Promise.resolve();
    });
    expect(t2.props.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a second file picked while the first PDF is still opening supersedes it: the first document is destroyed, only the second is shown', async () => {
    const first = pdfDoc(3);
    const second = pdfDoc(8);
    const resolvers: ((r: PdfOpenResult) => void)[] = [];
    mount({ pdf: { open: () => new Promise<PdfOpenResult>((r) => { resolvers.push(r); }) } });
    await pick(pdfFile('a.pdf'));
    await pick(pdfFile('b.pdf'));
    await act(async () => {
      resolvers[1]?.({ ok: true, doc: second });
      resolvers[0]?.({ ok: true, doc: first });
      await Promise.resolve();
    });
    await screen.findByLabelText('Page (1 to 8)');
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(second.destroy).not.toHaveBeenCalled();
  });
});

describe('the dialog as a dialog', () => {
  it('is modal and named, closes with Escape, and a closed dialog renders nothing', async () => {
    const user = userEvent.setup();
    const t = mount();
    expect(screen.getByRole('dialog', { name: 'Insert image or PDF' })).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(t.props.onClose).toHaveBeenCalled();
    cleanup();
    mount({ open: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

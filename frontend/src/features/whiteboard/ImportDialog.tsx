import { useCallback, useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';

import { useI18n, type UseI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { IMAGE_MIME_TYPES } from './constants';
import type { ImportFailure, ImportOutcome } from './controller';
import { browserPdfLoader, checkPdfFile, isPdfFile, type PdfDocument, type PdfLoader, type PdfRefusal } from './pdf';

export interface ImportDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * The importers get `isCurrent` too: it turns false when the dialog is closed (or unmounted, or the step is replaced by a
   * newer one) while the work is still going, and then they must not add anything to the board.
   */
  onImageFile: (file: File, isCurrent: () => boolean) => Promise<ImportOutcome>;
  onImageUrl: (url: string, isCurrent: () => boolean) => Promise<ImportOutcome>;
  /** A rasterised PDF page (data URL). */
  onPdfPage: (src: string, isCurrent: () => boolean) => Promise<ImportOutcome>;
  /** A file that arrived by drag and drop: handled as soon as the dialog opens. */
  initialFile?: File | null;
  pdf?: PdfLoader;
}

type View =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly what: 'file' | 'pdf' | 'page' | 'url' }
  | { readonly kind: 'pages'; readonly doc: PdfDocument; readonly name: string };

function failureText(reason: ImportFailure | PdfRefusal, t: UseI18n['t']): string {
  switch (reason) {
    case 'type':
      return t('That file type is not supported. Use PNG, JPEG, GIF, WebP or PDF.', { ns: 'toasts' });
    case 'size':
      return t('That file is too large.', { ns: 'toasts' });
    case 'locked':
      return t('The whiteboard is locked.', { ns: 'toasts' });
    case 'url':
      return t('That address is not allowed. Use an https address of a public site.', { ns: 'toasts' });
    case 'load_failed':
      return t('The image could not be loaded. This server may not allow images from that address.', { ns: 'toasts' });
    case 'password':
      return t('Password-protected PDFs are not supported.', { ns: 'toasts' });
    case 'too_many_pages':
      return t('That PDF has too many pages.', { ns: 'toasts' });
    case 'unavailable':
      return t('The PDF reader could not be loaded.', { ns: 'toasts' });
    case 'invalid':
      return t('That PDF could not be read.', { ns: 'toasts' });
    case 'unreadable':
      return t('The file could not be read.', { ns: 'toasts' });
  }
}

const ACCEPT = [...IMAGE_MIME_TYPES, 'application/pdf'].join(',');

/**
 * Insert an image (file or address) or one page of a PDF. A PDF opens as a page picker: the file is read once, its page
 * count shown, and only the chosen page is drawn, so a 100-page document never becomes 100 bitmaps. Every refusal is a line of
 * text in the dialog; nothing is thrown at the user. Closing (or unmounting) releases the open document.
 */
export function ImportDialog({ open, onClose, onImageFile, onImageUrl, onPdfPage, initialFile = null, pdf = browserPdfLoader }: ImportDialogProps) {
  const { t } = useI18n();
  const [view, setView] = useState<View>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [page, setPage] = useState(1);
  const fileInput = useRef<HTMLInputElement>(null);
  const urlId = useId();
  const pageId = useId();
  const docRef = useRef<PdfDocument | null>(null);
  const handled = useRef<File | null>(null);
  const alive = useRef(true);
  // Generation of the work in flight: every step takes a new number, `close()` and the unmount take one too, so what resolves
  // afterwards finds that it is no longer current and releases what it holds instead of showing or adding it.
  const generation = useRef(0);
  const begin = useCallback((): (() => boolean) => {
    const mine = ++generation.current;
    return () => alive.current && generation.current === mine;
  }, []);

  const releaseDoc = useCallback(() => {
    const doc = docRef.current;
    docRef.current = null;
    if (doc) void doc.destroy();
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; // every step in flight tests it through `current()`
      releaseDoc();
    };
  }, [releaseDoc]);

  const close = useCallback(() => {
    generation.current++; // what is still running was started for a dialog that is gone
    releaseDoc();
    setView({ kind: 'idle' });
    setError(null);
    setUrl('');
    setPage(1);
    handled.current = null;
    onClose();
  }, [onClose, releaseDoc]);

  const finish = useCallback(
    (outcome: ImportOutcome, current: () => boolean) => {
      if (!current()) return;
      if (outcome.ok) close();
      else {
        setView({ kind: 'idle' });
        setError(failureText(outcome.reason, t));
      }
    },
    [close, t],
  );

  const handleFile = useCallback(
    async (file: File) => {
      setError(null);
      const current = begin();
      if (isPdfFile(file)) {
        const refusal = checkPdfFile(file);
        if (refusal !== null) {
          setError(failureText(refusal, t));
          return;
        }
        setView({ kind: 'busy', what: 'pdf' });
        releaseDoc();
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await file.arrayBuffer());
        } catch {
          if (current()) {
            setView({ kind: 'idle' });
            setError(failureText('unreadable', t));
          }
          return;
        }
        if (!current()) return; // closed while the file was being read: do not even open it
        const opened = await pdf.open(bytes);
        if (!current()) {
          if (opened.ok) void opened.doc.destroy();
          return;
        }
        if (!opened.ok) {
          setView({ kind: 'idle' });
          setError(failureText(opened.reason, t));
          return;
        }
        docRef.current = opened.doc;
        setPage(1);
        setView({ kind: 'pages', doc: opened.doc, name: file.name });
        return;
      }
      setView({ kind: 'busy', what: 'file' });
      finish(await onImageFile(file, current), current);
    },
    [begin, finish, onImageFile, pdf, releaseDoc, t],
  );

  // a dropped file is processed once when the dialog opens with it
  useEffect(() => {
    if (!open || initialFile === null || handled.current === initialFile) return;
    handled.current = initialFile;
    void handleFile(initialFile);
  }, [open, initialFile, handleFile]);

  const insertPage = async (doc: PdfDocument, name: string): Promise<void> => {
    setError(null);
    const current = begin();
    setView({ kind: 'busy', what: 'page' });
    const image = await doc.renderPage(page);
    if (!current()) return;
    if (image === null) {
      setView({ kind: 'pages', doc, name });
      setError(t('That page could not be drawn.', { ns: 'toasts' }));
      return;
    }
    finish(await onPdfPage(image.src, current), current);
  };

  const submitUrl = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (url.trim() === '') return;
    setError(null);
    const current = begin();
    setView({ kind: 'busy', what: 'url' });
    finish(await onImageUrl(url, current), current);
  };

  const busy = view.kind === 'busy';
  const doc = view.kind === 'pages' ? view.doc : null;

  return (
    <Dialog open={open} onClose={close} title={t('Insert image or PDF', { ns: 'dialogs' })} closeLabel={t('Close', { ns: 'buttons' })} size="md">
      <div className="ae-wb-import">
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPT}
          className="ae-wb-import__file"
          tabIndex={-1}
          aria-label={t('Choose a file', { ns: 'labels' })}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void handleFile(file);
          }}
        />
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            fileInput.current?.click();
          }}
        >
          {t('Choose a file…', { ns: 'buttons' })}
        </Button>
        <p className="ae-wb-import__hint">{t('PNG, JPEG, GIF, WebP or PDF. Images are reduced to fit the board.', { ns: 'labels' })}</p>

        <form
          className="ae-wb-import__row"
          onSubmit={(e) => {
            void submitUrl(e);
          }}
        >
          <label htmlFor={urlId} className="ae-wb-import__label">
            {t('Image address (https)', { ns: 'labels' })}
          </label>
          <input
            id={urlId}
            type="url"
            inputMode="url"
            autoComplete="off"
            className="ae-wb-import__input"
            value={url}
            disabled={busy}
            onChange={(e) => {
              setUrl(e.target.value);
            }}
          />
          <Button type="submit" variant="secondary" disabled={busy || url.trim() === ''}>
            {t('Add image', { ns: 'buttons' })}
          </Button>
        </form>

        {doc && view.kind === 'pages' && (
          <div className="ae-wb-import__pages" role="group" aria-label={t('PDF pages', { ns: 'labels' })}>
            <p className="ae-wb-import__name">{view.name}</p>
            <label htmlFor={pageId} className="ae-wb-import__label">
              {t('Page (1 to {{last}})', { ns: 'labels', vars: { last: doc.numPages } })}
            </label>
            <input
              id={pageId}
              type="number"
              min={1}
              max={doc.numPages}
              step={1}
              className="ae-wb-import__input ae-wb-import__input--page"
              value={page}
              disabled={busy}
              onChange={(e) => {
                const n = Math.trunc(Number(e.target.value));
                setPage(Number.isFinite(n) ? Math.min(doc.numPages, Math.max(1, n)) : 1);
              }}
            />
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                void insertPage(doc, view.name);
              }}
            >
              {t('Insert page', { ns: 'buttons' })}
            </Button>
          </div>
        )}

        <p role="status" className="ae-wb-import__status">
          {view.kind === 'busy' ? t('Working…', { ns: 'labels' }) : ''}
        </p>
        {error !== null && (
          <p role="alert" className="ae-wb-import__error">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

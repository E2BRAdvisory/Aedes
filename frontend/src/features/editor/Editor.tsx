import { Component, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Editor as TipTapEditor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';

import { isSafeEditorLink, loadEditorSession, saveEditorFile, type EditorSession } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { usePeersStore } from '../../store/peersStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { buildExtensions } from './extensions';
import { fragmentToJson, toHtmlDocument, toMarkdown, toPlainText, type ExportOptions } from './serialize';
import { DocumentActions, Toolbar } from './Toolbar';

const EXPORT: ExportOptions = { isSafeLink: isSafeEditorLink };

export interface EditorProps {
  /** Tests (and a caller that owns the session) pass it; otherwise the room's session is loaded on demand. */
  session?: EditorSession;
  /** Called with the TipTap instance once it exists (test seam; the component does not need it). */
  onReady?: (editor: TipTapEditor) => void;
}

/** What the editor shows when React cannot render the document (a hostile or corrupt one): text, and a way out. */
class Boundary extends Component<{ fallback: (reset: () => void) => ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback(() => { this.setState({ failed: false }); }) : this.props.children;
  }
}

/**
 * The shared document (Spatium-adjacent panel): TipTap bound to the room's Yjs session. The session and the editor are
 * created on mount and destroyed on unmount (the room wiring also destroys the session on exit).
 */
export function Editor({ session: provided, onReady }: EditorProps) {
  const { t } = useI18n();
  const [session, setSession] = useState<EditorSession | null>(provided ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (provided) {
      setSession(provided);
      return undefined;
    }
    let cancelled = false;
    loadEditorSession().then(
      (s) => {
        if (!cancelled) setSession(s);
      },
      (e: unknown) => {
        // a load overtaken by the room exit is not an error: the panel is going away
        if (!cancelled && !(e instanceof Error && e.message === 'editor_session_cancelled')) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [provided]);
  if (failed) return <p role="alert" className="ae-editor__notice">{t('The editor could not be loaded.', { ns: 'labels' })}</p>;
  if (!session) return <p role="status" className="ae-editor__notice">{t('Loading the editor…', { ns: 'labels' })}</p>;
  return (
    <Boundary
      fallback={(reset) => (
        <div role="alert" className="ae-editor__notice">
          <p>{t('The document could not be displayed.', { ns: 'labels' })}</p>
          <Button
            variant="secondary"
            onClick={() => {
              session.clear();
              reset();
            }}
          >
            {t('Clear document', { ns: 'buttons' })}
          </Button>
        </div>
      )}
    >
      <EditorSurface session={session} onReady={onReady} />
    </Boundary>
  );
}

/** The identity already on the awareness (set by the session: attested name, derived colour). */
function localUserOf(session: EditorSession, fallbackName: string): { name: string; color: string } {
  const u = (session.awareness.getLocalState() as { user?: { name?: unknown; color?: unknown } } | null)?.user;
  return { name: typeof u?.name === 'string' ? u.name : fallbackName, color: typeof u?.color === 'string' ? u.color : '' };
}

const fileStamp = (): string => new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

function EditorSurface({ session, onReady }: { session: EditorSession; onReady: EditorProps['onReady'] }) {
  const { t } = useI18n();
  const state = useSyncExternalStore(
    (fn) => session.subscribe(fn),
    () => session.state,
    () => session.state,
  );
  const self = usePeersStore((s) => s.self);
  const isPresenter = self?.role === 'host' || self?.role === 'presenter';
  const [linkOpen, setLinkOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [linkPreview, setLinkPreview] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  const labelId = useId();
  const selfName = self?.name ?? '';
  const selfId = self?.peerId ?? '';

  const editor = useEditor(
    {
      extensions: buildExtensions({ session, isSafeLink: isSafeEditorLink, localUser: localUserOf(session, selfName) }),
      editable: state.editable,
      enableContentCheck: true,
      onContentError: () => {
        setBroken(true);
      },
      immediatelyRender: false,
      injectCSS: false,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: {
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-labelledby': labelId,
          class: 'ae-editor__content',
        },
        // pasted HTML is parsed by the closed schema; nothing else (images, files) is accepted
        handleDrop: () => true,
      },
    },
    [session],
  );
  useEffect(() => {
    if (editor) onReady?.(editor);
  }, [editor, onReady]);
  useEffect(() => {
    editor?.setEditable(state.editable);
  }, [editor, state.editable]);
  // the cursor identity: the attested name (the provider replaces whatever a peer sends with it too)
  useEffect(() => {
    if (selfId) session.setLocalUser(selfId, selfName);
  }, [session, selfId, selfName]);

  const lastLocked = useRef(state.locked);
  useEffect(() => {
    if (lastLocked.current !== state.locked) {
      announce(state.locked ? t('Editing locked by a presenter', { ns: 'toasts' }) : t('Editing unlocked', { ns: 'toasts' }), 'polite');
      lastLocked.current = state.locked;
    }
  }, [state.locked, t]);

  const json = () => fragmentToJson(session.fragment);
  const copy = (): void => {
    const text = toPlainText(json());
    const clip = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clip) {
      toastQueue.push({ kind: 'error', message: t('Copy is not available in this browser.', { ns: 'toasts' }) });
      return;
    }
    clip.writeText(text).then(
      () => {
        toastQueue.push({ kind: 'success', message: t('Document copied', { ns: 'toasts' }) });
      },
      () => {
        toastQueue.push({ kind: 'error', message: t('Copy failed.', { ns: 'toasts' }) });
      },
    );
  };
  const save = (kind: 'html' | 'md'): void => {
    const doc = json();
    const stamp = fileStamp();
    if (kind === 'html') saveEditorFile(toHtmlDocument(doc, t('Shared document', { ns: 'labels' }), EXPORT), `aedes-document-${stamp}.html`, 'text/html;charset=utf-8');
    else saveEditorFile(toMarkdown(doc, EXPORT), `aedes-document-${stamp}.md`, 'text/markdown;charset=utf-8');
  };

  return (
    <section className="ae-editor" aria-labelledby={labelId}>
      <h2 id={labelId} className="ae-editor__title">
        {t('Shared document', { ns: 'labels' })}
      </h2>
      {state.locked ? (
        <p role="status" className="ae-editor__notice ae-editor__notice--lock">
          {state.editable ? t('Locked for participants: only presenters can edit.', { ns: 'labels' }) : t('Read-only: a presenter locked this document.', { ns: 'labels' })}
        </p>
      ) : null}
      {state.lockUnverified ? (
        <p role="status" className="ae-editor__notice">
          {t('No presenter is here: a lock set earlier cannot be verified.', { ns: 'labels' })}
        </p>
      ) : null}
      {state.peerOverflow ? (
        <p role="alert" className="ae-editor__notice ae-editor__notice--error">
          {t('A participant has a document too large to send to you: you may not see all of it yet.', { ns: 'labels' })}
        </p>
      ) : null}
      {state.lockLate ? (
        <p role="alert" className="ae-editor__notice ae-editor__notice--lock">
          {t('The lock arrived late: some changes were accepted before it was known.', { ns: 'labels' })}
        </p>
      ) : null}
      {state.localRejected ? (
        <p role="alert" className="ae-editor__notice ae-editor__notice--error">
          {t('Your last change was too large and was not applied.', { ns: 'labels' })}
        </p>
      ) : null}
      {state.limitReached ? (
        <p role="alert" className="ae-editor__notice ae-editor__notice--error">
          {t('The document is too large: remote changes are no longer applied.', { ns: 'labels' })}
        </p>
      ) : null}
      {broken ? (
        <p role="alert" className="ae-editor__notice ae-editor__notice--error">
          {t('Part of the document could not be displayed.', { ns: 'labels' })}
        </p>
      ) : null}
      <Toolbar editor={editor} readOnly={!state.editable} onLink={() => {
          setLinkOpen(true);
        }} />
      <div
        className="ae-editor__page"
        onClickCapture={(e) => {
          // links never navigate by themselves (read-only mode would follow them): the user opens one explicitly below
          const a = (e.target as HTMLElement).closest('a');
          if (a) {
            e.preventDefault();
            const href = a.getAttribute('href');
            setLinkPreview(href !== null && isSafeEditorLink(href) ? href : null);
          }
        }}
      >
        <EditorContent editor={editor} />
      </div>
      {linkPreview ? (
        <p className="ae-editor__link-preview">
          <span className="ae-editor__mono">{linkPreview}</span>{' '}
          <a href={linkPreview} target="_blank" rel="noopener noreferrer nofollow">
            {t('Open link', { ns: 'buttons' })}
          </a>{' '}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setLinkPreview(null);
            }}
          >
            {t('Dismiss', { ns: 'buttons' })}
          </Button>
        </p>
      ) : null}
      <DocumentActions
        canEdit={state.editable}
        isPresenter={isPresenter}
        locked={state.locked}
        onCopy={copy}
        onSaveHtml={() => {
          save('html');
        }}
        onSaveMarkdown={() => {
          save('md');
        }}
        onClear={() => {
          setClearOpen(true);
        }}
        onToggleLock={() => {
          session.setLocked(!state.locked);
        }}
        onOpenForAll={() => {
          session.openForEveryone();
        }}
      />
      <LinkDialog
        open={linkOpen}
        initial={editor?.getAttributes('link')['href'] as string | undefined}
        onClose={() => {
          setLinkOpen(false);
        }}
        onApply={(url) => {
          if (url === null) editor?.chain().focus().extendMarkRange('link').unsetLink().run();
          else editor?.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
          setLinkOpen(false);
        }}
      />
      <Dialog
        open={clearOpen}
        role="alertdialog"
        title={t('Clear the document?', { ns: 'dialogs' })}
        description={t('Everyone in the room will lose the text. This cannot be undone.', { ns: 'dialogs' })}
        closeLabel={t('Close', { ns: 'buttons' })}
        onClose={() => {
          setClearOpen(false);
        }}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setClearOpen(false);
              }}
            >
              {t('Cancel', { ns: 'buttons' })}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (!session.clear()) toastQueue.push({ kind: 'warning', message: t('The document is read-only.', { ns: 'toasts' }) });
                setClearOpen(false);
              }}
            >
              {t('Clear', { ns: 'buttons' })}
            </Button>
          </>
        }
      />
    </section>
  );
}

interface LinkDialogProps {
  open: boolean;
  initial: string | undefined;
  onClose: () => void;
  /** `null` = remove the link. */
  onApply: (url: string | null) => void;
}

function LinkDialog({ open, initial, onClose, onApply }: LinkDialogProps) {
  const { t } = useI18n();
  const ref = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  const id = useId();
  useEffect(() => {
    if (!open) setError(false);
  }, [open]);
  const submit = (): void => {
    const v = (ref.current?.value ?? '').trim();
    if (!isSafeEditorLink(v)) {
      setError(true);
      return;
    }
    onApply(v);
  };
  return (
    <Dialog
      open={open}
      title={t('Link', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={onClose}
      initialFocusRef={ref}
      footer={
        <>
          {initial ? (
            <Button
              variant="secondary"
              onClick={() => {
                onApply(null);
              }}
            >
              {t('Remove link', { ns: 'buttons' })}
            </Button>
          ) : null}
          <Button onClick={submit}>{t('Apply', { ns: 'buttons' })}</Button>
        </>
      }
    >
      <label htmlFor={id} className="ae-editor__field-label">
        {t('Address (https://…)', { ns: 'labels' })}
      </label>
      <input
        id={id}
        ref={ref}
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        defaultValue={initial ?? ''}
        aria-invalid={error}
        aria-describedby={error ? `${id}-err` : undefined}
        className="ae-editor__input"
        onChange={() => {
          setError(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submit();
          }
        }}
      />
      {error ? (
        <p id={`${id}-err`} role="alert" className="ae-editor__error">
          {t('Only public http(s) addresses are allowed.', { ns: 'labels' })}
        </p>
      ) : null}
    </Dialog>
  );
}

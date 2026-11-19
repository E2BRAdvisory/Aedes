import { getEditorSession, isSafeEditorLink, saveEditorFile } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { fragmentToJson, isEmptyDoc, toHtmlDocument, toMarkdown } from './serialize';

/**
 * OQ-7: the document lives only as long as someone holds it, so the LAST holder is asked to save it before leaving.
 * Holders are the peers whose editor is running (their awareness reaches our session), not everyone in the room: a
 * participant who never opened the editor keeps no copy. True when a session exists, the document has text and no
 * other editor is running. Race: if two holders leave at the same moment both may still see the other and neither is
 * asked, or both see none and both are asked; the code leans to asking (an unknown awareness state counts as nobody),
 * because two prompts are better than none.
 */
export function needsSavePrompt(): boolean {
  const session = getEditorSession();
  if (session === null) return false;
  if (session.remoteEditors() > 0) return false;
  return !isEmptyDoc(fragmentToJson(session.fragment));
}

export interface LeaveSavePromptProps {
  open: boolean;
  /** The user saved or chose to leave without saving: the caller performs the exit now. */
  onContinue: () => void;
  /** Stay in the room. */
  onCancel: () => void;
}

/** Dialog of the last leaver: save as HTML or Markdown, leave without saving, or stay. */
export function LeaveSavePrompt({ open, onContinue, onCancel }: LeaveSavePromptProps) {
  const { t } = useI18n();
  const opts = { isSafeLink: isSafeEditorLink };
  const save = (kind: 'html' | 'md'): void => {
    const session = getEditorSession();
    if (session) {
      const doc = fragmentToJson(session.fragment);
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
      if (kind === 'html') saveEditorFile(toHtmlDocument(doc, t('Shared document', { ns: 'labels' }), opts), `aedes-document-${stamp}.html`, 'text/html;charset=utf-8');
      else saveEditorFile(toMarkdown(doc, opts), `aedes-document-${stamp}.md`, 'text/markdown;charset=utf-8');
    }
  };
  return (
    <Dialog
      open={open}
      role="alertdialog"
      title={t('Save the shared document?', { ns: 'dialogs' })}
      description={t('You are the last person here. The document is not stored anywhere and will be lost when you leave.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={onCancel}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            {t('Stay in the room', { ns: 'buttons' })}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              save('md');
              onContinue();
            }}
          >
            {t('Save as Markdown and leave', { ns: 'buttons' })}
          </Button>
          <Button
            onClick={() => {
              save('html');
              onContinue();
            }}
          >
            {t('Save as HTML and leave', { ns: 'buttons' })}
          </Button>
          <Button variant="danger" onClick={onContinue}>
            {t('Leave without saving', { ns: 'buttons' })}
          </Button>
        </>
      }
    />
  );
}

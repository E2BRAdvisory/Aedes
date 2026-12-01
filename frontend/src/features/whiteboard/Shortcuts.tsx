import { useEffect } from 'react';

import { useI18n, type UseI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import type { ToolId } from './constants';
import { resolveShortcut, SHORTCUT_ROWS, type BoardAction, type BoardCommand } from './keymap';

const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="slider"], [role="spinbutton"]';

/** The keyboard belongs to a field, a modal dialog or an open menu: the board's keys stay out of the way. */
export function keyboardIsElsewhere(target: EventTarget | null, doc: Document = document): boolean {
  const el = target instanceof Element ? target : doc.activeElement;
  if (el?.closest(TYPING)) return true;
  return doc.querySelector('[aria-modal="true"], [role="menu"]') !== null;
}

export interface ShortcutsProps {
  /** The board is open: the keys are live. */
  active: boolean;
  /** Runs an action; `true` when it did something (the key is then consumed). */
  run: (action: BoardAction) => boolean;
}

/**
 * ONE keydown listener on the document while the board is open (removed when it closes or unmounts). It never acts in a field
 * (a text being typed on the canvas lives in Fabric's hidden textarea: a field too), in a dialog or a menu, during IME
 * composition, or with Alt; plain keys are the digits and f t n i g (the room's own letters are left alone, see `shortcuts.ts`).
 */
export function Shortcuts({ active, run }: ShortcutsProps) {
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || keyboardIsElsewhere(e.target)) return;
      const action = resolveShortcut(e);
      if (action === null) return;
      if (run(action)) e.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [active, run]);
  return null;
}

function toolLabel(tool: ToolId, t: UseI18n['t']): string {
  switch (tool) {
    case 'select':
      return t('Select', { ns: 'tooltips' });
    case 'pencil':
      return t('Pencil', { ns: 'tooltips' });
    case 'vanishing':
      return t('Vanishing pen', { ns: 'tooltips' });
    case 'eraser':
      return t('Eraser', { ns: 'tooltips' });
    case 'line':
      return t('Line', { ns: 'tooltips' });
    case 'arrow':
      return t('Arrow', { ns: 'tooltips' });
    case 'rect':
      return t('Rectangle', { ns: 'tooltips' });
    case 'diamond':
      return t('Diamond', { ns: 'tooltips' });
    case 'triangle':
      return t('Triangle', { ns: 'tooltips' });
    case 'circle':
      return t('Circle', { ns: 'tooltips' });
    case 'frame':
      return t('Frame', { ns: 'tooltips' });
    case 'text':
      return t('Text', { ns: 'tooltips' });
    case 'note':
      return t('Sticky note', { ns: 'tooltips' });
  }
}

function commandLabel(command: BoardCommand, t: UseI18n['t']): string {
  switch (command) {
    case 'undo':
      return t('Undo', { ns: 'tooltips' });
    case 'redo':
      return t('Redo', { ns: 'tooltips' });
    case 'group':
      return t('Group', { ns: 'tooltips' });
    case 'ungroup':
      return t('Ungroup', { ns: 'tooltips' });
    case 'clone':
      return t('Duplicate', { ns: 'tooltips' });
    case 'delete':
      return t('Delete', { ns: 'tooltips' });
    case 'grid':
      return t('Show or hide the grid', { ns: 'tooltips' });
    case 'image':
      return t('Insert image or PDF', { ns: 'tooltips' });
    case 'save':
      return t('Save as PNG', { ns: 'tooltips' });
    case 'help':
      return t('Keyboard shortcuts', { ns: 'tooltips' });
    case 'escape':
      return t('Back to selection', { ns: 'tooltips' });
  }
}

export interface ShortcutHelpProps {
  open: boolean;
  onClose: () => void;
}

/** The list of the board's keys. Modifier keys are written for Windows and Linux; on macOS Cmd takes the place of Ctrl. */
export function ShortcutHelp({ open, onClose }: ShortcutHelpProps) {
  const { t } = useI18n();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('Whiteboard shortcuts', { ns: 'dialogs' })}
      description={t('On macOS use Cmd instead of Ctrl. Keys do not work while you type in a field.', { ns: 'dialogs' })}
      closeLabel={t('Close', { ns: 'buttons' })}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {t('Close', { ns: 'buttons' })}
        </Button>
      }
    >
      <table className="ae-wb-help">
        <tbody>
          {SHORTCUT_ROWS.map((row) => (
            <tr key={row.keys}>
              <th scope="row" className="ae-wb-help__keys">
                <kbd>{row.keys}</kbd>
              </th>
              <td>{row.action.kind === 'tool' ? toolLabel(row.action.tool, t) : commandLabel(row.action.command, t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}

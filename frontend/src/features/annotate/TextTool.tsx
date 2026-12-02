import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';

import type { AnnotationsApi, Pt, Rect, Size, TextItem } from '../../app/services';
import { useI18n } from '../../i18n/react';
import type { TextBody } from '../../core/signaling/protocol.gen';
import { AnnotateFontSizes, AnnotateRotations, AnnotateTextMaxLen, AnnotateBoxWidthMax, AnnotateBoxWidthMin } from '../../core/signaling/protocol.gen';
import { Button, Slider } from '../../ui';
import { Swatch, colorName } from './Swatch';
import { PALETTE } from './tools/palette';

export interface TextToolProps {
  api: AnnotationsApi;
  owner: string;
  /** A new text goes here (normalised over the content)… */
  at?: Pt;
  /** …or this one is edited. */
  edit?: TextItem;
  /** Content rectangle and container, in pixels: where the panel is put. */
  rect: Rect;
  container: Size;
  /** Colour of a new text (the colour of the toolbar). */
  color: string;
  onClose: () => void;
  onFailed: (code: string) => void;
}

const PANEL_W = 320;
const PANEL_H = 330;
const codePoints = (s: string): number => Array.from(s).length;

/**
 * Editor of a text annotation: the text, size, bold/italic/underline/strike-through, alignment, colour, background, rotation and the
 * width of the box. What is typed is shown to the others as a draft (`annotate.text.draft`) and becomes the annotation on Save
 * (`create`, or `update` with the whole body when editing). Escape or Cancel withdraws the draft. It is a dialog-like panel: the text
 * field has focus when it opens, Ctrl/Cmd+Enter saves, Escape cancels. The text is plain text, in a `<textarea>`: never markup.
 */
export function TextTool({ api, owner, at, edit, rect, container, color, onClose, onFailed }: TextToolProps) {
  const { t } = useI18n();
  const [id] = useState(() => edit?.id ?? api.newId());
  const origin = edit !== undefined ? { x: edit.body.x, y: edit.body.y } : (at ?? { x: 0, y: 0 });
  const [body, setBody] = useState<TextBody>(
    () =>
      edit?.body ?? { text: '', x: origin.x, y: origin.y, color, fontSize: 20, bold: false, italic: false, underline: false, strikethrough: false, boxWidth: 0.3, textAlign: 'left', backgroundColor: 'transparent', rotation: 0 },
  );
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);

  useLayoutEffect(() => {
    const px = rect.x + origin.x * rect.width;
    const py = rect.y + origin.y * rect.height;
    const x = Math.max(0, Math.min(container.width - PANEL_W, px));
    const y = Math.max(0, Math.min(container.height - PANEL_H, py + 24));
    panel.current?.style.setProperty('--ae-text-x', `${String(Math.round(x))}px`);
    panel.current?.style.setProperty('--ae-text-y', `${String(Math.round(y))}px`);
  }, [rect, container, origin.x, origin.y]);

  useEffect(() => {
    field.current?.focus();
  }, []);

  // closed without saving (Cancel, Escape, the overlay goes away): the others stop seeing the draft
  useEffect(
    () => () => {
      if (!done.current) api.withdrawDraft(owner, id, { ...body, text: '' });
    },
    // the cleanup must see the last body only for its position; the draft is withdrawn by id
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, owner, id],
  );

  const change = (patch: Partial<TextBody>): void => {
    const next = { ...body, ...patch };
    setBody(next);
    api.draftText(owner, id, next);
  };

  const onText = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    const v = e.target.value;
    change({ text: codePoints(v) > AnnotateTextMaxLen ? Array.from(v).slice(0, AnnotateTextMaxLen).join('') : v });
  };

  const cancel = (): void => {
    onClose();
  };

  const save = (): void => {
    if (busy) return;
    if (body.text.trim() === '') {
      cancel();
      return;
    }
    setBusy(true);
    const run = edit !== undefined ? api.updateText(owner, id, body) : api.createText(owner, body, id);
    void run.then((r) => {
      setBusy(false);
      if (r.ok) {
        done.current = true;
        onClose();
      } else onFailed(r.code);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    } else if (e.key === 'Tab') {
      // focus trap: Tab and Shift+Tab walk the controls of the panel and wrap around, they never leave it
      const items = [...(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), select, textarea, input, [tabindex]:not([tabindex="-1"])') ?? [])];
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !items.includes(active as HTMLElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !items.includes(active as HTMLElement))) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      save();
    }
  };

  const toggle = (key: 'bold' | 'italic' | 'underline' | 'strikethrough', label: string, glyph: string) => (
    <button
      type="button"
      className="ae-annotate__toggle"
      aria-pressed={body[key]}
      aria-label={label}
      onClick={() => {
        change({ [key]: !body[key] });
      }}
    >
      {glyph}
    </button>
  );

  return (
    <div ref={panel} className="ae-annotate__text" role="dialog" aria-label={t('Annotation text', { ns: 'labels' })} onKeyDown={onKeyDown}>
      <textarea
        ref={field}
        className="ae-annotate__textarea"
        aria-label={t('Text of the annotation', { ns: 'labels' })}
        value={body.text}
        rows={3}
        onChange={onText}
      />
      <p className="ae-annotate__count" aria-live="off">
        {codePoints(body.text)} / {AnnotateTextMaxLen}
      </p>
      <div className="ae-annotate__row" role="group" aria-label={t('Text style', { ns: 'labels' })}>
        <select className="ae-annotate__select" aria-label={t('Font size', { ns: 'labels' })} value={body.fontSize} onChange={(e) => { change({ fontSize: Number(e.target.value) as TextBody['fontSize'] }); }}>
          {AnnotateFontSizes.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {toggle('bold', t('Bold', { ns: 'buttons' }), 'B')}
        {toggle('italic', t('Italic', { ns: 'buttons' }), 'I')}
        {toggle('underline', t('Underline', { ns: 'buttons' }), 'U')}
        {toggle('strikethrough', t('Strikethrough', { ns: 'buttons' }), 'S')}
        <select className="ae-annotate__select" aria-label={t('Alignment', { ns: 'labels' })} value={body.textAlign} onChange={(e) => { change({ textAlign: e.target.value as TextBody['textAlign'] }); }}>
          <option value="left">{t('Left', { ns: 'labels' })}</option>
          <option value="center">{t('Center', { ns: 'labels' })}</option>
          <option value="right">{t('Right', { ns: 'labels' })}</option>
        </select>
        <select className="ae-annotate__select" aria-label={t('Rotation', { ns: 'labels' })} value={body.rotation} onChange={(e) => { change({ rotation: Number(e.target.value) as TextBody['rotation'] }); }}>
          {AnnotateRotations.map((n) => (
            <option key={n} value={n}>
              {n}°
            </option>
          ))}
        </select>
      </div>
      <div className="ae-annotate__row" role="radiogroup" aria-label={t('Text color', { ns: 'labels' })}>
        {PALETTE.map((c) => (
          <Swatch key={c.id} value={c.hex} label={colorName(t, c.id)} selected={body.color === c.hex} onSelect={() => { change({ color: c.hex }); }} />
        ))}
      </div>
      <div className="ae-annotate__row" role="radiogroup" aria-label={t('Background', { ns: 'labels' })}>
        <Swatch value="transparent" label={t('No background', { ns: 'labels' })} selected={body.backgroundColor === 'transparent'} onSelect={() => { change({ backgroundColor: 'transparent' }); }} />
        {PALETTE.map((c) => (
          <Swatch key={c.id} value={c.hex} label={t('Background {{colour}}', { ns: 'labels', vars: { colour: colorName(t, c.id) } })} selected={body.backgroundColor === c.hex} onSelect={() => { change({ backgroundColor: c.hex }); }} />
        ))}
      </div>
      <Slider
        label={t('Box width', { ns: 'labels' })}
        min={AnnotateBoxWidthMin}
        max={AnnotateBoxWidthMax}
        step={0.01}
        value={body.boxWidth}
        onValueChange={(v) => {
          change({ boxWidth: Math.round(v * 100) / 100 });
        }}
      />
      <div className="ae-annotate__row ae-annotate__row--end">
        <Button variant="ghost" size="sm" onClick={cancel}>
          {t('Cancel', { ns: 'buttons' })}
        </Button>
        <Button variant="primary" size="sm" onClick={save} disabled={busy}>
          {edit !== undefined ? t('Update text', { ns: 'buttons' }) : t('Add text', { ns: 'buttons' })}
        </Button>
      </div>
    </div>
  );
}

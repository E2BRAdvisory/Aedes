import { useLayoutEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

import type { AnnotationsApi, ScreenView } from '../../app/services';
import { useI18n, type UseI18n } from '../../i18n/react';
import { IconButton, Switch, Tooltip } from '../../ui';
import { PencilIcon, TrashIcon, XIcon } from '../../ui/icons';
import { ExportButtons, type ExportButtonsProps } from './Export';
import {
  ArrowToolIcon, CircleToolIcon, DiamondIcon, EraserIcon, EyeIcon, EyeOffIcon, GripIcon, HighlighterIcon, LaserIcon, NextIcon, RectangleIcon, RedoIcon, SelectIcon, TextToolIcon, UndoIcon, VanishingIcon,
} from './icons';
import { Swatch, colorName } from './Swatch';
import { PALETTE } from './tools/palette';
import { TOOL_IDS, WIDTHS, type ToolId, type WidthName } from './tools/types';

const TOOL_ICONS: Record<ToolId, (p: { size?: number }) => React.ReactElement> = {
  select: SelectIcon,
  pencil: PencilIcon,
  highlighter: HighlighterIcon,
  vanishing: VanishingIcon,
  laser: LaserIcon,
  circle: CircleToolIcon,
  rectangle: RectangleIcon,
  diamond: DiamondIcon,
  arrow: ArrowToolIcon,
  text: TextToolIcon,
  eraser: EraserIcon,
};

export function toolLabel(t: UseI18n['t'], id: ToolId): string {
  switch (id) {
    case 'select':
      return t('Select and move', { ns: 'tooltips' });
    case 'pencil':
      return t('Pencil', { ns: 'tooltips' });
    case 'highlighter':
      return t('Highlighter', { ns: 'tooltips' });
    case 'vanishing':
      return t('Vanishing ink', { ns: 'tooltips' });
    case 'laser':
      return t('Laser pointer', { ns: 'tooltips' });
    case 'circle':
      return t('Circle', { ns: 'tooltips' });
    case 'rectangle':
      return t('Rectangle', { ns: 'tooltips' });
    case 'diamond':
      return t('Diamond', { ns: 'tooltips' });
    case 'arrow':
      return t('Arrow', { ns: 'tooltips' });
    case 'text':
      return t('Text', { ns: 'tooltips' });
    case 'eraser':
      return t('Eraser (your own annotations)', { ns: 'tooltips' });
  }
}

export interface ToolbarProps {
  api: AnnotationsApi;
  owner: string;
  view: ScreenView;
  tool: ToolId;
  onTool: (tool: ToolId) => void;
  color: string;
  onColor: (hex: string) => void;
  width: WidthName;
  onWidth: (w: WidthName) => void;
  hidden: boolean;
  onHidden: (hidden: boolean) => void;
  /** The local user may draw on this screen now (shared, and the owner allows it or it is the owner). */
  canDraw: boolean;
  onClear: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelectNext: () => void;
  onClose: () => void;
  /** The owner switch (`annotate.permissions`). */
  onAllowed: (allowed: boolean) => void;
  exportProps: Pick<ExportButtonsProps, 'video' | 'theme' | 'background' | 'deps'>;
}

const STEP_PX = 16;

/**
 * Toolbar of the annotations: tools, colour, width, undo/redo, hide, clear, export, the owner switch and a close button. It is a
 * `role="toolbar"`: arrow keys, Home and End move between its controls. It can be dragged by its handle with the pointer or, with the
 * handle focused, with the arrow keys (Home puts it back); it stays inside the overlay.
 */
export function AnnotateToolbar(p: ToolbarProps) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const offset = useRef({ x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number; ox: number; oy: number; id: number } | null>(null);
  const subscribeHistory = useMemo(() => (l: () => void) => p.api.subscribeHistory(l), [p.api]);
  const history = useSyncExternalStore(subscribeHistory, () => p.api.history(p.owner));
  const isOwner = p.api.isOwner(p.owner);

  const apply = (x: number, y: number): void => {
    const el = root.current;
    const host = el?.parentElement ?? null;
    if (el === null || host === null) return;
    // the toolbar stays inside the overlay: limits come from where it would sit with no offset
    const h = host.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const baseLeft = r.left - offset.current.x;
    const baseTop = r.top - offset.current.y;
    const nx = Math.min(Math.max(x, h.left - baseLeft), h.right - baseLeft - r.width);
    const ny = Math.min(Math.max(y, h.top - baseTop), h.bottom - baseTop - r.height);
    offset.current = { x: Number.isFinite(nx) ? nx : 0, y: Number.isFinite(ny) ? ny : 0 };
    el.style.setProperty('--ae-tb-x', `${String(Math.round(offset.current.x))}px`);
    el.style.setProperty('--ae-tb-y', `${String(Math.round(offset.current.y))}px`);
  };

  useLayoutEffect(() => {
    root.current?.style.setProperty('--ae-tb-x', '0px');
    root.current?.style.setProperty('--ae-tb-y', '0px');
  }, []);

  const onHandleDown = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    drag.current = { px: e.clientX, py: e.clientY, ox: offset.current.x, oy: offset.current.y, id: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = drag.current;
    if (d?.id !== e.pointerId) return;
    apply(d.ox + e.clientX - d.px, d.oy + e.clientY - d.py);
  };
  const onHandleUp = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };
  const onHandleKey = (e: KeyboardEvent<HTMLButtonElement>): void => {
    const step = e.shiftKey ? STEP_PX * 4 : STEP_PX;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const m = moves[e.key];
    if (m !== undefined) {
      e.preventDefault();
      e.stopPropagation(); // arrow keys on the handle move the toolbar, they do not walk the toolbar
      apply(offset.current.x + m[0], offset.current.y + m[1]);
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      apply(0, 0);
    }
  };

  /** Arrow keys, Home and End walk the controls of the toolbar. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), select, [role="switch"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const rtl = root.current !== null && root.current.closest('[dir="rtl"]') !== null;
    const forward = e.key === (rtl ? 'ArrowLeft' : 'ArrowRight');
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (forward ? 1 : -1) + items.length) % items.length;
    e.preventDefault();
    items[next]?.focus();
  };

  const tip = (label: string, el: React.ReactElement<{ 'aria-label'?: string }>) => <Tooltip content={label}>{el}</Tooltip>;

  return (
    <div ref={root} className="ae-annotate__toolbar" role="toolbar" aria-label={t('Annotation tools', { ns: 'labels' })} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="ae-annotate__handle"
        aria-label={t('Move the toolbar (arrow keys move it, Home resets it)', { ns: 'labels' })}
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
        onKeyDown={onHandleKey}
      >
        <GripIcon size={16} />
      </button>
      <div className="ae-annotate__group" role="group" aria-label={t('Tools', { ns: 'labels' })}>
        {TOOL_IDS.map((id) => {
          const Icon = TOOL_ICONS[id];
          const label = toolLabel(t, id);
          // the drawing tools need the permission; select and eraser still work on the user's own annotations
          const needsDraw = id !== 'select' && id !== 'eraser';
          return (
            <span key={id}>
              {tip(
                label,
                <IconButton label={label} icon={<Icon size={18} />} pressed={p.tool === id} disabled={needsDraw && !p.canDraw} onClick={() => { p.onTool(id); }} />,
              )}
            </span>
          );
        })}
      </div>
      <div className="ae-annotate__group" role="radiogroup" aria-label={t('Color', { ns: 'labels' })}>
        {PALETTE.map((c) => (
          <Swatch key={c.id} value={c.hex} label={colorName(t, c.id)} selected={p.color === c.hex} onSelect={() => { p.onColor(c.hex); }} />
        ))}
      </div>
      <div className="ae-annotate__group" role="radiogroup" aria-label={t('Line width', { ns: 'labels' })}>
        {(Object.keys(WIDTHS) as WidthName[]).map((w) => (
          <button
            key={w}
            type="button"
            role="radio"
            aria-checked={p.width === w}
            aria-label={w === 'thin' ? t('Thin line', { ns: 'labels' }) : w === 'medium' ? t('Medium line', { ns: 'labels' }) : t('Thick line', { ns: 'labels' })}
            className={`ae-annotate__width ae-annotate__width--${w}`}
            onClick={() => {
              p.onWidth(w);
            }}
          >
            <span aria-hidden="true" />
          </button>
        ))}
      </div>
      <div className="ae-annotate__group" role="group" aria-label={t('Actions', { ns: 'labels' })}>
        {tip(t('Undo (Ctrl+Z)', { ns: 'tooltips' }), <IconButton label={t('Undo', { ns: 'buttons' })} icon={<UndoIcon size={18} />} disabled={(history & 1) === 0} onClick={p.onUndo} />)}
        {tip(t('Redo (Ctrl+Y)', { ns: 'tooltips' }), <IconButton label={t('Redo', { ns: 'buttons' })} icon={<RedoIcon size={18} />} disabled={(history & 2) === 0} onClick={p.onRedo} />)}
        {tip(
          p.hidden ? t('Show annotations', { ns: 'tooltips' }) : t('Hide annotations', { ns: 'tooltips' }),
          <IconButton label={p.hidden ? t('Show annotations', { ns: 'buttons' }) : t('Hide annotations', { ns: 'buttons' })} icon={p.hidden ? <EyeOffIcon size={18} /> : <EyeIcon size={18} />} onClick={() => { p.onHidden(!p.hidden); }} />,
        )}
        {p.tool === 'select' &&
          tip(t('Select the next annotation', { ns: 'tooltips' }), <IconButton label={t('Select next annotation', { ns: 'buttons' })} icon={<NextIcon size={18} />} onClick={p.onSelectNext} />)}
        {tip(
          isOwner ? t('Clear all annotations', { ns: 'tooltips' }) : t('Clear my drawings', { ns: 'tooltips' }),
          <IconButton tone="danger" label={isOwner ? t('Clear all annotations', { ns: 'buttons' }) : t('Clear my drawings', { ns: 'buttons' })} icon={<TrashIcon size={18} />} onClick={p.onClear} />,
        )}
        <ExportButtons view={p.view} {...p.exportProps} />
      </div>
      {isOwner && (
        <Switch
          checked={p.view.allowed}
          onCheckedChange={p.onAllowed}
          label={t('Let others annotate', { ns: 'labels' })}
        />
      )}
      {!isOwner && !p.view.allowed && <p className="ae-annotate__notice">{t('The presenter turned annotations off.', { ns: 'labels' })}</p>}
      <IconButton label={t('Stop annotating', { ns: 'buttons' })} icon={<XIcon size={18} />} onClick={p.onClose} />
    </div>
  );
}

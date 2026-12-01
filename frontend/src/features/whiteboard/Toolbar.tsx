import { useCallback, type ReactNode } from 'react';

import { useI18n, type UseI18n } from '../../i18n/react';
import { Menu, MenuItem, MenuSeparator } from '../../ui/Menu';
import { CopyIcon, DownloadIcon, EllipsisIcon, LockIcon, MaximizeIcon, MinimizeIcon, PencilIcon, TrashIcon, XIcon } from '../../ui/icons';
import { BOARD_COLORS, FILL_COLORS, INK_COLORS, NOTE_COLORS, type ToolId, type ToolStyle } from './constants';
import type { ControllerState } from './controller';
import {
  ArrowShapeIcon,
  BoardClearIcon,
  CircleIcon,
  DiamondIcon,
  EraserIcon,
  EyeIcon,
  FrameIcon,
  GridIcon,
  GroupIcon,
  HelpIcon,
  ImageIcon,
  LineIcon,
  NoteIcon,
  PaletteIcon,
  RectIcon,
  RedoIcon,
  SelectIcon,
  TextIcon,
  TriangleIcon,
  UndoIcon,
  UngroupIcon,
  UnlockIcon,
  VanishingPenIcon,
} from './icons';
import { useRovingToolbar } from './roving';

/** What the toolbar asks of the canvas controller. */
export interface ToolbarCommands {
  setTool: (id: ToolId) => void;
  setStyle: (change: Partial<ToolStyle>) => void;
  undo: () => void;
  redo: () => void;
  group: () => void;
  ungroup: () => void;
  clone: () => void;
  remove: () => void;
  openImport: () => void;
  toggleGrid: () => void;
  savePng: () => void;
  toggleFullscreen: () => void;
  showHelp: () => void;
}

/** Presenter commands (`wb.action`); absent for everybody else. */
export interface RoomActions {
  undo: () => void;
  redo: () => void;
  clear: () => void;
  toggleLock: () => void;
  toggleNames: () => void;
  setBackground: (color: string) => void;
  close: () => void;
}

export interface ToolbarProps {
  state: ControllerState;
  commands: ToolbarCommands;
  roomActions: RoomActions | null;
  room: { locked: boolean; participantNames: boolean; bg: string | null };
  view: { grid: boolean; fullscreen: boolean; fullscreenSupported: boolean };
  /** Narrow board: the less used actions move into a menu. */
  compact: boolean;
}

/** An action that is a button on a wide toolbar and an item of the "More" menu on a narrow one. */
interface ActionSpec {
  id: string;
  label: string;
  icon: ReactNode;
  run: () => void;
  disabled?: boolean;
  tone?: 'danger';
}

/** Colour names are the same words as in the editor's palette (`labels`): one translation each. */
function colorName(hex: string, t: UseI18n['t']): string {
  switch (hex.toUpperCase()) {
    case '#121417':
      return t('Slate', { ns: 'labels' });
    case '#F2EFE9':
      return t('Travertine', { ns: 'labels' });
    case '#389882':
      return t('Green', { ns: 'labels' });
    case '#C86D51':
      return t('Terracotta', { ns: 'labels' });
    case '#D99B52':
      return t('Ochre', { ns: 'labels' });
    case '#A39E93':
      return t('Grey', { ns: 'labels' });
    case '#2E5E8C':
      return t('Blue', { ns: 'labels' });
    case '#7A4E8A':
      return t('Violet', { ns: 'labels' });
    case '#1C2026':
      return t('Dark stone', { ns: 'labels' });
    case '#FFFFFF':
      return t('White', { ns: 'labels' });
    case '#E7E3DA':
      return t('Stone', { ns: 'labels' });
    case '#DDEBE5':
      return t('Mint', { ns: 'labels' });
    case '#F3DD8A':
      return t('Yellow', { ns: 'labels' });
    case '#E9C98F':
      return t('Sand', { ns: 'labels' });
    case '#BFDCCF':
      return t('Sage', { ns: 'labels' });
    case '#E3B7A6':
      return t('Rose', { ns: 'labels' });
    default:
      return hex;
  }
}

/** A colour chip. The colour is DATA of the drawing (not a theme colour): it reaches the CSS as a custom property, set through the CSSOM. */
function Swatch({ color, label, pressed, disabled, onPick }: { color: string | null; label: string; pressed: boolean; disabled: boolean; onPick: () => void }) {
  const paint = useCallback(
    (el: HTMLButtonElement | null) => {
      if (el && color !== null) el.style.setProperty('--ae-wb-swatch', color);
    },
    [color],
  );
  return (
    <button
      ref={paint}
      type="button"
      data-ae-tb=""
      className={color === null ? 'ae-wb__swatch ae-wb__swatch--none' : 'ae-wb__swatch'}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onPick}
    />
  );
}

function ColorInput({ label, value, disabled, onChange }: { label: string; value: string; disabled: boolean; onChange: (hex: string) => void }) {
  return (
    <input
      type="color"
      data-ae-tb=""
      className="ae-wb__color-input"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    />
  );
}

export function Toolbar({ state, commands, roomActions, room, view, compact }: ToolbarProps) {
  const { t } = useI18n();
  const roving = useRovingToolbar();
  const off = state.readOnly;
  const noteActive = state.tool === 'note';
  const fills = noteActive ? NOTE_COLORS : FILL_COLORS;

  const tools: { id: ToolId; label: string; icon: ReactNode; key: string }[] = [
    { id: 'select', label: t('Select', { ns: 'tooltips' }), icon: <SelectIcon />, key: '1' },
    { id: 'pencil', label: t('Pencil', { ns: 'tooltips' }), icon: <PencilIcon />, key: '2' },
    { id: 'vanishing', label: t('Vanishing pen', { ns: 'tooltips' }), icon: <VanishingPenIcon />, key: '3' },
    { id: 'eraser', label: t('Eraser', { ns: 'tooltips' }), icon: <EraserIcon />, key: '4' },
    { id: 'line', label: t('Line', { ns: 'tooltips' }), icon: <LineIcon />, key: '5' },
    { id: 'arrow', label: t('Arrow', { ns: 'tooltips' }), icon: <ArrowShapeIcon />, key: '6' },
    { id: 'rect', label: t('Rectangle', { ns: 'tooltips' }), icon: <RectIcon />, key: '7' },
    { id: 'diamond', label: t('Diamond', { ns: 'tooltips' }), icon: <DiamondIcon />, key: '8' },
    { id: 'triangle', label: t('Triangle', { ns: 'tooltips' }), icon: <TriangleIcon />, key: '9' },
    { id: 'circle', label: t('Circle', { ns: 'tooltips' }), icon: <CircleIcon />, key: '0' },
    { id: 'frame', label: t('Frame', { ns: 'tooltips' }), icon: <FrameIcon />, key: 'F' },
    { id: 'text', label: t('Text', { ns: 'tooltips' }), icon: <TextIcon />, key: 'T' },
    { id: 'note', label: t('Sticky note', { ns: 'tooltips' }), icon: <NoteIcon />, key: 'N' },
  ];
  const sizes: { size: 0 | 1 | 2; label: string; glyph: string }[] = [
    { size: 0, label: t('Thin', { ns: 'tooltips' }), glyph: 'S' },
    { size: 1, label: t('Medium', { ns: 'tooltips' }), glyph: 'M' },
    { size: 2, label: t('Thick', { ns: 'tooltips' }), glyph: 'L' },
  ];

  const hasSelection = state.selection !== 'none';
  // secondary actions: inline on a wide toolbar, in the "More" menu on a narrow one
  const secondary: ActionSpec[] = [
    { id: 'group', label: t('Group', { ns: 'tooltips' }), icon: <GroupIcon />, run: commands.group, disabled: off || state.selection !== 'many' },
    { id: 'ungroup', label: t('Ungroup', { ns: 'tooltips' }), icon: <UngroupIcon />, run: commands.ungroup, disabled: off || state.selection !== 'group' },
    { id: 'clone', label: t('Duplicate', { ns: 'tooltips' }), icon: <CopyIcon />, run: commands.clone, disabled: off || !hasSelection },
    { id: 'image', label: t('Insert image or PDF', { ns: 'tooltips' }), icon: <ImageIcon />, run: commands.openImport, disabled: off },
    { id: 'grid', label: view.grid ? t('Hide grid', { ns: 'tooltips' }) : t('Show grid', { ns: 'tooltips' }), icon: <GridIcon />, run: commands.toggleGrid },
    { id: 'save', label: t('Save as PNG', { ns: 'tooltips' }), icon: <DownloadIcon />, run: commands.savePng },
    ...(view.fullscreenSupported
      ? [
          {
            id: 'fullscreen',
            label: view.fullscreen ? t('Leave full screen', { ns: 'tooltips' }) : t('Full screen', { ns: 'tooltips' }),
            icon: view.fullscreen ? <MinimizeIcon /> : <MaximizeIcon />,
            run: commands.toggleFullscreen,
          },
        ]
      : []),
    { id: 'help', label: t('Keyboard shortcuts', { ns: 'tooltips' }), icon: <HelpIcon />, run: commands.showHelp },
  ];
  const presenter: ActionSpec[] = roomActions
    ? [
        { id: 'room-undo', label: t('Undo for everyone', { ns: 'tooltips' }), icon: <UndoIcon />, run: roomActions.undo },
        { id: 'room-redo', label: t('Redo for everyone', { ns: 'tooltips' }), icon: <RedoIcon />, run: roomActions.redo },
        { id: 'clear', label: t('Clear the board', { ns: 'tooltips' }), icon: <BoardClearIcon />, run: roomActions.clear, tone: 'danger' },
        {
          id: 'lock',
          label: room.locked ? t('Unlock the board', { ns: 'tooltips' }) : t('Lock the board', { ns: 'tooltips' }),
          icon: room.locked ? <UnlockIcon /> : <LockIcon />,
          run: roomActions.toggleLock,
        },
        {
          id: 'names',
          label: room.participantNames ? t('Hide pointer names', { ns: 'tooltips' }) : t('Show pointer names', { ns: 'tooltips' }),
          icon: <EyeIcon />,
          run: roomActions.toggleNames,
        },
        { id: 'close', label: t('Close the board for everyone', { ns: 'tooltips' }), icon: <XIcon />, run: roomActions.close, tone: 'danger' },
      ]
    : [];

  const button = (a: ActionSpec) => (
    <button
      key={a.id}
      type="button"
      data-ae-tb=""
      data-action={a.id}
      className={a.tone === 'danger' ? 'ae-wb__tool ae-wb__tool--danger' : 'ae-wb__tool'}
      aria-label={a.label}
      title={a.label}
      disabled={a.disabled === true}
      onClick={a.run}
    >
      {a.icon}
    </button>
  );

  return (
    <div
      ref={roving.ref}
      role="toolbar"
      aria-label={t('Whiteboard tools', { ns: 'labels' })}
      aria-orientation="horizontal"
      className="ae-wb__toolbar"
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      <div role="group" aria-label={t('Tools', { ns: 'labels' })} className="ae-wb__group">
        {tools.map((tool) => (
          <button
            key={tool.id}
            type="button"
            data-ae-tb=""
            data-tool={tool.id}
            className="ae-wb__tool"
            aria-label={tool.label}
            aria-keyshortcuts={tool.key}
            title={`${tool.label} (${tool.key})`}
            aria-pressed={state.tool === tool.id}
            disabled={off}
            onClick={() => {
              commands.setTool(tool.id);
            }}
          >
            {tool.icon}
          </button>
        ))}
      </div>

      <div role="group" aria-label={t('Colours and size', { ns: 'labels' })} className="ae-wb__group">
        <span className="ae-wb__group-label" aria-hidden="true">
          <PaletteIcon size={16} />
        </span>
        {INK_COLORS.map((c) => (
          <Swatch
            key={`ink-${c}`}
            color={c}
            label={t('Line colour: {{name}}', { ns: 'tooltips', vars: { name: colorName(c, t) } })}
            pressed={state.style.stroke.toUpperCase() === c.toUpperCase()}
            disabled={off}
            onPick={() => {
              commands.setStyle({ stroke: c });
            }}
          />
        ))}
        <ColorInput
          label={t('Custom line colour', { ns: 'tooltips' })}
          value={state.style.stroke}
          disabled={off}
          onChange={(hex) => {
            commands.setStyle({ stroke: hex });
          }}
        />
        <span className="ae-wb__separator" aria-hidden="true" />
        <Swatch
          color={null}
          label={t('No fill', { ns: 'tooltips' })}
          pressed={state.style.fill === null}
          disabled={off || noteActive}
          onPick={() => {
            commands.setStyle({ fill: null });
          }}
        />
        {fills.map((c) => (
          <Swatch
            key={`fill-${c}`}
            color={c}
            label={t('Fill colour: {{name}}', { ns: 'tooltips', vars: { name: colorName(c, t) } })}
            pressed={state.style.fill?.toUpperCase() === c.toUpperCase()}
            disabled={off}
            onPick={() => {
              commands.setStyle({ fill: c });
            }}
          />
        ))}
        {!noteActive && (
          <ColorInput
            label={t('Custom fill colour', { ns: 'tooltips' })}
            value={state.style.fill ?? '#FFFFFF'}
            disabled={off}
            onChange={(hex) => {
              commands.setStyle({ fill: hex });
            }}
          />
        )}
        <span className="ae-wb__separator" aria-hidden="true" />
        {sizes.map((s) => (
          <button
            key={s.size}
            type="button"
            data-ae-tb=""
            data-size={s.size}
            className="ae-wb__tool ae-wb__tool--text"
            aria-label={s.label}
            aria-pressed={state.style.size === s.size}
            disabled={off}
            onClick={() => {
              commands.setStyle({ size: s.size });
            }}
          >
            {s.glyph}
          </button>
        ))}
      </div>

      <div role="group" aria-label={t('Edit', { ns: 'labels' })} className="ae-wb__group">
        {button({ id: 'undo', label: t('Undo', { ns: 'tooltips' }), icon: <UndoIcon />, run: commands.undo, disabled: off || !state.canUndo })}
        {button({ id: 'redo', label: t('Redo', { ns: 'tooltips' }), icon: <RedoIcon />, run: commands.redo, disabled: off || !state.canRedo })}
        {button({ id: 'delete', label: t('Delete', { ns: 'tooltips' }), icon: <TrashIcon />, run: commands.remove, disabled: off || !hasSelection, tone: 'danger' })}
      </div>

      {roomActions && (
        <div role="group" aria-label={t('Board colour', { ns: 'labels' })} className="ae-wb__group">
          {BOARD_COLORS.map((c) => (
            <Swatch
              key={`bg-${c}`}
              color={c}
              label={t('Board colour: {{name}}', { ns: 'tooltips', vars: { name: colorName(c, t) } })}
              pressed={room.bg?.toUpperCase() === c.toUpperCase()}
              disabled={false}
              onPick={() => {
                roomActions.setBackground(c);
              }}
            />
          ))}
        </div>
      )}

      {compact ? (
        <div role="group" aria-label={t('More', { ns: 'labels' })} className="ae-wb__group">
          <Menu
            label={t('More whiteboard actions', { ns: 'labels' })}
            trigger={
              <button type="button" data-ae-tb="" data-action="more" className="ae-wb__tool" aria-label={t('More whiteboard actions', { ns: 'labels' })} title={t('More', { ns: 'labels' })}>
                <EllipsisIcon />
              </button>
            }
          >
            {secondary.map((a) => (
              <MenuItem key={a.id} icon={a.icon} disabled={a.disabled === true} onSelect={a.run}>
                {a.label}
              </MenuItem>
            ))}
            {presenter.length > 0 && <MenuSeparator />}
            {presenter.map((a) => (
              <MenuItem key={a.id} icon={a.icon} tone={a.tone === 'danger' ? 'danger' : 'default'} onSelect={a.run}>
                {a.label}
              </MenuItem>
            ))}
          </Menu>
        </div>
      ) : (
        <>
          <div role="group" aria-label={t('Board', { ns: 'labels' })} className="ae-wb__group">
            {secondary.map(button)}
          </div>
          {roomActions && (
            <div role="group" aria-label={t('Presenter', { ns: 'labels' })} className="ae-wb__group">
              {presenter.map(button)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

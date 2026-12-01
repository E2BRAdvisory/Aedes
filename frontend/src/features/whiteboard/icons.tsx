import { createIcon } from '../../ui/icons/createIcon';

/** Glyphs of the board toolbar that the shared icon set does not have: 24-unit line drawings, authored for Aedes. */
export const SelectIcon = createIcon('WbSelect', [['path', { d: 'M5 3l14 7-6 2-2 6z' }]]);
export const VanishingPenIcon = createIcon('WbVanishingPen', [['path', { d: 'M4 17c3-6 5-6 8-2' }], ['path', { d: 'M14 13l2-2', strokeDasharray: '1 3' }], ['path', { d: 'M18 9l2-2', strokeDasharray: '1 3' }]]);
export const EraserIcon = createIcon('WbEraser', [['path', { d: 'M7 20h13' }], ['path', { d: 'M5 14l8-9 6 6-6 7H8z' }], ['path', { d: 'M9 10l6 6' }]]);
export const LineIcon = createIcon('WbLine', [['path', { d: 'M5 19L19 5' }]]);
export const ArrowShapeIcon = createIcon('WbArrow', [['path', { d: 'M5 19L19 5' }], ['path', { d: 'M10 5h9v9' }]]);
export const RectIcon = createIcon('WbRect', [['rect', { x: '4', y: '6', width: '16', height: '12', rx: '1' }]]);
export const DiamondIcon = createIcon('WbDiamond', [['path', { d: 'M12 3l9 9-9 9-9-9z' }]]);
export const TriangleIcon = createIcon('WbTriangle', [['path', { d: 'M12 4l9 16H3z' }]]);
export const CircleIcon = createIcon('WbCircle', [['circle', { cx: '12', cy: '12', r: '8' }]]);
export const FrameIcon = createIcon('WbFrame', [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2', strokeDasharray: '3 3' }]]);
export const TextIcon = createIcon('WbText', [['path', { d: 'M5 6V4h14v2' }], ['path', { d: 'M12 4v16' }], ['path', { d: 'M9 20h6' }]]);
export const NoteIcon = createIcon('WbNote', [['path', { d: 'M5 4h14v10l-6 6H5z' }], ['path', { d: 'M13 20v-6h6' }]]);
export const GroupIcon = createIcon('WbGroup', [['rect', { x: '3', y: '3', width: '8', height: '8', rx: '1' }], ['rect', { x: '13', y: '13', width: '8', height: '8', rx: '1' }], ['path', { d: 'M3 15v6h6M21 9V3h-6', strokeDasharray: '2 2' }]]);
export const UngroupIcon = createIcon('WbUngroup', [['rect', { x: '3', y: '3', width: '8', height: '8', rx: '1' }], ['rect', { x: '13', y: '13', width: '8', height: '8', rx: '1' }]]);
export const UndoIcon = createIcon('WbUndo', [['path', { d: 'M9 14L4 9l5-5' }], ['path', { d: 'M4 9h10a6 6 0 010 12h-3' }]], { mirrorInRtl: true });
export const RedoIcon = createIcon('WbRedo', [['path', { d: 'M15 14l5-5-5-5' }], ['path', { d: 'M20 9H10a6 6 0 000 12h3' }]], { mirrorInRtl: true });
export const ImageIcon = createIcon('WbImage', [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['circle', { cx: '9', cy: '10', r: '2' }], ['path', { d: 'M21 16l-5-5-9 9' }]]);
export const GridIcon = createIcon('WbGrid', [['path', { d: 'M3 3h18v18H3z' }], ['path', { d: 'M3 9h18M3 15h18M9 3v18M15 3v18' }]]);
export const UnlockIcon = createIcon('WbUnlock', [['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 017.5-2' }]]);
export const PaletteIcon = createIcon('WbPalette', [['path', { d: 'M12 3a9 9 0 100 18c1.5 0 2-1 1.5-2s0-2 1.5-2h2a3 3 0 003-3c0-6-4-11-8-11z' }]]);
export const HelpIcon = createIcon('WbHelp', [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M9.5 9.5a2.5 2.5 0 015 .5c0 1.5-2.5 2-2.5 3.5' }], ['path', { d: 'M12 17h.01' }]]);
export const EyeIcon = createIcon('WbNames', [['path', { d: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]]);
export const BoardClearIcon = createIcon('WbClear', [['path', { d: 'M4 4l16 16' }], ['path', { d: 'M20 4L4 20' }]]);

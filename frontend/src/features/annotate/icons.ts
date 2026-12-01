import { createIcon } from '../../ui';

/** Glyphs of the annotation toolbar. Drawn for this feature on the 24-unit grid of the icon set (stroke only, `currentColor`). */
export const SelectIcon = createIcon('AnnotateSelect', [['path', { d: 'M5 3l14 8-6 2-2 6z' }]]);
export const HighlighterIcon = createIcon('AnnotateHighlighter', [['path', { d: 'm9 11 6 6' }], ['path', { d: 'M14 4l6 6-8 8H6v-6z' }], ['path', { d: 'M4 21h8' }]]);
export const VanishingIcon = createIcon('AnnotateVanishing', [['path', { d: 'M3 17c3-8 6-8 9-3s6 3 9-6' }], ['path', { d: 'M17 5v2M21 9h-2' }]]);
export const LaserIcon = createIcon('AnnotateLaser', [['circle', { cx: '12', cy: '12', r: '3' }], ['circle', { cx: '12', cy: '12', r: '8' }], ['path', { d: 'M12 1v3M12 20v3M1 12h3M20 12h3' }]]);
export const CircleToolIcon = createIcon('AnnotateCircle', [['ellipse', { cx: '12', cy: '12', rx: '9', ry: '7' }]]);
export const RectangleIcon = createIcon('AnnotateRectangle', [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '1' }]]);
export const DiamondIcon = createIcon('AnnotateDiamond', [['path', { d: 'M12 3l9 9-9 9-9-9z' }]]);
export const ArrowToolIcon = createIcon('AnnotateArrow', [['path', { d: 'M4 20L20 4' }], ['path', { d: 'M9 4h11v11' }]]);
export const TextToolIcon = createIcon('AnnotateText', [['path', { d: 'M5 6V4h14v2' }], ['path', { d: 'M12 4v16' }], ['path', { d: 'M9 20h6' }]]);
export const EraserIcon = createIcon('AnnotateEraser', [['path', { d: 'M20 20H9L4 15l9-9 7 7-6 7' }], ['path', { d: 'm8 10 6 6' }]]);
export const UndoIcon = createIcon('AnnotateUndo', [['path', { d: 'M9 14L4 9l5-5' }], ['path', { d: 'M4 9h10a6 6 0 0 1 0 12h-3' }]], { mirrorInRtl: true });
export const RedoIcon = createIcon('AnnotateRedo', [['path', { d: 'm15 14 5-5-5-5' }], ['path', { d: 'M20 9H10a6 6 0 0 0 0 12h3' }]], { mirrorInRtl: true });
export const EyeIcon = createIcon('AnnotateEye', [['path', { d: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]]);
export const EyeOffIcon = createIcon('AnnotateEyeOff', [['path', { d: 'M3 3l18 18' }], ['path', { d: 'M10.6 5.1A9.8 9.8 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3 3.6' }], ['path', { d: 'M6.6 6.6A16 16 0 0 0 2 12s4 7 10 7a9.7 9.7 0 0 0 4-.9' }]]);
export const GripIcon = createIcon('AnnotateGrip', [['circle', { cx: '6', cy: '12', r: '1' }], ['circle', { cx: '12', cy: '12', r: '1' }], ['circle', { cx: '18', cy: '12', r: '1' }]]);
export const ImageIcon = createIcon('AnnotateImage', [['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }], ['circle', { cx: '9', cy: '9', r: '2' }], ['path', { d: 'm21 15-5-5L5 21' }]]);
export const NextIcon = createIcon('AnnotateNext', [['path', { d: 'M5 12h14' }], ['path', { d: 'm12 5 7 7-7 7' }]], { mirrorInRtl: true });

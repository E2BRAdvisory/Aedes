import { useState } from 'react';

import { annotateGeometry, type ScreenView } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { IconButton } from '../../ui';
import { DownloadIcon } from '../../ui/icons';
import { ImageIcon } from './icons';
import { exportAnnotated, type ExportDeps, type ExportKind } from './tools/exportImage';
import type { Theme } from './tools/render';

const defaultDeps = (): ExportDeps => ({
  createCanvas: (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  },
  encodePdf: (image) => annotateGeometry.encodePdf(image),
  download: (blob, name) => {
    annotateGeometry.download(blob, name);
  },
  now: () => Date.now(),
});

export interface ExportButtonsProps {
  view: ScreenView;
  video: HTMLVideoElement | null;
  theme: () => Theme;
  /** Colour behind the annotations when no frame can be drawn (resolved from `--bg-surface`). */
  background: () => string;
  /** Test seam. */
  deps?: ExportDeps;
}

/** Export of the picture with its annotations: PNG and PDF (one page). Failures are reported as a toast, never thrown. */
export function ExportButtons({ view, video, theme, background, deps }: ExportButtonsProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);

  const run = (kind: ExportKind): void => {
    if (busy) return;
    setBusy(true);
    void exportAnnotated(kind, { video, view, theme: theme(), background: background() }, deps ?? defaultDeps())
      .then((out) => {
        const ui = uiStore.getState();
        if (out.ok) ui.toast('success', t('Saved {{name}}', { ns: 'toasts', vars: { name: out.fileName } }));
        else if (out.reason === 'nothing') ui.toast('info', t('There are no annotations to export yet.', { ns: 'toasts' }));
        else ui.toast('error', t('Could not export the picture.', { ns: 'toasts' }));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <>
      <IconButton
        label={t('Export as PNG image', { ns: 'buttons' })}
        icon={<ImageIcon size={18} />}
        disabled={busy}
        onClick={() => {
          run('png');
        }}
      />
      <IconButton
        label={t('Export as PDF', { ns: 'buttons' })}
        icon={<DownloadIcon size={18} />}
        disabled={busy}
        onClick={() => {
          run('pdf');
        }}
      />
    </>
  );
}

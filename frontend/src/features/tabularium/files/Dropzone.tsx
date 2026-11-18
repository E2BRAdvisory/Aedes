import { useRef, useState, type DragEvent, type ReactNode } from 'react';

import { useI18n } from '../../../i18n/react';
import { filesFromDataTransfer, hasFiles } from './dataTransfer';

export interface DropzoneProps {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  children: ReactNode;
}

/**
 * Drop target of the Files tab. Only drags that carry files react; a text or link drag passes through. The keyboard alternative
 * is the "Send a file" button of the tab, so no action depends on dragging.
 */
export function Dropzone({ onFiles, disabled = false, children }: DropzoneProps) {
  const { t } = useI18n();
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  const accepts = (event: DragEvent): boolean => !disabled && hasFiles(event.dataTransfer);
  return (
    <div
      className="ae-dropzone"
      data-dragging={dragging ? 'true' : undefined}
      onDragEnter={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        depth.current++;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (!accepts(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        depth.current = 0;
        setDragging(false);
        const files = filesFromDataTransfer(event.dataTransfer);
        if (files.length > 0) onFiles(files);
      }}
    >
      {children}
      {dragging && (
        <div className="ae-dropzone__hint" aria-hidden="true">
          {t('Drop files to send them', { ns: 'labels' })}
        </div>
      )}
    </div>
  );
}

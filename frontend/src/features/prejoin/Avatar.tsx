import { useState } from 'react';

import { useI18n } from '../../i18n/react';
import { initialsOf } from '../spatium/AvatarFallback';
import { isSafeImageSrc } from '../spatium/safeImage';

export interface AvatarProps {
  /** Display name: only text (initials), never interpreted as markup. */
  name: string;
  /** Picture to show. Used only when it passes `isSafeImageSrc`; otherwise (or when it fails to load) the initials. */
  src?: string | null;
  size?: 'md' | 'lg';
  /** Called once when `src` could not be loaded. */
  onImageError?: () => void;
}

/**
 * Profile picture of the prejoin: the picture when there is a safe one, otherwise initials drawn as an SVG that is built
 * here from the name (JSX text nodes, never an HTML string), so no input can inject markup.
 */
export function Avatar({ name, src = null, size = 'md', onImageError }: AvatarProps) {
  const { t } = useI18n();
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = src !== null && src !== failed && isSafeImageSrc(src);
  const label = t('Profile picture of {{name}}', { vars: { name } });
  if (showImage) {
    return (
      <img
        className={`pj-avatar pj-avatar--${size}`}
        src={src}
        alt={label}
        width={128}
        height={128}
        referrerPolicy="no-referrer"
        decoding="async"
        draggable={false}
        onError={() => {
          setFailed(src);
          onImageError?.();
        }}
      />
    );
  }
  return (
    <svg className={`pj-avatar pj-avatar--${size}`} viewBox="0 0 64 64" role="img" aria-label={label} data-testid="pj-avatar-initials">
      <circle className="pj-avatar__disc" cx="32" cy="32" r="32" />
      <text className="pj-avatar__text" x="32" y="32" textAnchor="middle" dominantBaseline="central">
        {initialsOf(name)}
      </text>
    </svg>
  );
}

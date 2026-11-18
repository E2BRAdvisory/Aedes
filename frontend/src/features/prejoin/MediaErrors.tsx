import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { TriangleAlertIcon } from '../../ui/icons';

export type MediaIssueSource = 'audio' | 'video';

/** One thing that went wrong with a local device, from a `media.notice` (or a denied permission). */
export interface MediaIssue {
  source: MediaIssueSource;
  /** Notice code, e.g. `media.denied` (translated as `notice.<code>`). */
  code: string;
  /** English fallback text of the notice. */
  message: string;
  level: 'info' | 'warn' | 'error';
}

export interface MediaErrorsProps {
  issues: readonly MediaIssue[];
  onRetry: (source: MediaIssueSource) => void;
}

/** What the user can do about it, by notice code (the explanation itself is `notice.<code>`). */
function hintFor(code: string, t: (key: string) => string): string | null {
  switch (code) {
    case 'media.denied':
    case 'media.security':
      return t("Allow access in your browser's site settings, then try again. You can also join with the camera and microphone off.");
    case 'media.not_found':
      return t('Connect a camera or microphone, then try again. You can also join without one.');
    case 'media.busy':
    case 'media.device_busy':
      return t('Close the other application that is using it, then try again.');
    default:
      return null;
  }
}

/** Explanations of the media failures with a retry per device. Joining without the device is always possible. */
export function MediaErrors({ issues, onRetry }: MediaErrorsProps) {
  const { t } = useI18n();
  if (issues.length === 0) return null;
  return (
    <ul className="pj-issues" aria-label={t('Camera and microphone problems')}>
      {issues.map((issue) => {
        const text = t(`notice.${issue.code}`, { ns: 'toasts', defaultValue: issue.message });
        const hint = hintFor(issue.code, t);
        return (
          <li key={issue.source} className="pj-issue" role="status">
            <TriangleAlertIcon size={18} className="pj-issue__icon" />
            <div className="pj-issue__body">
              <p className="pj-issue__title">
                {issue.source === 'audio' ? t('Microphone') : t('Camera')}
                {': '}
                {text}
              </p>
              {hint !== null && <p className="pj-issue__hint">{hint}</p>}
            </div>
            <Button
              size="sm"
              onClick={() => {
                onRetry(issue.source);
              }}
            >
              {issue.source === 'audio' ? t('Try microphone again', { ns: 'buttons' }) : t('Try camera again', { ns: 'buttons' })}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

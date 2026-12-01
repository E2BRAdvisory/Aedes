import { useRef } from 'react';

import type { GeoAnswer, GeoIncoming } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Spinner } from '../../ui/Spinner';
import './geo.css';
import { useGeoApi, useGeoSnapshot } from './useGeo';

/**
 * The consent prompt of a location request: shown to the target, one request at a time (the oldest first). Nothing is read from the
 * browser until "Share my location" is pressed, and that press is what makes the browser ask for its own permission. Declining, the
 * close button, Escape and a click outside all decline; the initial focus is on "Decline". The name of the asker is text from another
 * participant and is rendered as text.
 */
export function GeoConsentDialog() {
  const { incoming } = useGeoSnapshot();
  const entry = incoming[0];
  return entry === undefined ? null : <ConsentPrompt key={entry.requestId} entry={entry} queued={incoming.length - 1} />;
}

function ConsentPrompt({ entry, queued }: { entry: GeoIncoming; queued: number }) {
  const { t, translateError } = useI18n();
  const api = useGeoApi();
  const declineRef = useRef<HTMLButtonElement>(null);
  const busy = entry.state !== 'asking';
  const name = entry.requesterName;

  // runs after the prompt is gone too (the toast does not depend on the component)
  const report = (answer: GeoAnswer, shared: boolean): void => {
    if (!answer.ok) {
      if (answer.code === 'geo.expired') uiStore.getState().toast('info', t('The location request is no longer open.', { ns: 'toasts' }));
      else uiStore.getState().toast('error', translateError(answer.code));
      return;
    }
    if (answer.sent === 'grant') uiStore.getState().toast('success', t('Location shared with {{name}}.', { ns: 'toasts', vars: { name } }));
    else if (answer.reason === 'unavailable') uiStore.getState().toast('warn', t('Your location is not available. {{name}} was told.', { ns: 'toasts', vars: { name } }));
    else if (answer.reason === 'timeout') uiStore.getState().toast('warn', t('Your location could not be read in time. {{name}} was told.', { ns: 'toasts', vars: { name } }));
    else if (shared) uiStore.getState().toast('warn', t('Your browser did not allow access to your location. {{name}} was told you declined.', { ns: 'toasts', vars: { name } }));
    // a plain decline needs no message
  };
  const share = (): void => {
    void api.allow(entry.requestId).then((answer) => {
      report(answer, true);
    });
  };
  const decline = (): void => {
    if (entry.state === 'sending') return; // the answer is already on its way
    void api.decline(entry.requestId).then((answer) => {
      report(answer, false);
    });
  };

  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={t('Share your location?', { ns: 'dialogs' })}
      description={t('{{name}} is asking for your location. Your browser will ask for permission before anything is shared.', { ns: 'dialogs', vars: { name } })}
      closeLabel={t('Close', { ns: 'buttons' })}
      onClose={decline}
      initialFocusRef={declineRef}
      footer={
        <div className="ae-geo-footer">
          <Button ref={declineRef} variant="secondary" onClick={decline} disabled={entry.state === 'sending'}>
            {t('Decline', { ns: 'buttons' })}
          </Button>
          <Button variant="primary" loading={busy} disabled={busy} onClick={share}>
            {t('Share my location', { ns: 'buttons' })}
          </Button>
        </div>
      }
    >
      <div role="status" className="ae-geo-prompt__status">
        {entry.state === 'locating' && (
          <>
            <Spinner /> <span>{t('Waiting for your browser…', { ns: 'dialogs' })}</span>
          </>
        )}
        {queued > 0 && <span className="ae-geo-prompt__queue">{t('Other requests waiting: {{count}}', { ns: 'dialogs', vars: { count: queued } })}</span>}
      </div>
    </Dialog>
  );
}

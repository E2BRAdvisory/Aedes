import { memo } from 'react';

import { useI18n } from '../../../i18n/react';
import type { TransferInfo } from '../../../app/services';
import { usePeersStore } from '../../../store/peersStore';
import { Button } from '../../../ui/Button';
import { FileIcon, TriangleAlertIcon } from '../../../ui/icons';
import { formatBytes, formatSpeed, percentOf } from './format';

export interface TransferRowProps {
  info: TransferInfo;
  /** Offers a disk save (File System Access): the row then offers "Save to disk". */
  supportsDisk: boolean;
  onAccept: (id: string, toDisk: boolean) => void;
  onReject: (id: string) => void;
  onCancel: (id: string) => void;
  onSave: (id: string) => void;
  onDismiss: (id: string) => void;
}

const LIVE_BAR: ReadonlySet<string> = new Set(['queued', 'transferring', 'paused', 'finishing']);

/**
 * One transfer. The file name, the peer name and every reason are peer data: they are rendered as text (`dir="auto"`), never
 * as HTML, and the name is the sanitised one. Numbers use the mono font. Executable types carry a visible warning.
 */
export const TransferRow = memo(function TransferRow({ info, supportsDisk, onAccept, onReject, onCancel, onSave, onDismiss }: TransferRowProps) {
  const { t } = useI18n();
  const peerName = usePeersStore((s) => s.peers.get(info.peerId)?.name ?? '');
  const peer = peerName === '' ? t('A participant', { ns: 'labels' }) : peerName;
  const receiving = info.direction === 'receive';
  const live = LIVE_BAR.has(info.status);
  const done = info.status === 'completed' || info.status === 'rejected' || info.status === 'cancelled' || info.status === 'failed' || info.status === 'expired';

  const statusText = ((): string => {
    switch (info.status) {
      case 'announced':
        return t('Announced: waiting for the connection', { ns: 'labels' });
      case 'offered':
        return receiving ? t('Wants to send you this file', { ns: 'labels' }) : t('Waiting for an answer', { ns: 'labels' });
      case 'accepting':
        return t('Choosing where to save', { ns: 'labels' });
      case 'queued':
        return t('Waiting for a free slot', { ns: 'labels' });
      case 'transferring':
        return receiving ? t('Receiving', { ns: 'labels' }) : t('Sending', { ns: 'labels' });
      case 'paused':
        return t('Paused: reconnecting', { ns: 'labels' });
      case 'finishing':
        return receiving ? t('Verifying the file', { ns: 'labels' }) : t('Waiting for the confirmation', { ns: 'labels' });
      case 'completed':
        return receiving ? (info.saved ? t('Saved', { ns: 'labels' }) : t('Received and verified', { ns: 'labels' })) : t('Delivered', { ns: 'labels' });
      case 'rejected':
        return info.reason === 'too_large' ? t('Declined: the file is too large', { ns: 'labels' }) : info.reason === 'busy' ? t('Declined: the receiver is busy', { ns: 'labels' }) : t('Declined', { ns: 'labels' });
      case 'expired':
        return t('The offer expired', { ns: 'labels' });
      case 'cancelled':
        return info.reason === 'sender' ? t('Cancelled by the sender', { ns: 'labels' }) : info.reason === 'receiver' ? t('Cancelled by the receiver', { ns: 'labels' }) : info.reason === 'stalled' ? t('Cancelled: the connection stalled', { ns: 'labels' }) : t('Cancelled', { ns: 'labels' });
      case 'failed':
        return failureText(info.reason);
    }
  })();

  function failureText(reason: string | null): string {
    switch (reason) {
      case 'hash_mismatch':
        return t('Failed: the checksum does not match, the file was discarded', { ns: 'labels' });
      case 'size_mismatch':
        return t('Failed: the size does not match, the file was discarded', { ns: 'labels' });
      case 'corrupt':
      case 'oversize':
      case 'unexpected_data':
      case 'bad_resume':
      case 'bad_progress':
        return t('Failed: the other side broke the transfer protocol, the file was discarded', { ns: 'labels' });
      case 'stalled':
        return t('Failed: the connection stalled', { ns: 'labels' });
      case 'peer_left':
        return t('Failed: the participant left', { ns: 'labels' });
      case 'timeout':
        return t('Failed: no progress for too long', { ns: 'labels' });
      case 'source_lost':
        return t('Failed: the source file could not be read', { ns: 'labels' });
      case 'no_ack':
        return t('Failed: no confirmation from the receiver', { ns: 'labels' });
      case 'receiver_slow':
        return t('Failed: writing to the disk was too slow', { ns: 'labels' });
      case 'write_failed':
        return t('Failed: the file could not be written', { ns: 'labels' });
      case 'receiver_failed':
        return t('Failed: the receiver could not verify the file', { ns: 'labels' });
      default:
        return t('Failed', { ns: 'labels' });
    }
  }

  return (
    <li className="ae-file" data-status={info.status} data-direction={info.direction}>
      <div className="ae-file__head">
        <FileIcon size={16} className="ae-file__icon" />
        <span className="ae-file__name" dir="auto">
          {info.name}
        </span>
      </div>
      {info.executable && (
        <p className="ae-file__warn">
          <TriangleAlertIcon size={14} />
          <span>{t('Program or script file type: check where it comes from before opening it', { ns: 'labels' })}</span>
        </p>
      )}
      <p className="ae-file__meta">
        <span dir="auto">
          {receiving ? t('From {{name}}', { ns: 'labels', vars: { name: peer } }) : t('To {{name}}', { ns: 'labels', vars: { name: peer } })}
        </span>
        {info.private && <span>{t('Private', { ns: 'labels' })}</span>}
        <span className="ae-file__num">{formatBytes(info.size)}</span>
      </p>
      {live && (
        <progress
          className="ae-file__bar"
          value={percentOf(info.bytes, info.size)}
          max={100}
          aria-label={t('Progress of {{name}}', { ns: 'labels', vars: { name: info.name } })}
        />
      )}
      <p className="ae-file__status">
        <span>{statusText}</span>
        {info.status === 'transferring' && (
          <>
            <span className="ae-file__num">{`${percentOf(info.bytes, info.size)}%`}</span>
            {info.speed > 0 && <span className="ae-file__num">{formatSpeed(info.speed)}</span>}
          </>
        )}
      </p>
      <div className="ae-file__actions">
        {receiving && info.status === 'offered' && (
          <>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                onAccept(info.id, false);
              }}
            >
              {t('Accept', { ns: 'buttons' })}
            </Button>
            {supportsDisk && (
              <Button
                size="sm"
                onClick={() => {
                  onAccept(info.id, true);
                }}
              >
                {t('Save to disk…', { ns: 'buttons' })}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                onReject(info.id);
              }}
            >
              {t('Decline', { ns: 'buttons' })}
            </Button>
          </>
        )}
        {receiving && info.status === 'announced' && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onReject(info.id);
            }}
          >
            {t('Decline', { ns: 'buttons' })}
          </Button>
        )}
        {!done && !(receiving && (info.status === 'offered' || info.status === 'announced')) && (
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              onCancel(info.id);
            }}
          >
            {t('Cancel', { ns: 'buttons' })}
          </Button>
        )}
        {info.canSave && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              onSave(info.id);
            }}
          >
            {t('Save', { ns: 'buttons' })}
          </Button>
        )}
        {done && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onDismiss(info.id);
            }}
          >
            {t('Dismiss', { ns: 'buttons' })}
          </Button>
        )}
      </div>
    </li>
  );
});

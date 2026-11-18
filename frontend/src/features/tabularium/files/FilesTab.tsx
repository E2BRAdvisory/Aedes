import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { getFileTransfer, type SendRefusal, type TransferInfo } from '../../../app/services';
import { useI18n } from '../../../i18n/react';
import { peersStore, usePeersStore } from '../../../store/peersStore';
import { selectTransferIds, transferStore } from '../../../store/transferStore';
import { Button } from '../../../ui/Button';
import { Select, type SelectOption } from '../../../ui/Select';
import { UploadIcon } from '../../../ui/icons';
import { Dropzone } from './Dropzone';
import { TransferRow } from './TransferRow';
import './files.css';

const SEP = '\u0000';

/**
 * Files tab of the Tabularium (P2P files). Recipient selector (everyone, or one participant: a private file), a "Send a file"
 * button (the keyboard path), a drop zone over the whole tab, and one row per transfer. Outcomes are announced politely.
 * The tab reads `transferStore` and calls the `FileTransferCommands` of `app/services`; it never touches a DataChannel.
 */
export function FilesTab() {
  const { t } = useI18n();
  const ids = useStore(transferStore, useShallow(selectTransferIds));
  // "id NUL name" strings: compared by value, so audio-level updates of the peers never re-render the tab
  const peerKeys = usePeersStore(useShallow((s) => [...s.peers.values()].map((p) => `${p.peerId}${SEP}${p.name}`)));
  const [target, setTarget] = useState('');
  const [message, setMessage] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const labelId = useId();
  const commands = getFileTransfer();

  const options: SelectOption[] = [
    { value: '', label: t('Everyone', { ns: 'labels' }) },
    ...peerKeys.map((key) => {
      const [value = '', ...rest] = key.split(SEP);
      return { value, label: rest.join(SEP) };
    }),
  ];
  const selected = options.some((o) => o.value === target) ? target : ''; // a peer that left falls back to everyone

  const refusalText = (r: SendRefusal): string => {
    switch (r) {
      case 'disabled':
        return t('File sharing is turned off in this room', { ns: 'labels' });
      case 'empty':
        return t('An empty file cannot be sent', { ns: 'labels' });
      case 'too_large':
        return t('The file is larger than the limit of this server', { ns: 'labels' });
      case 'no_peers':
        return t('There is nobody to send the file to', { ns: 'labels' });
      case 'too_many':
        return t('Too many transfers are waiting for this participant', { ns: 'labels' });
      case 'unsupported':
        return t('This connection cannot carry file transfers', { ns: 'labels' });
    }
  };

  const send = useCallback(
    (files: readonly File[]) => {
      const summary = getFileTransfer().send(files, selected === '' ? undefined : selected);
      const first = summary.refused[0];
      setMessage(summary.started === 0 && first !== undefined ? refusalText(first) : t('Offer sent: waiting for an answer', { ns: 'labels' }));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `refusalText` only closes over `t`
    [selected, t],
  );

  // polite announcements of the outcomes (new offers, completed, failed, declined, cancelled, expired)
  const seen = useRef(new Map<string, TransferInfo['status']>());
  useEffect(() => {
    const announce = (info: TransferInfo): string | null => {
      const peer = peersStore.getState().peers.get(info.peerId)?.name ?? t('A participant', { ns: 'labels' });
      const vars = { name: info.name, peer };
      switch (info.status) {
        case 'offered':
          return info.direction === 'receive' ? t('{{peer}} wants to send you {{name}}', { ns: 'labels', vars }) : null;
        case 'completed':
          return info.direction === 'receive' ? t('{{name}} received and verified', { ns: 'labels', vars }) : t('{{name}} delivered to {{peer}}', { ns: 'labels', vars });
        case 'failed':
          return t('{{name}} failed', { ns: 'labels', vars });
        case 'rejected':
          return info.direction === 'send' ? t('{{peer}} declined {{name}}', { ns: 'labels', vars }) : null;
        case 'cancelled':
          return t('{{name}} was cancelled', { ns: 'labels', vars });
        case 'expired':
          return t('The offer for {{name}} expired', { ns: 'labels', vars });
        default:
          return null;
      }
    };
    return transferStore.subscribe((state) => {
      for (const info of state.transfers.values()) {
        if (seen.current.get(info.id) === info.status) continue;
        seen.current.set(info.id, info.status);
        const text = announce(info);
        if (text !== null) setMessage(text);
      }
      for (const id of [...seen.current.keys()]) if (!state.transfers.has(id)) seen.current.delete(id);
    });
  }, [t]);

  const onAccept = useCallback((id: string, toDisk: boolean) => {
    void getFileTransfer().accept(id, toDisk ? { toDisk: true } : {});
  }, []);
  const onReject = useCallback((id: string) => {
    getFileTransfer().reject(id);
  }, []);
  const onCancel = useCallback((id: string) => {
    getFileTransfer().cancel(id);
  }, []);
  const onSave = useCallback((id: string) => {
    getFileTransfer().save(id);
  }, []);
  const onDismiss = useCallback((id: string) => {
    getFileTransfer().dismiss(id);
  }, []);

  const supportsDisk = commands.supportsDiskSave();
  return (
    <Dropzone onFiles={send}>
      <section className="ae-files" aria-labelledby={labelId}>
        <h3 id={labelId} className="ae-visually-hidden">
          {t('Files', { ns: 'labels' })}
        </h3>
        <div className="ae-files__bar">
          <Select
            value={selected}
            onValueChange={setTarget}
            options={options}
            label={t('Send to', { ns: 'labels' })}
            className="ae-files__target"
          />
          <Button
            variant="primary"
            size="sm"
            startIcon={<UploadIcon size={16} />}
            onClick={() => {
              inputRef.current?.click();
            }}
          >
            {t('Send a file', { ns: 'buttons' })}
          </Button>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            data-testid="ae-files-input"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (files.length > 0) send(files);
            }}
          />
        </div>
        {ids.length === 0 ? (
          <p className="ae-files__empty">{t('No files yet. Drop a file here or use "Send a file".', { ns: 'labels' })}</p>
        ) : (
          <ul className="ae-files__list" aria-label={t('Transfers', { ns: 'labels' })}>
            {ids.map((id) => (
              <RowOf key={id} id={id} supportsDisk={supportsDisk} onAccept={onAccept} onReject={onReject} onCancel={onCancel} onSave={onSave} onDismiss={onDismiss} />
            ))}
          </ul>
        )}
        <div className="ae-visually-hidden" role="status" aria-live="polite" aria-atomic="true">
          {message}
        </div>
      </section>
    </Dropzone>
  );
}

function RowOf({ id, ...rest }: { id: string } & Omit<React.ComponentProps<typeof TransferRow>, 'info'>) {
  const info = useStore(transferStore, (s) => s.transfers.get(id));
  return info === undefined ? null : <TransferRow info={info} {...rest} />;
}

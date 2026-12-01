import { useEffect, useRef } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { playSound } from '../../ui/sounds';

/**
 * The moment a waiting participant is let in (`room.joined` after the lobby). The room opens by itself; this only makes sure the person
 * notices when the tab is in the background: a sound, and the title of the tab says so until they come back. A resume in between
 * (`resuming`) does not hide that the person was waiting. Everything is released on unmount.
 */
export function useAdmissionNotice(slug: string): void {
  const { t } = useI18n();
  const connection = useRoomStore((s) => s.connection);
  const waited = useRef(false);
  const restore = useRef<(() => void) | null>(null);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (connection === 'lobby') {
      waited.current = true;
      return;
    }
    if (connection === 'resuming') return;
    const wasWaiting = waited.current;
    waited.current = false;
    if (!wasWaiting || connection !== 'joined') return;
    void playSound('join');
    if (!document.hidden) return;
    restore.current?.();
    const base = document.title;
    document.title = `${tRef.current('You were let in', { ns: 'labels' })} · ${slug}`;
    const back = (): void => {
      if (document.hidden) return;
      document.title = base;
      document.removeEventListener('visibilitychange', back);
      restore.current = null;
    };
    document.addEventListener('visibilitychange', back);
    restore.current = () => {
      document.removeEventListener('visibilitychange', back);
      document.title = base;
      restore.current = null;
    };
  }, [connection, slug]);

  useEffect(
    () => () => {
      restore.current?.();
    },
    [],
  );
}

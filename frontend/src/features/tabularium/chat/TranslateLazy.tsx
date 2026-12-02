import { lazy, Suspense } from 'react';

import type { ChatMessage } from '../../../store/chatStore';
import { useTranslationAvailable } from './extrasState';
import type { ComposerTranslateProps } from './Translate';

// The translation controls are a chunk of their own: they are fetched only when the server offers translation.
const Message = lazy(() => import('./Translate').then((m) => ({ default: m.MessageTranslate })));
const Composer = lazy(() => import('./Translate').then((m) => ({ default: m.ComposerTranslate })));

/** Under a message: the language choice (opened by the "Translate" item of the message menu) and the translation, once there is one. */
export function MessageTranslateLazy({ message, open, onClose }: { message: ChatMessage; open: boolean; onClose: () => void }) {
  const available = useTranslationAvailable();
  if (!available || message.deleted || message.kind === 'gif') return null;
  // nothing to show: the chunk is not even fetched
  if (!open && message.translated === undefined) return null;
  return (
    <Suspense fallback={null}>
      <Message message={message} open={open} onClose={onClose} />
    </Suspense>
  );
}

export function ComposerTranslateLazy(props: ComposerTranslateProps) {
  const available = useTranslationAvailable();
  if (!available) return null;
  return (
    <Suspense fallback={null}>
      <Composer {...props} />
    </Suspense>
  );
}

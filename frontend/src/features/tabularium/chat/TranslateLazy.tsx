import { lazy, Suspense } from 'react';

import type { ChatMessage } from '../../../store/chatStore';
import { useTranslationAvailable } from './extrasState';
import type { ComposerTranslateProps } from './Translate';

// The translation controls are a chunk of their own: they are fetched only when the server offers translation.
const Message = lazy(() => import('./Translate').then((m) => ({ default: m.MessageTranslate })));
const Composer = lazy(() => import('./Translate').then((m) => ({ default: m.ComposerTranslate })));

export function MessageTranslateLazy({ message }: { message: ChatMessage }) {
  const available = useTranslationAvailable();
  if (!available || message.deleted || message.kind === 'gif') return null;
  return (
    <Suspense fallback={null}>
      <Message message={message} />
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

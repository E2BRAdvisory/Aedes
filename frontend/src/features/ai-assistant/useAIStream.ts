/**
 * React side of the assistant's runner: the commands and the "something is streaming" flag. The REST stream itself (fetch + ReadableStream,
 * `AbortController`) is in `runner.ts`/`api.ts`; this hook only exposes it to components and keeps nothing of its own, so a stream survives the
 * component that started it (and is cut by leaving the room, not by closing a tab).
 */
import { useEffect, useState } from 'react';

import { useAIStore } from '../../store/aiStore';
import { askAI, cancelAI, type AskOptions, type AskOutcome } from './runner';

export interface AIStreamApi {
  ask: (prompt: string, options?: AskOptions) => Promise<AskOutcome>;
  cancel: (requestId: string) => void;
  /** A private answer or a room answer is streaming. */
  busy: boolean;
}

export function useAIStream(): AIStreamApi {
  const privateBusy = useAIStore((s) => s.thread.some((m) => m.status === 'streaming'));
  const roomBusy = useAIStore((s) => Object.values(s.streams).some((x) => x.status === 'streaming'));
  return { ask: askAI, cancel: cancelAI, busy: privateBusy || roomBusy };
}

/** Seconds left of a retry hint (`Retry-After`), counting down once a second; 0 when there is none or it elapsed. The timer is released on unmount. */
export function useCountdown(seconds: number | undefined, key: string): number {
  const [left, setLeft] = useState(seconds ?? 0);
  useEffect(() => {
    setLeft(seconds ?? 0);
    if (seconds === undefined || seconds <= 0) return undefined;
    const timer = setInterval(() => {
      setLeft((n) => {
        if (n <= 1) {
          clearInterval(timer);
          return 0;
        }
        return n - 1;
      });
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [seconds, key]);
  return left;
}

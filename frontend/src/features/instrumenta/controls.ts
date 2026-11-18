import { useEffect, useMemo, useRef, useState } from 'react';

import { services, type MediaSupport } from '../../app/services';
import { useMediaStore } from '../../store/mediaStore';
import { usePeersStore } from '../../store/peersStore';

/*
 * Accessible-name rule of every dock toggle (mic, camera, screen, hand): the name is the ACTION the button will do
 * ("Mute microphone" / "Unmute microphone") and the button carries NO aria-pressed, so a screen reader never reads a
 * name that contradicts a pressed state. The state shows through the icon, the changing name and the tone class.
 */

/**
 * Runs one command at a time. The guard is a ref (set synchronously), so a second click in the same tick, before React
 * re-renders, is ignored too. `run` calls `action` synchronously: nothing runs before it, which keeps user activation
 * alive for `getDisplayMedia`. Failures are swallowed here: the engine reports them as `media.notice` and the store
 * keeps the real state.
 */
/**
 * Commands in flight per control, shared by every hook instance: the button and its keyboard shortcut (P5-T23) are two
 * instances and must not both run the same toggle.
 */
const SHARED_FLIGHT = new Set<string>();

export function useBusyAction(key?: string): { busy: boolean; run: (action: () => Promise<void> | void, onSettled?: () => void) => boolean } {
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const mounted = useRef(true);
  const released = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // a command that never settles must not keep the control locked for the next instance (remount)
      if (flight.current && key !== undefined) {
        SHARED_FLIGHT.delete(key);
        released.current = true;
      }
    };
  }, [key]);
  const run = (action: () => Promise<void> | void, onSettled?: () => void): boolean => {
    if (flight.current || (key !== undefined && SHARED_FLIGHT.has(key))) return false;
    flight.current = true;
    released.current = false;
    if (key !== undefined) SHARED_FLIGHT.add(key);
    setBusy(true);
    let result: Promise<void>;
    try {
      result = Promise.resolve(action());
    } catch (error) {
      result = Promise.reject(error instanceof Error ? error : new Error('command failed'));
    }
    void result
      .catch(() => undefined)
      .then(() => {
        flight.current = false;
        if (key !== undefined && !released.current) SHARED_FLIGHT.delete(key);
        if (!mounted.current) return;
        onSettled?.();
        setBusy(false);
      });
    return true;
  };
  return { busy, run };
}

/**
 * Toggle with an optimistic shown state: it flips at once and goes back to the store's state when the command
 * settles (so a failed command shows the real state again, a successful one already matches it).
 */
export function useOptimisticToggle(actual: boolean, key?: string): { shown: boolean; busy: boolean; toggle: (perform: (next: boolean) => Promise<void> | void) => void } {
  const [optimistic, setOptimistic] = useState<boolean | null>(null);
  const { busy, run } = useBusyAction(key);
  const next = !(optimistic ?? actual);
  return {
    shown: optimistic ?? actual,
    busy,
    toggle: (perform) => {
      run(
        () => {
          setOptimistic(next);
          return perform(next);
        },
        () => {
          setOptimistic(null);
        },
      );
    },
  };
}

/** Browser capabilities, asked once per mount through the services facade. */
export function useMediaSupport(): MediaSupport {
  return useMemo(() => services.media.support(), []);
}

export interface MicControl {
  /** What the user asked for: the microphone can talk (under push-to-talk: ready, not necessarily on the air). */
  on: boolean;
  busy: boolean;
  toggle: () => void;
}
export interface MicState extends MicControl {
  /** Push-to-talk gate: `ready` (can talk, space released), `live` (on the air), `off` (push-to-talk not in use). */
  ptt: 'off' | 'ready' | 'live';
}
/**
 * The toggle acts on `wanted` (the user's choice), never on what is on the air: under push-to-talk the gate closes the
 * microphone by itself, so "on the air" says nothing about what the next click should do.
 */
export function useMicControl(): MicState {
  const actual = useMediaStore((s) => s.local.mic.stream !== null && s.micWanted);
  const gate = useMediaStore((s) => s.ptt);
  const { shown, busy, toggle } = useOptimisticToggle(actual, 'mic');
  const ptt = !gate.enabled || !shown ? 'off' : gate.pressed ? 'live' : 'ready';
  return { on: shown, busy, ptt, toggle: () => {
      toggle((next) => services.media.setMicEnabled(next));
    } };
}

export function useCamControl(): MicControl {
  const actual = useMediaStore((s) => s.local.cam.stream !== null && s.local.cam.enabled);
  const { shown, busy, toggle } = useOptimisticToggle(actual, 'cam');
  return { on: shown, busy, toggle: () => {
      toggle((next) => (next ? services.media.startCam() : services.media.stopCam()));
    } };
}

export interface ScreenControl {
  sharing: boolean;
  busy: boolean;
  /** Call it directly from the click handler: it starts the capture synchronously. */
  toggle: () => void;
}
export function useScreenControl(): ScreenControl {
  const sharing = useMediaStore((s) => s.local.screen.stream !== null);
  const { busy, run } = useBusyAction('screen');
  // No optimistic state: the browser picker can stay open for a long time and cancelling it must not flash "sharing".
  return { sharing, busy, toggle: () => void run(() => (sharing ? services.media.stopScreen() : services.media.startScreen())) };
}

export function useHandControl(): MicControl {
  const actual = usePeersStore((s) => s.self?.status.hand ?? false);
  const { shown, busy, toggle } = useOptimisticToggle(actual, 'hand');
  return { on: shown, busy, toggle: () => {
      toggle((next) => services.room.raiseHand(next));
    } };
}

export interface SwapControl {
  /** At least two cameras and not recording. */
  available: boolean;
  /** The camera is running (swapping needs a live camera). */
  enabled: boolean;
  busy: boolean;
  swap: () => void;
}
export function useSwapCameraControl(): SwapControl {
  const cameras = useMediaStore((s) => s.devices.videoinput.length);
  const recording = useMediaStore((s) => s.recording.state !== 'idle');
  const camOn = useMediaStore((s) => s.local.cam.stream !== null);
  const { busy, run } = useBusyAction();
  return { available: cameras > 1 && !recording, enabled: camOn, busy, swap: () => void run(() => services.media.swapCamera()) };
}

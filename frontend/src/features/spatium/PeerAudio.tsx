import { memo, useEffect, useRef, type RefObject } from 'react';

import { useMediaStore } from '../../store/mediaStore';
import { sharedScreenStream, usePeersStore } from '../../store/peersStore';
import { useSettingsStore } from '../../store/settingsStore';
import { useAttachStream } from './media';

interface SinkCapable {
  setSinkId?: (id: string) => Promise<void>;
}

/** Output device of an element (`setSinkId` is missing on Safari/Firefox Android: then the default output is used). */
function useSink(ref: RefObject<HTMLAudioElement | null>, sinkId: string | null): void {
  useEffect(() => {
    const el: (HTMLAudioElement & SinkCapable) | null = ref.current;
    if (!el || typeof el.setSinkId !== 'function') return;
    el.setSinkId(sinkId ?? '').catch(() => undefined); // device gone or refused: stay on the current output
  }, [ref, sinkId]);
}

/**
 * Audio of one remote peer: the microphone stream, and the audio of a shared screen when it carries one. Rendered by
 * `Grid` outside the layout, so switching between grid and stage never remounts (and never interrupts) playback.
 * Volume = per-peer volume x room output volume; the selected speaker applies when the browser supports `setSinkId`.
 */
export const PeerAudio = memo(function PeerAudio({ peerId }: { peerId: string }) {
  const mic = usePeersStore((s) => s.peers.get(peerId)?.streams.mic);
  const screen = usePeersStore((s) => sharedScreenStream(s.peers.get(peerId)));
  const peerVolume = usePeersStore((s) => s.peers.get(peerId)?.localVolume ?? 1);
  const outputVolume = useSettingsStore((s) => s.outputVolume);
  const speaker = useMediaStore((s) => s.selected.speaker);
  const volume = Math.min(1, Math.max(0, peerVolume * outputVolume));
  return (
    <>
      {mic !== undefined && <Sink stream={mic} volume={volume} speaker={speaker} />}
      {/* Mounted whenever the stream exists: the element follows tracks added later (video first, audio after). */}
      {screen !== undefined && <Sink stream={screen} volume={volume} speaker={speaker} />}
    </>
  );
});

function Sink({ stream, volume, speaker }: { stream: MediaStream | undefined; volume: number; speaker: string | null }) {
  const ref = useRef<HTMLAudioElement>(null);
  useAttachStream(ref, stream);
  useSink(ref, speaker);
  useEffect(() => {
    if (ref.current) ref.current.volume = volume;
  }, [volume]);
  return <audio ref={ref} autoPlay data-testid="sp-audio" />;
}

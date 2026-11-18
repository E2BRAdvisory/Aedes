/** Test helpers of the Limen suites (not imported by production code). */
import { act } from '@testing-library/react';

import { clavisService } from '../../app/services';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import type { IcePath, PeerIceState } from '../../core/events/EventBus';

export function resetLimenState(): void {
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null });
  clavisService.reset({ forget: true });
  window.history.replaceState(null, '', '/');
}

export function seedLimen(connection: 'joined' | 'resuming' | 'connecting' = 'joined', roomId = 'ae-room-1'): void {
  act(() => {
    roomStore.setState({ connection, roomId, mainRoomId: roomId, selfPeerId: 'me', role: 'guest' });
    peersStore.getState().setPeers(peerInfo('me'), []);
  });
}

export function addPair(peerId: string, ice: PeerIceState, path: IcePath = 'direct', rttMs?: number, failed = false): void {
  act(() => {
    peersStore.getState().upsertPeer(peerInfo(peerId));
    peersStore.getState().setPeerConnection(peerId, { ice, failed });
    peersStore.getState().setPeerPath(peerId, path, rttMs);
  });
}

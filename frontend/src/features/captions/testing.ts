/**
 * Test doubles of the captions facade (shared by the component tests). Not shipped: only tests import it.
 */
import { getCaptions, setCaptions, type CaptionsApi, type CaptionsResult } from '../../app/services';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';

/** The inert facade: it carries the pure helpers (catalogue, default language) that the fake reuses. */
const INERT = getCaptions();

export interface FakeCaptions extends CaptionsApi {
  calls: { name: string; args: unknown[] }[];
  /** What the next command answers (default `{ ok: true }`). */
  answer: CaptionsResult;
  supportedNow: boolean;
}

export function fakeCaptions(over: { supported?: boolean } = {}): FakeCaptions {
  const calls: FakeCaptions['calls'] = [];
  const api: FakeCaptions = {
    calls,
    answer: { ok: true },
    supportedNow: over.supported ?? true,
    active: true,
    supported() {
      return api.supportedNow;
    },
    engines() {
      return { webspeech: api.supportedNow, whisper: false };
    },
    languages: (lang) => INERT.languages(lang),
    defaultLanguage: () => 'it-IT',
    requestStart(...args) {
      calls.push({ name: 'requestStart', args });
      return Promise.resolve(api.answer);
    },
    stopForEveryone() {
      calls.push({ name: 'stopForEveryone', args: [] });
      return Promise.resolve(api.answer);
    },
    startLocal(...args) {
      calls.push({ name: 'startLocal', args });
      return api.answer;
    },
    stopLocal() {
      calls.push({ name: 'stopLocal', args: [] });
    },
    setLanguage(...args) {
      calls.push({ name: 'setLanguage', args });
      return api.answer;
    },
    accept(...args) {
      calls.push({ name: 'accept', args });
      return api.answer;
    },
    decline() {
      calls.push({ name: 'decline', args: [] });
    },
  };
  return api;
}

/** Back to a clean room: the inert facade, empty stores, the local user `ME` with `role`. */
export function resetCaptionsState(role: 'host' | 'guest' | 'presenter' = 'guest'): void {
  setCaptions(null);
  collabStore.getState().reset();
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: ME, roomId: 'room-1', role });
}

export const ME = 'me';

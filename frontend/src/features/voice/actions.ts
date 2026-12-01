import { useEffect, useRef } from 'react';

import { getCaptions, getRecording, loadEditorSession, services, setVoiceActions, type VoiceActions, type VoiceCommandId } from '../../app/services';
import type { Features } from '../../core/signaling/protocol.gen';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { uiStore } from '../../store/uiStore';
import { openCaptionsStart } from '../captions';
import { featureEnabled } from '../instrumenta';
import { openShareVideoDialog, playerSharingAvailable } from '../player';
import { canControlWhiteboard, closeWhiteboardForAll, openWhiteboardForAll } from '../whiteboard';

/** Name of the panel (the `uiStore.panels` entry) of the voice commands. */
export const PANEL_VOICE = 'voice';

export interface VoiceActionOptions {
  /** The panel names of the room page (`RoomPanels`). */
  panels: { settings: string; network: string; recording: string };
  /** Leaves the room exactly as the Leave button does (the guard, the save prompt and the navigation are the page's business). */
  leave: () => void;
  /** The button flags the dock was given (`false` hides a button, or a More entry by id). Same object as `Dock` gets. */
  buttons?: Readonly<Record<string, boolean | undefined>> | undefined;
}

/**
 * Which control of the dock a command is the voice of, and what that control needs. A command is offered only where the control is:
 * a hidden button, a More entry the dock does not show, a server feature that is off, or a role that cannot do it, make the command
 * "heard but not available" (the banner says so), never a silent no-op and never a way around the flag.
 */
interface Gate {
  /** A button of the dock (`mic`, `cam`, `swapCamera`, `hand`, `leave`). */
  button?: string;
  /** An entry of the More menu (`slot.id`); needs the More menu itself (`more`) as well. */
  slot?: string;
  feature?: keyof Features;
  /** Host or presenter only (the hub decides again). */
  presenter?: boolean;
}

const GATES: Partial<Record<VoiceCommandId, Gate>> = {
  micOff: { button: 'mic' },
  camOn: { button: 'cam' },
  camOff: { button: 'cam' },
  swapCamera: { button: 'swapCamera' },
  handRaise: { button: 'hand' },
  handLower: { button: 'hand' },
  leave: { button: 'leave' },
  chatOpen: { slot: 'chat' },
  chatClose: { slot: 'chat' },
  filesOpen: { slot: 'chat' },
  participantsOpen: { slot: 'chat' },
  settingsOpen: { slot: 'settings' },
  settingsClose: { slot: 'settings' },
  networkOpen: { slot: 'network' },
  networkClose: { slot: 'network' },
  recordingOpen: { slot: 'recording', feature: 'recording' },
  recordStop: { slot: 'recording', feature: 'recording' },
  recordPause: { slot: 'recording', feature: 'recording' },
  recordResume: { slot: 'recording', feature: 'recording' },
  whiteboardOpen: { slot: 'whiteboard', feature: 'whiteboard', presenter: true },
  whiteboardClose: { slot: 'whiteboard', feature: 'whiteboard', presenter: true },
  editorOpen: { slot: 'editor', feature: 'editor' },
  editorClose: { slot: 'editor', feature: 'editor' },
  shareVideo: { slot: 'player', feature: 'player' },
  captionsStart: { slot: 'captions' },
  captionsStop: { slot: 'captions' },
};

const set = settingsStore.getState;

function actionFailed(what: string): never {
  throw new Error(what);
}

/** Whether a command is offered now, given the dock's flags (read at call time). */
export function voiceCommandOffered(id: VoiceCommandId, buttons: Readonly<Record<string, boolean | undefined>> = {}): boolean {
  const gate = GATES[id];
  if (gate === undefined) return true;
  if (gate.button !== undefined && buttons[gate.button] === false) return false;
  if (gate.slot !== undefined && (buttons['more'] === false || buttons[gate.slot] === false)) return false;
  const room = roomStore.getState();
  if (gate.feature !== undefined && !featureEnabled(room.serverInfo?.features, gate.feature)) return false;
  if (gate.presenter === true && !canControlWhiteboard(room.role)) return false;
  if (id === 'shareVideo' && !playerSharingAvailable()) return false;
  if (id === 'captionsStart' || id === 'captionsStop') {
    // the same rule as the More entry: the server may switch Web Speech off, and the browser must be able to caption
    // (a welcome that does not carry the block means "not switched off")
    const captions: Features['captions'] | undefined = room.serverInfo?.features.captions;
    if (captions?.webSpeech === false) return false;
    if (!getCaptions().engines().webspeech) return false;
  }
  return true;
}

/** Does a command. Idempotent where the thing has a state ("camera on" with the camera on does nothing). Rejects or throws on failure. */
function perform(id: VoiceCommandId, options: VoiceActionOptions): Promise<void> | void {
  const ui = uiStore.getState();
  switch (id) {
    case 'micOff':
      return services.media.setMicEnabled(false);
    case 'camOn':
      if (mediaStore.getState().local.cam.stream !== null && mediaStore.getState().local.cam.enabled) return;
      return services.media.startCam();
    case 'camOff':
      if (mediaStore.getState().local.cam.stream === null) return;
      return services.media.stopCam();
    case 'swapCamera':
      if (mediaStore.getState().devices.videoinput.length < 2 || mediaStore.getState().local.cam.stream === null) return actionFailed('no second camera');
      return services.media.swapCamera();
    case 'handRaise':
      if (peersStore.getState().self?.status.hand === true) return;
      return services.room.raiseHand(true);
    case 'handLower':
      if (peersStore.getState().self?.status.hand !== true) return;
      return services.room.raiseHand(false);
    case 'leave':
      options.leave();
      return;
    case 'chatOpen':
      ui.openTabularium('chat');
      return;
    case 'filesOpen':
      ui.openTabularium('files');
      return;
    case 'participantsOpen':
      ui.openTabularium('participants');
      return;
    case 'chatClose':
      ui.closeTabularium();
      return;
    case 'settingsOpen':
      ui.open(options.panels.settings);
      return;
    case 'settingsClose':
      ui.close(options.panels.settings);
      return;
    case 'networkOpen':
      ui.open(options.panels.network);
      return;
    case 'networkClose':
      ui.close(options.panels.network);
      return;
    case 'recordingOpen':
      ui.open(options.panels.recording);
      return;
    case 'recordStop': {
      const state = getRecording().getSnapshot().state;
      if (state !== 'recording' && state !== 'paused') return actionFailed('not recording');
      return getRecording().stop().then(() => undefined);
    }
    case 'recordPause':
      if (!getRecording().pause()) return actionFailed('cannot pause');
      return;
    case 'recordResume':
      if (!getRecording().resume()) return actionFailed('cannot resume');
      return;
    case 'whiteboardOpen':
      if (collabStore.getState().whiteboard.open) return;
      return openWhiteboardForAll().then((r) => (r.ok ? undefined : actionFailed(r.code)));
    case 'whiteboardClose':
      if (!collabStore.getState().whiteboard.open) return;
      return closeWhiteboardForAll().then((r) => (r.ok ? undefined : actionFailed(r.code)));
    case 'editorOpen': {
      if (collabStore.getState().editor.open) return;
      collabStore.getState().setEditor({ open: true });
      const role = peersStore.getState().self?.role;
      if (role === 'host' || role === 'presenter') return loadEditorSession().then((s) => s.openForEveryone()).then(() => undefined);
      return;
    }
    case 'editorClose':
      collabStore.getState().setEditor({ open: false });
      return;
    case 'shareVideo':
      openShareVideoDialog();
      return;
    case 'captionsStart':
      // never straight away: the start dialog is where the user reads that the recognised text is shared with the room
      if (collabStore.getState().captions.capture !== 'off') return;
      openCaptionsStart();
      return;
    case 'captionsStop':
      getCaptions().stopLocal();
      return;
    case 'themeDark':
      set().set('theme', 'dark');
      return;
    case 'themeLight':
      set().set('theme', 'light');
      return;
    case 'viewAuto':
      set().set('participantView', 'auto');
      return;
    case 'viewGrid':
      set().set('participantView', 'grid');
      return;
    case 'viewSpeaker':
      set().set('participantView', 'speaker');
      return;
    case 'viewSidebar':
      set().set('participantView', 'sidebar');
      return;
    case 'mirrorOn':
      set().set('mirrorSelfVideo', true);
      return;
    case 'mirrorOff':
      set().set('mirrorSelfVideo', false);
      return;
    case 'fitCover':
      set().set('videoObjectFit', 'cover');
      return;
    case 'fitContain':
      set().set('videoObjectFit', 'contain');
      return;
    case 'ratio169':
      set().set('aspectRatio', '16:9');
      return;
    case 'ratio43':
      set().set('aspectRatio', '4:3');
      return;
    case 'ratio11':
      set().set('aspectRatio', '1:1');
      return;
    case 'barTop':
      set().set('barPosition', 'top');
      return;
    case 'barBottom':
      set().set('barPosition', 'bottom');
      return;
    case 'soundsOn':
      set().set('sounds', true);
      return;
    case 'soundsOff':
      set().set('sounds', false);
      return;
    case 'announcementsOn':
      set().set('announcements', true);
      return;
    case 'announcementsOff':
      set().set('announcements', false);
      return;
    case 'volumeUp':
      set().set('outputVolume', Math.min(1, Math.round((set().outputVolume + VOLUME_STEP) * 100) / 100));
      return;
    case 'volumeDown':
      set().set('outputVolume', Math.max(0, Math.round((set().outputVolume - VOLUME_STEP) * 100) / 100));
      return;
    case 'shortcutsOn':
      set().set('shortcuts', true);
      return;
    case 'shortcutsOff':
      set().set('shortcuts', false);
      return;
    case 'buttonsKeepVisible':
      set().set('keepButtonsVisible', true);
      return;
    case 'buttonsAutoHide':
      set().set('keepButtonsVisible', false);
      return;
    case 'commandsHelp':
      ui.open(PANEL_VOICE);
      return;
    default:
      // `recognize<Lang>`, `leaveConfirm` and `leaveCancel` are the controller's own; nothing else is left
      return actionFailed('not an action');
  }
}

/** One step of `volumeUp` / `volumeDown` on the output volume (0..1). */
export const VOLUME_STEP = 0.1;

/** The actions of the room page for the voice commands. `options` is read at call time, so the latest flags always apply. */
export function createVoiceActions(options: () => VoiceActionOptions): VoiceActions {
  return {
    available: (id) => voiceCommandOffered(id, options().buttons),
    run: (id) => perform(id, options()),
  };
}

/**
 * Registers the room page's actions for the voice commands while it is mounted (the engine of the visit calls them through
 * `services`). The options may change at every render: the registered actions read the latest.
 */
export function useVoiceActions(options: VoiceActionOptions): void {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  useEffect(() => {
    const actions = createVoiceActions(() => latest.current);
    setVoiceActions(actions);
    return () => {
      // a newer registration (another mount of the page) is left alone
      const current = setVoiceActions(null);
      if (current !== actions && current !== null) setVoiceActions(current);
    };
  }, []);
}

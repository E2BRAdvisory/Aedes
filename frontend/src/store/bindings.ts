/**
 * The ONLY place where EventBus events become store actions (01 section 5.1).
 *
 * `bindStores(bus)` is idempotent per bus (a second call returns the same unbind function: no duplicate listeners,
 * Fix 16) and fully removable: the returned function drops every bus listener and every store subscription.
 *
 * Room scoping: a `room.joined` for a DIFFERENT roomId (breakout move, new room) or a `room.exit` clears peers, chat,
 * collaboration, AI streams and room UI, so no stale peer or message survives a room change. A resumed join for the same
 * room keeps chat and replaces the peer snapshot (authoritative). Session-level data (serverInfo, settings, selected
 * devices, AI provider selection) is never reset by a room change.
 */
import type { EventBus } from '../core/events/EventBus';
import { t as translate } from '../i18n';
import { aiStore } from './aiStore';
import { CONVERSATION_AI, CONVERSATION_ALL, type ChatMessage, chatStore } from './chatStore';
import { collabStore } from './collabStore';
import { mediaStore } from './mediaStore';
import { breakoutStore } from './breakoutStore'; // P5-T11
import { moderationStore, type EndDetail, type ModerationReceipt } from './moderationStore';
import { peersStore } from './peersStore';
import { roomStore } from './roomStore';
import { settingsStore } from './settingsStore';
import { uiStore } from './uiStore';
import { viewStore } from './viewStore'; // P5-T21
import { transferStore } from './transferStore'; // P5-T04
import { recordingStore } from './recordingStore'; // P5-T18
import { bindAnnouncements } from './liveAnnouncements'; // P5-T23
import type { ChatBody, DCChatMsg } from '../core/signaling/protocol.gen';
import type { AnnotateFrame } from '../core/collab/annotations/types'; // P5-T08
import { ANNOTATE_FRAME_TYPES } from './annotateTypes'; // P5-T08

export interface BindOptions {
  /** Clock used for message timestamps and clock offsets; injectable for tests. */
  now?: () => number;
  /** P4-T17: media obligations on a received `moderation.*` (or a lazy getter of it). Without it only the notice is recorded. */
  moderation?: ModerationReceiver | (() => ModerationReceiver | null);
  /** P5-T23: polite screen-reader announcements (`announceForScreenReaders` of app/services). Without it nothing is announced. */
  announce?: (message: string) => void;
}

const bound = new WeakMap<object, () => void>();

export function resetRoomScopedStores(options: { keepRoom?: boolean } = {}): void {
  peersStore.getState().reset();
  chatStore.getState().reset();
  collabStore.getState().reset();
  aiStore.getState().resetRoom();
  uiStore.getState().resetRoom();
  viewStore.getState().resetRoom(); // P5-T21
  transferStore.getState().reset(); // P5-T04
  recordingStore.getState().reset(); // P5-T18
  breakoutStore.getState().reset(); // P5-T11
  if (!options.keepRoom) roomStore.getState().resetRoom();
}

/**
 * P5-T11: a denial that does not end the visit. A denial that names the breakout ticket is always followed by a join of the main
 * room without it (`app/roomFlow.ts`), and a denial that arrives while the user is in a room answers a MOVE to another room
 * (full family, locked room): the user stays where they are and the flow tells them, no end screen.
 */
const keepsTheVisit = (p: { detail?: string | undefined }): boolean => p.detail === 'breakout_ticket' || roomStore.getState().connection === 'joined';

const isPlainBody = (b: unknown): b is ChatBody =>
  typeof b === 'object' &&
  b !== null &&
  typeof (b as Record<string, unknown>)['text'] === 'string' &&
  typeof (b as Record<string, unknown>)['msgId'] === 'string';

/**
 * Network messages never land in CONVERSATION_AI, whatever their `kind`: a received `kind:'ai'` message is an AI answer
 * shared in the room chat (or privately by its sender) and keeps its kind only for rendering.
 */
function conversationOf(isPrivate: boolean, otherPeer: string): string {
  return isPrivate && otherPeer !== CONVERSATION_ALL && otherPeer !== CONVERSATION_AI ? otherPeer : CONVERSATION_ALL;
}

function messageFrom(from: string, m: DCChatMsg | ChatBody, conversation: string, ts: number, to?: string, enc?: boolean, fromName?: string): ChatMessage {
  const msg: ChatMessage = {
    id: m.msgId,
    conversation,
    from,
    kind: m.kind,
    text: m.text,
    ts,
    editedTs: null,
    deleted: false,
    reactions: {},
  };
  if (to !== undefined) msg.to = to;
  if (m.gifUrl !== undefined) msg.gifUrl = m.gifUrl;
  if (m.replyTo !== undefined) msg.replyTo = m.replyTo;
  if (enc) msg.enc = true;
  if (fromName !== undefined) msg.fromName = fromName; // the name comes from the peers list, never from the message
  return msg;
}

export function bindStores(bus: EventBus, options: BindOptions = {}): () => void {
  const existing = bound.get(bus);
  if (existing) return existing;

  const now = options.now ?? Date.now;
  const room = roomStore;
  const peers = peersStore;
  const media = mediaStore;
  const chat = chatStore;
  const collab = collabStore;
  const ai = aiStore;
  const ui = uiStore;
  const settings = settingsStore;

  const offs: Array<() => void> = [];
  const on: EventBus['on'] = (type, fn) => {
    const off = bus.on(type, fn);
    offs.push(off);
    return off;
  };

  // ---- settings <-> media: hydrate once, then persist device selections --------------------------------------
  {
    const st = settings.getState();
    media.getState().select(st.devices);
    media.getState().setEffect('noise', st.noiseSuppression);
    media.getState().setEffect('vbg', st.vbgMode, st.vbgImageId);
    media.getState().setPtt({ enabled: st.pushToTalk });
    offs.push(
      media.subscribe((s, prev) => {
        if (s.selected === prev.selected) return;
        const cur = settings.getState().devices;
        if (cur.mic !== s.selected.mic || cur.cam !== s.selected.cam || cur.speaker !== s.selected.speaker) {
          settings.getState().set('devices', { ...s.selected });
        }
      }),
    );
  }

  // ---- session / signaling ------------------------------------------------------------------------------------
  on('session.welcome', ({ payload: p }) => {
    room.getState().setSession(
      p.peerId,
      { features: p.features, limits: p.limits, server: p.server, identity: p.identity },
      p.serverTime - now(),
    );
    const c = room.getState().connection;
    if (p.resumed) {
      if (c === 'resuming') room.getState().setConnection('joined');
    } else if (c === 'joined' || c === 'resuming') {
      room.getState().setConnection('connecting'); // the client re-sends room.join; room.joined replaces the snapshot
    }
  });
  on('signaling.state', ({ state }) => {
    const c = room.getState().connection;
    if (state === 'reconnecting' && c === 'joined') room.getState().setConnection('resuming');
    else if (state === 'closed' && (c === 'joined' || c === 'resuming')) room.getState().setEnded('shutdown');
  });
  on('session.shutdown', ({ payload: p }) => {
    const c = room.getState().connection;
    if (c === 'joined') room.getState().setConnection('resuming');
    // P4-T13: the banner says "server restarting" and counts down (the hint is clamped by the store)
    if (c === 'joined' || c === 'resuming') room.getState().setShutdown(p.reconnectAfterMs);
  });
  on('session.kicked', ({ payload: p }) => {
    resetRoomScopedStores({ keepRoom: true });
    room.getState().setEnded(p.kind);
  });
  on('room.exit', () => {
    resetRoomScopedStores();
  });
  on('clavis.state', (p) => {
    room.getState().setClavis({ enabled: p.enabled, fingerprint: p.fingerprint });
  });

  // ---- room ---------------------------------------------------------------------------------------------------
  on('room.joined', ({ payload: p }) => {
    const prev = room.getState().roomId;
    if (prev !== null && prev !== p.roomId) resetRoomScopedStores({ keepRoom: true });
    const t = now();
    room.getState().setJoined({
      roomId: p.roomId,
      mainRoomId: p.mainRoomId,
      selfPeerId: p.self.peerId,
      role: p.self.role,
      locked: p.room.locked,
      joinLocked: p.room.joinLocked,
      lobbyEnabled: p.room.lobbyEnabled,
      maxParticipants: p.room.maxParticipants,
      hostId: p.room.hostId ?? null,
      timeLimit: p.room.timeLimit ? { endsAt: p.room.timeLimit.endsAt, graceUntil: null } : null,
      breakout: p.breakout
        ? {
            state: p.breakout,
            clockOffset: p.breakout.now - t,
            myRoom: p.breakout.room ? { index: p.breakout.room.index, name: p.breakout.room.name } : null,
          }
        : null,
      lobbyWaiting: p.lobby ?? [],
    });
    peers.getState().setPeers(p.self, p.peers);
    collab.getState().setPolls(p.polls);
    collab.getState().applyWbMeta(p.wb);
    collab.getState().setPlayer(p.player?.url ?? null, p.player?.openedBy ?? null);
    collab.getState().setCaptionsState(
      p.captions ? { running: p.captions.active, lang: p.captions.language } : { running: false, lang: null },
    );
    collab.getState().setAnnotate({ disabledFor: [...p.annotations.disabled] });
    ai.getState().setPolicy(p.aiPolicy);
  });
  on('room.denied', ({ payload: p }) => {
    if (keepsTheVisit(p)) return; // P5-T11
    room.getState().setDenied(p.reason);
  });
  on('lobby.waiting', ({ payload: p }) => {
    room.getState().setLobbyWait({ position: p.position, since: p.since }); // P5-T12: the waiting screen shows both; connection = 'lobby'
  });
  on('lobby.rejected', ({ payload: p }) => {
    room.getState().setDenied(p.reason);
  });
  on('lobby.list', ({ payload: p }) => {
    room.getState().setLobbyList(p.entries);
  });
  on('room.updated', ({ payload: p }) => {
    const flags: Parameters<ReturnType<typeof room.getState>['applyRoomFlags']>[0] = {};
    if (p.locked !== undefined) flags.locked = p.locked;
    if (p.joinLocked !== undefined) flags.joinLocked = p.joinLocked;
    if (p.lobbyEnabled !== undefined) flags.lobbyEnabled = p.lobbyEnabled;
    if (p.hostId !== undefined) flags.hostId = p.hostId;
    room.getState().applyRoomFlags(flags);
  });
  on('room.timelimit.started', ({ payload: p }) => {
    room.getState().setTimeLimit({ endsAt: p.endsAt, graceUntil: null });
  });
  on('room.timelimit.ended', ({ payload: p }) => {
    const cur = room.getState().timeLimit;
    room.getState().setTimeLimit({ endsAt: cur?.endsAt ?? p.disconnectAt, graceUntil: p.disconnectAt });
  });
  on('breakout.state', ({ payload: p }) => {
    room.getState().setBreakoutState(p.state, p.state.now - now());
    if (!p.state.active) breakoutStore.getState().setWarning(null); // P5-T11: a closed session has nothing left to warn about
  });
  // P5-T11: what the other participants say and ask in a breakout session (text of others: the views render it as text)
  on('breakout.message', ({ payload: p }) => {
    breakoutStore.getState().pushMessage({ message: p.message, fromName: p.fromName, fromPeerId: p.fromPeerId, at: now() });
  });
  on('breakout.help', ({ payload: p }) => {
    breakoutStore.getState().pushHelp({ roomIndex: p.roomIndex, roomName: p.roomName, peerName: p.peerName, at: now() });
  });
  on('breakout.warning', ({ payload: p }) => {
    breakoutStore.getState().setWarning({ endsAt: p.endsAt, remainingMs: p.remainingMs });
  });

  // ---- peers --------------------------------------------------------------------------------------------------
  on('room.peer.joined', ({ payload: p }) => {
    peers.getState().upsertPeer(p.peer);
  });
  on('room.peer.left', ({ payload: p }) => {
    peers.getState().removePeer(p.peerId);
    collab.getState().failTransfersOf(p.peerId);
    if (ui.getState().pinnedTile === p.peerId) ui.getState().pin(null);
  });
  on('room.peer.updated', ({ payload: p }) => {
    peers.getState().applyChanges(p.peerId, p.changes);
    if (p.changes.role !== undefined && p.peerId === room.getState().selfPeerId) {
      room.getState().setRole(p.changes.role);
      if (p.changes.role === 'guest') room.getState().setLobbyList([]); // P5-T12: the server stops sending the lobby list to a guest, so the old one must not linger
    }
  });
  on('peer.connection', (p) => {
    const patch: { ice?: NonNullable<typeof p.ice>; signaling?: NonNullable<typeof p.signaling>; failed?: boolean } = {};
    if (p.ice !== undefined) patch.ice = p.ice;
    if (p.signaling !== undefined) patch.signaling = p.signaling;
    if (p.failed !== undefined) patch.failed = p.failed;
    peers.getState().setPeerConnection(p.peerId, patch);
  });
  on('peer.path', (p) => {
    peers.getState().setPeerPath(p.peerId, p.path, p.rttMs, p.bitrateKbps);
  });
  on('peer.stats', (p) => {
    peers.getState().setPeerStats(p.peerId, p.stats);
  });
  on('peer.stream', (p) => {
    peers.getState().setPeerStream(p.peerId, p.role, p.stream);
  });
  on('peer.speaking', (p) => {
    peers.getState().setSpeaking(p.peerId, p.speaking, p.level);
  });

  // ---- local media --------------------------------------------------------------------------------------------
  on('media.devices', (p) => {
    media.getState().setDevices(p.devices);
  });
  on('media.selected', (p) => {
    const patch: Parameters<ReturnType<typeof media.getState>['select']>[0] = {};
    if (p.mic !== undefined) patch.mic = p.mic;
    if (p.cam !== undefined) patch.cam = p.cam;
    if (p.speaker !== undefined) patch.speaker = p.speaker;
    media.getState().select(patch);
  });
  on('media.local', (p) => {
    media.getState().setLocalTrack(p.role, p.stream, p.enabled, p.wanted);
  });
  on('media.permission', (p) => {
    media.getState().setPermission(p.kind, p.state);
  });
  on('media.recording', (p) => {
    media.getState().setRecording(p.state, p.startedAt, p.mime);
  });
  on('media.ptt', (p) => {
    media.getState().setPtt({ pressed: p.pressed });
  });
  on('media.effect', (p) => {
    if (p.effect === 'vbg') {
      const mode = p.value === 'blur' || p.value === 'image' ? p.value : 'off';
      media.getState().setEffect('vbg', mode, p.imageId);
    } else {
      const mode = p.value === 'rnnoise' || p.value === 'native' ? p.value : 'off';
      media.getState().setEffect('noise', mode);
    }
  });

  // ---- chat ---------------------------------------------------------------------------------------------------
  const authorName = (id: string): string | undefined => {
    const ps = peers.getState();
    return ps.self?.peerId === id ? ps.self.name : ps.peers.get(id)?.name;
  };
  on('dc.chat.msg', (p) => {
    // the author is the channel's peer, never a field of the message
    chat.getState().addMessage(
      messageFrom(p.peerId, p.msg, conversationOf(p.msg.private, p.peerId), now(), undefined, p.encrypted, authorName(p.peerId)),
    );
  });
  on('chat.relay', (env) => {
    const { senderId, payload } = env;
    if (!senderId || !isPlainBody(payload.body)) return; // sealed bodies are opened by core, which re-emits dc.chat.msg
    const body = payload.body;
    const priv = env.targetPeerId !== undefined;
    chat.getState().addMessage(messageFrom(senderId, body, conversationOf(priv, senderId), now(), undefined, undefined, authorName(senderId)));
  });
  on('chat.sent', (p) => {
    const self = room.getState().selfPeerId;
    if (!self) return;
    const conversation = conversationOf(p.to !== undefined, p.to ?? '');
    chat.getState().addMessage(messageFrom(self, p.msg, conversation, p.msg.sentAt, p.to, undefined, authorName(self)), { own: true });
  });
  on('chat.failed', (p) => {
    chat.getState().markFailed(p.msgId);
  });
  on('dc.chat.edit', (p) => {
    chat.getState().editMessage(p.edit.msgId, p.peerId, p.edit.text, now());
  });
  on('dc.chat.delete', (p) => {
    chat.getState().deleteMessage(p.del.msgId, p.peerId);
  });
  on('dc.chat.reaction', (p) => {
    chat.getState().react(p.reaction.msgId, p.peerId, p.reaction.emoji, p.reaction.op === 'add');
  });
  // P5-T02: the local user's own edits, deletions and reactions (the author is the local peer: the controller checked ownership first)
  on('chat.edited', (p) => {
    const self = room.getState().selfPeerId;
    if (self) chat.getState().editMessage(p.msgId, self, p.text, now());
  });
  on('chat.removed', (p) => {
    const self = room.getState().selfPeerId;
    if (self) chat.getState().deleteMessage(p.msgId, self);
  });
  on('chat.reacted', (p) => {
    const self = room.getState().selfPeerId;
    if (self) chat.getState().react(p.msgId, self, p.emoji, p.op === 'add');
  });
  // the server pushes a room emoji to everybody, the sender included; the sender id is the server's
  on('chat.room_emoji', (env) => {
    if (env.senderId) chat.getState().addBurst(env.payload.emoji, env.senderId, now());
  });

  // ---- collaboration ------------------------------------------------------------------------------------------
  // ---- P5-T05: the whiteboard version, object count and sync state come from the model (core/collab/whiteboard/sync.ts, through
  // `collabStore.setWbSync`): applying the version of a raw frame here would run ahead of the model on a version gap. Only the flags of
  // `wb.action` (open, lock, background, participant names) are mirrored from the frames, they do not depend on the version order.
  // ---- end P5-T05 ----
  on('wb.action', ({ payload: p }) => {
    const c = collab.getState();
    switch (p.action) {
      case 'open':
        c.applyWbAction({ open: true });
        break;
      case 'close':
        c.applyWbAction({ open: false });
        break;
      case 'lock':
        c.applyWbAction({ locked: true });
        break;
      case 'unlock':
        c.applyWbAction({ locked: false });
        break;
      case 'bgcolor':
        if (p.color !== undefined) c.applyWbAction({ bg: p.color });
        break;
      case 'participant_names':
        if (p.enabled !== undefined) c.applyWbAction({ participantNames: p.enabled });
        break;
      case 'clear':
      case 'undo':
      case 'redo':
        break;
    }
  });
  // ---- P5-T08: annotations. The permission list is mirrored here for the UI; every fact (frames, replay, end of a screen, departure
  // of a peer) also goes to `collab.feedAnnotate`, which hands it to the annotation session or keeps it until the session attaches.
  on('annotate.permissions', (env) => {
    const p = env.payload;
    // only the owner of a screen decides who may draw on it: the envelope sender (server-set) must be the owner
    if (env.senderId !== p.screenOwnerId) return;
    const cur = collab.getState().annotate.disabledFor.filter((id) => id !== p.screenOwnerId);
    collab.getState().setAnnotate({ disabledFor: p.allowed ? cur : [...cur, p.screenOwnerId] });
  });
  for (const type of ANNOTATE_FRAME_TYPES) {
    on(type, (env) => {
      collab.getState().feedAnnotate({ kind: 'frame', type: env.type, senderId: env.senderId, payload: env.payload, at: now() } as AnnotateFrame);
    });
  }
  on('room.joined', ({ payload: p }) => {
    collab.getState().feedAnnotate({ kind: 'replay', state: p.annotations, at: now() });
  });
  // the hub drops the annotations of a screen when its owner stops sharing; `room.peer.updated` reaches the sender too
  on('room.peer.updated', ({ payload: p }) => {
    if (p.changes.media?.screen !== false) return;
    const cur = collab.getState().annotate;
    collab.getState().setAnnotate({
      disabledFor: cur.disabledFor.filter((id) => id !== p.peerId),
      ...(cur.ownerPeerId === p.peerId ? { active: false, ownerPeerId: null } : {}),
    });
    collab.getState().feedAnnotate({ kind: 'screen_stopped', owner: p.peerId, at: now() });
  });
  on('room.peer.left', ({ payload: p }) => {
    const cur = collab.getState().annotate;
    collab.getState().setAnnotate({
      disabledFor: cur.disabledFor.filter((id) => id !== p.peerId),
      ...(cur.ownerPeerId === p.peerId ? { active: false, ownerPeerId: null } : {}),
    });
    collab.getState().feedAnnotate({ kind: 'peer_left', peerId: p.peerId, at: now() });
  });
  // ---- end P5-T08 ----
  on('poll.list', ({ payload: p }) => {
    collab.getState().setPolls(p.polls);
  });
  on('poll.update', ({ payload: p }) => {
    collab.getState().upsertPoll(p.poll);
  });
  on('poll.deleted', ({ payload: p }) => {
    collab.getState().removePoll(p.pollId);
  });
  on('player.open', (env) => {
    // a copy with a `targetPeerId` was shared with this peer only: it is not room state (its close stays local)
    collab.getState().setPlayer(env.payload.url, env.senderId ?? null, env.targetPeerId === undefined ? 'room' : 'private');
  });
  on('player.close', (env) => {
    // a close addressed to this peer ends what was shared with it alone; it never clears the room player
    if (env.targetPeerId !== undefined && collab.getState().player.scope !== 'private') return;
    collab.getState().setPlayer(null);
  });
  on('caption.request_start', ({ payload: p }) => {
    collab.getState().setCaptionsState({ running: true, lang: p.language });
  });
  on('caption.stop', () => {
    collab.getState().setCaptionsState({ running: false });
  });
  on('dc.speech', (p) => {
    const name = p.peerId === room.getState().selfPeerId ? undefined : peers.getState().peers.get(p.peerId)?.name; // P5-T13
    collab.getState().addCaption({
      peerId: p.peerId,
      text: p.speech.text,
      final: p.speech.final,
      lang: p.speech.lang ?? null,
      at: p.speech.at,
      ...(name === undefined ? {} : { name }),
    });
  });
  on('transfer.progress', (p) => {
    collab.getState().updateTransfer({ ...p });
  });

  // ---- AI -----------------------------------------------------------------------------------------------------
  on('ai.providers', (p) => {
    ai.getState().setProviders(p.providers);
  });
  on('ai.policy', ({ payload: p }) => {
    ai.getState().setPolicy(p);
  });
  on('ai.chunk', ({ payload: p }) => {
    ai.getState().appendChunk(p);
  });
  on('ai.done', ({ payload: p }) => {
    ai.getState().finish(p.requestId, p.text, p.finishReason, { requestedBy: p.requestedBy });
  });
  on('ai.error', ({ payload: p }) => {
    ai.getState().fail(p.requestId, p.code, p.message, p.requestedBy);
  });

  // ---- P4-T15: media notices -> localised toast ---------------------------------------------------------------
  on('media.notice', (n) => {
    // `notice.<code>` lives in toasts.json; a code without a translation shows the engine's English message.
    ui.getState().toast(n.level, translate(`notice.${n.code}`, { ns: 'toasts', defaultValue: n.message }));
  });

  // ---- P5-T18: room-level recording notice ---------------------------------------------------------------------
  // The server stores the last `moderation.recording_notice` and replays it in `room.joined`; the join listener above has
  // already cleared the room-scoped stores when the room changed, so this one only has to apply the snapshot.
  on('room.joined', ({ payload: p }) => {
    recordingStore.getState().setNotice(p.recordingNotice);
  });
  on('moderation.recording_notice', ({ payload: p }) => {
    recordingStore.getState().setNotice(p);
  });
  // ---- end P5-T18 ----------------------------------------------------------------------------------------------

  // ---- P5-T13: live captions -------------------------------------------------------------------------------------------
  // The room caption state (who asked, with which engine) is mirrored here so the store is right even before the controller of
  // the visit exists; what the controller owns (consent, capture, answers) is written by `app/services.ts` `buildCaptions`.
  // The earlier listeners above set `running` and `lang`; `room.joined` has already cleared the slice when the room changed.
  on('room.joined', ({ payload: p }) => {
    collab.getState().setCaptionsState(
      p.captions ? { engine: p.captions.engine, requestedBy: p.captions.requestedBy } : { engine: null, requestedBy: null },
    );
  });
  on('caption.request_start', (env) => {
    collab.getState().setCaptionsState({ engine: env.payload.engine, requestedBy: env.senderId ?? null });
  });
  on('caption.stop', () => {
    collab.getState().setCaptionsState({ engine: null, requestedBy: null, consents: {} });
  });
  // ---- end P5-T13 ------------------------------------------------------------------------------------------------------

  offs.push(bindModerationReceipts(bus, options.moderation));
  offs.push(bindAnnouncements(bus, options.announce ? { announce: options.announce } : {})); // P5-T23

  let unbound = false;
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    for (const off of offs.splice(0)) off();
    bound.delete(bus);
  };
  bound.set(bus, unbind);
  return unbind;
}

// ---- P4-T17: moderation receipts ------------------------------------------------------------------------------
/**
 * What the local media engine must do when a moderator acts on the local user (02 section 5.6, "client obligation").
 * Injected through `BindOptions.moderation`; `app/services.ts` provides the implementation (store/ never imports core).
 * `muteMic` = `enabled=false` on the mic track and `peer.status{audio:false}`; `stopCamera` = stop the camera track and
 * `peer.status{video:false}`; `stopScreen` = end the screen share; `setNoiseSuppression` toggles the effect.
 */
export interface ModerationReceiver {
  muteMic(): void;
  stopCamera(): void;
  stopScreen(): void;
  setNoiseSuppression(enabled: boolean): void;
}

/**
 * A `moderation.*` is obeyed only when the server delivered it with a `senderId` (server-set, never the payload) that
 * the stores know as host or presenter, and it is not the local user. Anything else is dropped silently.
 */
export function moderatorNameOf(senderId: string | undefined): string | null {
  if (senderId === undefined || senderId === roomStore.getState().selfPeerId) return null;
  const sender = peersStore.getState().peers.get(senderId);
  if (sender === undefined || (sender.role !== 'host' && sender.role !== 'presenter')) return null;
  return sender.name;
}

/** Binds the receipt obligations; called by `bindStores` through `bindModerationReceipts(bus, options.moderation)`. */
export function bindModerationReceipts(bus: EventBus, receiver: ModerationReceiver | (() => ModerationReceiver | null) | undefined): () => void {
  const resolve = (): ModerationReceiver | null => (typeof receiver === 'function' ? receiver() : (receiver ?? null));
  const offs: Array<() => void> = [];
  const handle = (senderId: string | undefined, action: ModerationReceipt, run: (r: ModerationReceiver) => void, enabled?: boolean): void => {
    const byName = moderatorNameOf(senderId);
    if (byName === null) return;
    const r = resolve();
    if (r !== null) run(r);
    moderationStore.getState().push(enabled === undefined ? { action, byName } : { action, byName, enabled });
  };
  offs.push(
    bus.on('moderation.mute', (env) => {
      handle(env.senderId, 'mute', (r) => {
        r.muteMic();
      });
    }),
    bus.on('moderation.hide', (env) => {
      handle(env.senderId, 'hide', (r) => {
        r.stopCamera();
      });
    }),
    bus.on('moderation.stop_screen', (env) => {
      handle(env.senderId, 'stop_screen', (r) => {
        r.stopScreen();
      });
    }),
    bus.on('moderation.noise_suppression', (env) => {
      handle(
        env.senderId,
        'noise_suppression',
        (r) => {
          r.setNoiseSuppression(env.payload.enabled);
        },
        env.payload.enabled,
      );
    }),
    bus.on('room.exit', () => {
      moderationStore.getState().reset();
    }),
    bus.on('room.denied', ({ payload: p }) => {
      if (keepsTheVisit(p)) return; // P5-T11: a move that was refused, or a stale ticket: not an end screen
      const end: EndDetail = {};
      if (p.detail !== undefined) end.detail = p.detail;
      if (p.retryAfterMs !== undefined) end.retryAfterMs = p.retryAfterMs;
      if (p.loginUrl !== undefined) end.loginUrl = p.loginUrl;
      moderationStore.getState().setEnd(end);
    }),
    bus.on('session.kicked', ({ payload: p }) => {
      const end: EndDetail = { banned: p.banned };
      if (p.byName !== undefined) end.byName = p.byName;
      if (p.reason !== undefined) end.reason = p.reason;
      moderationStore.getState().setEnd(end);
    }),
    // a new join attempt or a joined room ends the previous end state
    roomStore.subscribe((s, prev) => {
      if (s.connection !== prev.connection && (s.connection === 'joined' || s.connection === 'connecting')) moderationStore.getState().clearEnd();
    }),
    // a room change (breakout move, new room) drops receipts not yet shown
    roomStore.subscribe((s, prev) => {
      if (s.roomId !== prev.roomId) moderationStore.getState().reset();
    }),
  );
  return () => {
    for (const off of offs.splice(0)) off();
  };
}

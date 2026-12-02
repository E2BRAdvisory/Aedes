import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';

import { AnnotateTileOverlay, useAnnotateTileMenuItems } from '../../features/annotate'; // P5-T08
import { BreakoutBanner, BreakoutPanel, useBreakoutMoreSlot } from '../../features/breakout'; // P5-T11
import { CaptionsConsentDialog, CaptionsPanel, CaptionsStartDialog, useCaptionsMoreSlot } from '../../features/captions'; // P5-T13
import { VoiceLeaveQuestion, VoicePanel, YouSay, useVoiceActions, useVoiceMoreSlot } from '../../features/voice'; // P5-T14
import { GeoConsentDialog, GeoLocationCards, useGeoTileMenuItems } from '../../features/geo'; // P5-T25
import { LobbyButton, LobbyPanel, WaitingScreen, useAdmissionNotice } from '../../features/lobby'; // P5-T12
import { DockVisibility, Dock, PushToTalk, useWakeLockMoreSlot, type MoreMenuSlot } from '../../features/instrumenta';
import { LimenHeader } from '../../features/limen';
import { EndState, ModerationControls, ModerationDialogs, Notices, renderParticipantActions, useHasEndState, useTileMenuItems } from '../../features/moderation';
import { RecordingNotice } from '../../features/recording';
import { RoomBackgroundLayer } from '../../features/settings/RoomBackgroundLayer'; // P5-T24
import { CompactRoom, DocumentPipButton, DocumentPipPortal, FullscreenAction, SnapshotAction, Spatium, composeTileMenuItems, useDocumentPip, useRoomSnapshot, useTileMediaMenuItems, useTileViewMenuItems } from '../../features/spatium'; // P5-T19
import { EditorPanel, LeaveSavePrompt, needsSavePrompt } from '../../features/editor';
import { WhiteboardIcon, WhiteboardPanel, canControlWhiteboard, closeWhiteboardForAll, openWhiteboardForAll } from '../../features/whiteboard'; // P5-T06
import { openShareVideoDialog, Player, ShareVideoDialog, usePlayerTileMenuItems } from '../../features/player'; // P5-T09
import { PANEL_POLLS, PollsDialog, PollsIcon, PollsNotices } from '../../features/polls'; // P5-T10
import { EmbedNotice } from './EmbedNotice'; // P5-T27
import { Tabularium } from '../../features/tabularium/Drawer';
import { ChatSounds } from '../../features/tabularium/chat/ChatSounds'; // P5-T02
import { ChatToasts } from '../../features/tabularium/chat/ChatToasts'; // P5-T01
import { useOpenChatOnJoin } from '../../features/tabularium/chat/useOpenChatOnJoin'; // P5-T02
import { FloatingReactions, RoomEmoji } from '../../features/reactions'; // P5-T02
import { AILimenChip, useAITabulariumTabs } from '../../features/ai-assistant'; // P5-T26
import { FilesTab } from '../../features/tabularium/files/FilesTab';
import { useI18n } from '../../i18n/react';
import { collabStore } from '../../store/collabStore';
import { peersStore } from '../../store/peersStore';
import { useRoomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { Button } from '../../ui/Button';
import { announce } from '../../ui/announcer';
import { DownloadIcon, LinkIcon, MessageSquareIcon, PanelRightIcon, PencilIcon, SmileIcon, RecordIcon, SettingsIcon, WifiIcon, XIcon } from '../../ui/icons';
import { Spinner } from '../../ui/Spinner'; // P5-T30: LeavingWait
import { useMediaQuery } from '../../ui/useMediaQuery'; // P5-T19
import type { JoinParams } from '../joinParams';
import { controlMap, filterHandlers, gateTileMenu, useButtonFlags } from '../features'; // P5-T24
import { completeLeave, useLeaving } from '../leaveFlow'; // P5-T30
import { getMediaUnlock, getRecording, getRoomSession, loadEditorSession, services, setLeaveGuard } from '../services';
import { PANEL_NETWORK, PANEL_RECORDING, PANEL_SETTINGS, RoomPanels } from './RoomPanels';

export interface RoomProps {
  request: JoinParams;
}

/** Elements of `screenOverlay` kept: a few screens at a time, the rest of the peers of a long call have none. */
const OVERLAY_CACHE_MAX = 32;

const open = (panel: string) => (): void => {
  uiStore.getState().open(panel);
};

// P5-T02: the chat tab (emoji picker, menus, reactions, export) is a chunk of its own, loaded when the drawer first shows it
const ChatTab = lazy(() => import('../../features/tabularium/chat/ChatTab').then((m) => ({ default: m.ChatTab })));
/**
 * The room page: Limen (header), Spatium (video grid), Instrumenta (dock), Tabularium (chat, files, participants).
 *
 * Lifecycle (P4-T19): the effect STARTS the session (`RoomSession.start`, which adopts the join the prejoin already did, or joins)
 * and its cleanup RELEASES it (`RoomSession.release`: a deferred exit that a `start` of the same room in the same tick cancels,
 * so React StrictMode neither leaves nor joins twice). Leaving by the dock goes through `services.room.leave()`.
 *
 * MOUNT POINTS for the features that arrive after this task (one line each, see the markers below):
 *  - `P5 overlay` : full-room overlays (whiteboard, shared player, captions, consent dialogs), inside `<main>`;
 *  - `P5 tile`    : overlay over the shared-screen tile (annotations, P5-T08): the `screenOverlay` prop of `Spatium`, passed below;
 *  - `P5 more`    : MoreMenu slots (`moreSlots`);
 *  - `P5 tiles`   : tile-menu providers (`composeTileMenuItems(...)`);
 *  - `P5 life`    : `build...`/`dispose` of the feature engines belong to `buildEngine` in `app/services.ts` (room lifetime).
 */
export function Room({ request }: RoomProps) {
  const { t } = useI18n();
  const connection = useRoomStore((s) => s.connection);
  const hasEndState = useHasEndState();
  const leaving = useLeaving(); // P5-T30: the exit before a survey / redirect is running
  const mediaUnlock = getMediaUnlock();

  // Start in an effect and release in its cleanup: back navigation and unmount release the whole mesh.
  useEffect(() => {
    const session = getRoomSession();
    // `request.token` was bound to this room by JoinFlow (a token of another room never gets here).
    session?.start(request);
    return () => {
      // the join token and the key are released by the real exit (`finish()`), not here: a StrictMode remount keeps the visit
      session?.release?.();
    };
  }, [request]);

  useEffect(() => {
    document.title = request.roomId;
  }, [request.roomId]);

  // focus and announcement when the room opens
  const main = useRef<HTMLElement>(null);
  const joinedOnce = useRef(false);
  useEffect(() => {
    if (connection !== 'joined' || joinedOnce.current) return;
    joinedOnce.current = true;
    main.current?.focus();
    announce(t('You joined the room', { ns: 'toasts' }));
  }, [connection, t]);

  useOpenChatOnJoin(request.chat, connection); // P5-T02: `chat=1` opens the Tabularium on the Chat tab when the room is joined
  // P5-T02: the room reactions bar (More menu or the `e` shortcut)
  const [emojiOpen, setEmojiOpen] = useState(false);
  const toggleEmoji = useCallback(() => {
    setEmojiOpen((v) => !v);
  }, []);
  const closeEmoji = useCallback(() => {
    setEmojiOpen(false);
  }, []);
  useAdmissionNotice(request.roomId); // P5-T12: a sound and the tab title when a waiting participant is let in while the tab is in the background

  const moderationItems = useTileMenuItems();
  const viewItems = useTileViewMenuItems();
  const aiTabs = useAITabulariumTabs(); // P5-T26: the Assistant tab of the Tabularium (none while the assistant is off)
  const annotateItems = useAnnotateTileMenuItems(); // P5-T08 (P5 tiles): "Annotate this screen" on a shared-screen tile
  const playerItems = usePlayerTileMenuItems(); // P5-T09 (P5 tiles): "Share a video with {{name}}…" on a camera tile
  const geoItems = useGeoTileMenuItems(); // P5-T25 (P5 tiles): "Request location" on the camera tile of another participant, presenter-level only
  const mediaItems = useTileMediaMenuItems(); // P5-T19 (P5 tiles): snapshot, full screen and picture-in-picture of a tile that shows a picture
  // P5-T24: the operator's button flags (`GET /buttons`) switch controls off; the dock, its shortcuts, the More menu and the tile menus read the same table
  const buttonFlags = useButtonFlags();
  const buttons = useMemo(() => controlMap(buttonFlags), [buttonFlags]);
  const tileMenuItems = useMemo(
    () => gateTileMenu(composeTileMenuItems(moderationItems, viewItems, mediaItems, annotateItems, playerItems, geoItems /* P5 tiles: compose the new providers here */), buttonFlags),
    [moderationItems, viewItems, mediaItems, annotateItems, playerItems, geoItems, buttonFlags],
  );

  const editorOpen = useStore(collabStore, (s) => s.editor.open);
  const toggleEditor = useCallback(() => {
    const next = !collabStore.getState().editor.open;
    collabStore.getState().setEditor({ open: next });
    const role = peersStore.getState().self?.role;
    if (next && (role === 'host' || role === 'presenter')) void loadEditorSession().then((s) => s.openForEveryone(), () => undefined);
  }, []);

  // P5-T06: the board opens and closes for everyone (hub: `wb.action`, presenter level); a guest sees it when it opens
  const whiteboardOpen = useStore(collabStore, (s) => s.whiteboard.open);
  const role = useRoomStore((s) => s.role);
  const canControlBoard = canControlWhiteboard(role);
  const toggleWhiteboard = useCallback(() => {
    // the hub decides; a refusal comes back as a result that the board itself reports once it is open
    void (collabStore.getState().whiteboard.open ? closeWhiteboardForAll() : openWhiteboardForAll());
  }, []);

  const captionsSlot = useCaptionsMoreSlot(); // P5-T13
  const voiceSlot = useVoiceMoreSlot(); // P5-T14
  const breakoutSlot = useBreakoutMoreSlot(); // P5-T11: managers only
  const wakeLockSlot = useWakeLockMoreSlot(); // P5-T19: "Keep screen on" (and the audio-only policy on a phone)
  // P5-T19: snapshot, full screen and the floating window are buttons of the Limen; on a narrow header (the width where its words fold into icons)
  // the room snapshot and the floating window move to the More menu (full screen is a desktop action: the tile menu keeps the per-tile one)
  const narrow = useMediaQuery('(max-width: 640px)');
  const saveRoomSnapshot = useRoomSnapshot();
  const floatingWindow = useDocumentPip();
  const moreSlots = useMemo<MoreMenuSlot[]>(
    () => [
      { id: 'chat', label: t('Chat and files', { ns: 'buttons' }), icon: <MessageSquareIcon size={16} />, onSelect: () => { uiStore.getState().openTabularium(); } },
      { id: 'emoji', label: t('Reactions', { ns: 'buttons' }), icon: <SmileIcon size={16} />, pressed: emojiOpen, onSelect: toggleEmoji }, // P5-T02
      { id: 'editor', feature: 'editor', label: t('Shared document', { ns: 'buttons' }), icon: <PencilIcon size={16} />, pressed: editorOpen, onSelect: toggleEditor },
      { id: 'recording', feature: 'recording', label: t('Recording', { ns: 'buttons' }), icon: <RecordIcon size={16} />, onSelect: open(PANEL_RECORDING) },
      { id: 'network', label: t('Network', { ns: 'buttons' }), icon: <WifiIcon size={16} />, onSelect: open(PANEL_NETWORK) },
      { id: 'settings', label: t('Settings', { ns: 'buttons' }), icon: <SettingsIcon size={16} />, onSelect: open(PANEL_SETTINGS) },
      // P5-T06
      { id: 'whiteboard', feature: 'whiteboard', label: t('Whiteboard', { ns: 'labels' }), icon: <WhiteboardIcon size={16} />, pressed: whiteboardOpen, visible: canControlBoard, onSelect: toggleWhiteboard },
      { id: 'player', feature: 'player', label: t('Share a video', { ns: 'buttons' }), icon: <LinkIcon size={16} />, onSelect: () => { openShareVideoDialog(); } }, // P5-T09
      captionsSlot, // P5-T13
      { id: 'polls', feature: 'polls', label: t('Polls', { ns: 'buttons' }), icon: <PollsIcon size={16} />, onSelect: open(PANEL_POLLS) }, // P5-T10
      voiceSlot, // P5-T14
      breakoutSlot, // P5-T11
      wakeLockSlot, // P5-T19
      { id: 'snapshot', label: t('Save room snapshot', { ns: 'buttons' }), icon: <DownloadIcon size={16} />, visible: narrow, onSelect: saveRoomSnapshot }, // P5-T19
      {
        id: 'pip',
        label: floatingWindow.open ? t('Close floating window', { ns: 'buttons' }) : t('Open floating window', { ns: 'buttons' }),
        icon: <PanelRightIcon size={16} />,
        visible: narrow && floatingWindow.available,
        onSelect: floatingWindow.toggle,
      }, // P5-T19
      // P5 more: annotations, geolocation
    ],
    [t, emojiOpen, toggleEmoji, editorOpen, toggleEditor, whiteboardOpen, canControlBoard, toggleWhiteboard, captionsSlot, voiceSlot, breakoutSlot, wakeLockSlot, narrow, saveRoomSnapshot, floatingWindow.open, floatingWindow.available, floatingWindow.toggle],
  );

  const shortcutExtra = useMemo(
    () => filterHandlers({
      settings: () => {
        open(PANEL_SETTINGS)();
      },
      record: () => getRecording().toggle(),
      editor: toggleEditor,
      emoji: toggleEmoji, // P5-T02
      ...(canControlBoard ? { whiteboard: toggleWhiteboard } : {}), // P5-T06
      leave: () => {
        services.room.leave();
        if (!savePending.current) void completeLeave(); // P5-T30: survey / redirect on leave, else the landing page
      },
    }, buttonFlags),
    [toggleEditor, toggleEmoji, canControlBoard, toggleWhiteboard, buttonFlags],
  );

  // the last holder of the shared document is asked to save it before leaving (`services.room.leave` asks the guard first)
  const [askSave, setAskSave] = useState<(() => void) | null>(null);
  const savePending = useRef(false);
  useEffect(() => {
    setLeaveGuard((proceed) => {
      if (!needsSavePrompt()) return false;
      savePending.current = true;
      setAskSave(() => () => {
        proceed();
        void completeLeave(); // P5-T30
      });
      return true;
    });
    return () => {
      setLeaveGuard(null);
    };
  }, []);
  const stay = useCallback(() => {
    savePending.current = false;
    setAskSave(null);
  }, []);

  const onRename = useCallback((displayName: string) => services.room.rename?.(displayName) ?? Promise.resolve({ ok: false as const, code: 'client.disconnected' }), []);
  const onLeft = useCallback(() => {
    if (!savePending.current) void completeLeave(); // the save prompt is open: the exit continues from its buttons (P5-T30: survey / redirect, else the landing page)
  }, []);
  // P5-T14: the voice commands act through the same paths as the dock (flags, features, roles and the leave guard included)
  const voiceLeave = useCallback(() => {
    services.room.leave();
    if (!savePending.current) void completeLeave(); // P5-T30: the same exit as the dock (survey / redirect, else the landing page)
  }, []);
  useVoiceActions({ panels: { settings: PANEL_SETTINGS, network: PANEL_NETWORK, recording: PANEL_RECORDING }, leave: voiceLeave });
  // P5-T08 (P5 tile): the overlay of the annotations on a shared screen. `VideoTile` is memoised on `overlay`, so the element of a tile is
  // made once and kept (a new element at every render of the grid would re-render every screen tile); the cache is bounded.
  const overlays = useRef(new Map<string, ReactNode>());
  const screenOverlay = useCallback((tile: { id: string; peerId: string }): ReactNode => {
    const cache = overlays.current;
    const key = `${tile.id}|${tile.peerId}`;
    let el = cache.get(key);
    if (el === undefined) {
      el = <AnnotateTileOverlay tileId={tile.id} ownerPeerId={tile.peerId} />;
      cache.set(key, el);
      if (cache.size > OVERLAY_CACHE_MAX) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
    }
    return el;
  }, []);

  // P4-T17: denial / kick / room-closed screens replace the room
  if (hasEndState) return <EndState />;
  if (leaving) return <LeavingWait />; // P5-T30
  if (connection === 'lobby') return <WaitingScreen slug={request.roomId} />; // P5-T12

  return (
    <div className="ae-room" data-connection={connection}>
      {/* P5-T24: the wallpaper, at the very back of the room (the room element isolates its stacking context) */}
      <RoomBackgroundLayer roomId={request.roomId} />
      <LimenHeader slug={request.roomId}>
        {/* P5-T12: the lobby panel and the count of who waits (presenter level) */}
        <LobbyButton />
        {/* P5-T26: transparency chip while room data goes to an AI provider */}
        <AILimenChip />
        <ModerationControls />
        {/* P5-T19: room snapshot, full screen and the floating room view (Document PiP: nothing when embedded or unsupported); the flags of the dock gate them */}
        {!narrow && buttons['snapshot'] !== false && <SnapshotAction />}
        {!narrow && buttons['fullscreen'] !== false && <FullscreenAction />}
        {!narrow && buttons['pip'] !== false && <DocumentPipButton />}
      </LimenHeader>
      {/* P5-T19: the compact room view of the floating window (the toggle is a Limen button or a More menu row); leaving the room closes the window */}
      {buttons['pip'] !== false && (
        <DocumentPipPortal>
          <CompactRoom />
        </DocumentPipPortal>
      )}
      <main id="main" ref={main} tabIndex={-1} className="ae-room__spatium" aria-label={t('Participants')}>
        <RecordingNotice />
        {/* P5-T11: the breakout session (where you are, the countdown, return / help), the move in progress, the messages of the presenters */}
        <BreakoutBanner />
        <Spatium {...(mediaUnlock === null ? {} : { mediaUnlock })} tileMenuItems={tileMenuItems} screenOverlay={screenOverlay} />
        {editorOpen && (
          <section className="ae-room__editor" aria-label={t('Shared document', { ns: 'labels' })}>
            <Button
              variant="ghost"
              size="sm"
              startIcon={<XIcon />}
              onClick={() => {
                collabStore.getState().setEditor({ open: false });
              }}
            >
              {t('Close', { ns: 'buttons' })}
            </Button>
            <EditorPanel />
          </section>
        )}
        {/* P5-T06: the board is the same for everyone; its chunk (Fabric) loads when it first opens */}
        {whiteboardOpen && (
          <div className="ae-room__whiteboard">
            <WhiteboardPanel />
          </div>
        )}
        {/* P5-T09: the shared player renders nothing while no player is open */}
        <Player />
        {/* P5-T13: the caption box (floating, pinned under the grid, or maximised) */}
        <CaptionsPanel />
        {/* P5-T25: the cards with the answers to the location requests of this user; the consent prompt is a modal of its own */}
        <GeoLocationCards />
        <GeoConsentDialog />
        {/* P5-T14: the "You say" banner (and the alert of a stopped recogniser) */}
        <YouSay />
        {/* P5-T27: a room framed by a page that withholds camera/microphone says so */}
        <EmbedNotice />
        {/* P5-T02: the floating reactions and the reactions bar */}
        <FloatingReactions />
        <RoomEmoji open={emojiOpen} onClose={closeEmoji} />
        {/* P5 overlay: the other overlays mount here */}
      </main>
      <div className="ae-room__instrumenta">
        <PushToTalk buttons={buttons} extra={shortcutExtra}>
          <DockVisibility>
            <Dock buttons={buttons} slots={moreSlots} onLeft={onLeft} />
          </DockVisibility>
        </PushToTalk>
      </div>
      <div className="ae-room__tabularium">
        <Tabularium chatPanel={<Suspense fallback={null}><ChatTab /></Suspense>} filesPanel={<FilesTab />} participants={{ renderActions: renderParticipantActions, onRename }} extraTabs={aiTabs} />
      </div>
      <Notices />
      {/* P5-T01: toasts for the messages that arrive while the chat is not on screen */}
      <ChatToasts />
      {/* P5-T02: the message and reaction tones, and the notification sounds switch */}
      <ChatSounds />
      <ModerationDialogs />
      {/* P5-T13: the start dialog (More menu) and the consent dialog (a presenter asked the room to caption) */}
      <CaptionsStartDialog />
      <CaptionsConsentDialog />
      {/* P5-T14: the help panel (More menu or "help" by voice) and the question after "leave" */}
      <VoicePanel />
      <VoiceLeaveQuestion />
      {/* P5-T22: RoomPanels hosts the tabbed SettingsDialog (it opens from the More menu, the `o` shortcut and `openSettings(tab)`) */}
      <RoomPanels />
      {/* P5-T12 */}
      <LobbyPanel />
      {/* P5-T09 */}
      <ShareVideoDialog />
      {/* P5-T10: the polls panel (a modal opened from the More menu) and the notice of a poll started by somebody else */}
      <PollsDialog />
      <PollsNotices />
      {/* P5-T11: the manager's dialog */}
      <BreakoutPanel />
      <LeaveSavePrompt
        open={askSave !== null}
        onCancel={stay}
        onContinue={() => {
          const go = askSave;
          savePending.current = false;
          setAskSave(null);
          go?.();
        }}
      />
    </div>
  );
}

/** P5-T30: the exit (recording saved, room left) runs before the page goes to the survey / redirect URL. */
function LeavingWait() {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    announce(t('Leaving the room…', { ns: 'toasts' }));
  }, [t]);
  return (
    <main id="main" className="ae-room-wait" data-testid="leaving-wait">
      <h1 ref={heading} tabIndex={-1} className="ae-room-wait__title">
        {t('Leaving the room…', { ns: 'dialogs' })}
      </h1>
      <p className="ae-room-wait__body" role="status">
        <Spinner /> {t('Saving your session. You will be taken on in a moment.', { ns: 'dialogs' })}
      </p>
    </main>
  );
}

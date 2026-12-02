/**
 * Button feature flags: the operator can switch controls of the room off (`buttons:` in the server config, `GET /buttons`).
 *
 * The document is `{message: {<group>: {<flag>: boolean}}|false}`; the groups are the places the controls live in. A flag that is absent is ON
 * (the UI default): the document only has to list what it wants changed. The names below are the ones this UI knows; others in the document are
 * ignored. The same names are used by the voice commands and the keyboard shortcuts: a control that is off has no button, no menu entry, no
 * shortcut and no voice command (`controlEnabled`).
 *
 * These flags are about what is SHOWN. They are not access control: the server decides what a participant may do.
 */
import { createStore, useStore, type StoreApi } from 'zustand';

import { getUiConfig } from './uiConfigApi';

/** Every flag by group (77 in all). */
export const BUTTON_FLAGS = {
  /** Dock, More menu and the room header. */
  main: [
    'mic', 'cam', 'screen', 'hand', 'swap_camera', 'more', 'leave', 'chat', 'whiteboard', 'editor',
    'recording', 'network', 'settings', 'share_room', 'fullscreen', 'pip', 'player', 'captions', 'emoji', 'annotate',
  ],
  /** Chat composer and messages. */
  chat: ['emoji', 'gif', 'markdown', 'translate', 'attach', 'export', 'clear', 'private', 'reactions', 'edit_delete', 'share_video'],
  /** Live captions. */
  caption: ['start', 'language', 'position', 'maximize', 'save', 'engine'],
  /** Settings tabs and the settings inside them. */
  settings: [
    'room', 'recording', 'video', 'audio', 'video_share', 'profile', 'shortcuts', 'connectivity', 'network', 'layout',
    'styling', 'room_background', 'languages', 'about', 'noise_suppression', 'virtual_background',
  ],
  /** What the user can do to somebody else's tile. */
  remote: ['audio_click_allowed', 'video_click_allowed', 'stop_screen', 'kick', 'ban', 'player_share', 'geo_request', 'volume'],
  /** What the user can do to the own tile and the view. */
  local: ['mirror', 'privacy', 'hide_me', 'snapshot', 'zoom', 'focus'],
  /** The whiteboard toolbar. */
  whiteboard: ['draw', 'shapes', 'text', 'image', 'undo_redo', 'import', 'export'],
  /** The @ai controls. */
  ai: ['chat', 'summary', 'broadcast'],
} as const;

export type ButtonGroup = keyof typeof BUTTON_FLAGS;
export const BUTTON_GROUPS = Object.keys(BUTTON_FLAGS) as ButtonGroup[];
export type ButtonFlag<G extends ButtonGroup = ButtonGroup> = (typeof BUTTON_FLAGS)[G][number];

/** The flags a document set; what is not here is on. */
export type ButtonFlags = { readonly [G in ButtonGroup]?: Readonly<Partial<Record<ButtonFlag<G>, boolean>>> };

export const NO_BUTTON_FLAGS: ButtonFlags = Object.freeze({});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Turns the `message` of `GET /buttons` into flags. Unknown groups and flags and non-boolean values are dropped; nothing throws. */
export function parseButtons(message: unknown): ButtonFlags {
  if (!isRecord(message)) return NO_BUTTON_FLAGS;
  const out: Partial<Record<ButtonGroup, Partial<Record<string, boolean>>>> = {};
  for (const group of BUTTON_GROUPS) {
    const raw = Object.hasOwn(message, group) ? message[group] : undefined;
    if (!isRecord(raw)) continue;
    const known: readonly string[] = BUTTON_FLAGS[group];
    const flags: Partial<Record<string, boolean>> = {};
    for (const name of known) {
      const value = Object.hasOwn(raw, name) ? raw[name] : undefined;
      if (typeof value === 'boolean') flags[name] = value;
    }
    if (Object.keys(flags).length > 0) out[group] = flags;
  }
  return out;
}

/** False only when the document turned the flag off. */
export function flagOn<G extends ButtonGroup>(flags: ButtonFlags, group: G, flag: ButtonFlag<G>): boolean {
  const flagsOfGroup: Readonly<Partial<Record<string, boolean>>> | undefined = flags[group];
  return flagsOfGroup?.[flag] !== false;
}

// ------------------------------------------------------------------------------------------------ controls

type FlagRef = { [G in ButtonGroup]: readonly [G, ButtonFlag<G>] }[ButtonGroup];

/**
 * The flag behind each control. Keys are the ids the dock, the More menu, the tile menus, the keyboard shortcuts and the voice commands
 * already use; the same table answers for all of them.
 */
export const CONTROL_FLAGS: Readonly<Record<string, FlagRef>> = {
  // dock and More menu (ids of `Dock` and of `MoreMenuSlot`)
  mic: ['main', 'mic'],
  cam: ['main', 'cam'],
  screen: ['main', 'screen'],
  hand: ['main', 'hand'],
  swapCamera: ['main', 'swap_camera'],
  more: ['main', 'more'],
  leave: ['main', 'leave'],
  chat: ['main', 'chat'],
  whiteboard: ['main', 'whiteboard'],
  editor: ['main', 'editor'],
  recording: ['main', 'recording'],
  network: ['main', 'network'],
  settings: ['main', 'settings'],
  player: ['main', 'player'],
  captions: ['main', 'captions'],
  // shortcut actions that have no button of their own id
  record: ['main', 'recording'],
  emoji: ['main', 'emoji'],
  shortcuts: ['settings', 'shortcuts'],
  // settings tabs (`settingsTab.<id>` of SettingsDialog; Shortcuts is the `shortcuts` row above, Styling reads its own flags)
  'settingsTab.room': ['settings', 'room'],
  'settingsTab.recording': ['settings', 'recording'],
  'settingsTab.video': ['settings', 'video'],
  'settingsTab.audio': ['settings', 'audio'],
  'settingsTab.videoshare': ['settings', 'video_share'],
  'settingsTab.profile': ['settings', 'profile'],
  'settingsTab.shortcuts': ['settings', 'shortcuts'],
  'settingsTab.connectivity': ['settings', 'connectivity'],
  'settingsTab.network': ['settings', 'network'],
  'settingsTab.layout': ['settings', 'layout'],
  'settingsTab.languages': ['settings', 'languages'],
  'settingsTab.about': ['settings', 'about'],
  // tile menus
  'moderation.mute': ['remote', 'audio_click_allowed'],
  'moderation.hide': ['remote', 'video_click_allowed'],
  'moderation.stopScreen': ['remote', 'stop_screen'],
  'moderation.kick': ['remote', 'kick'],
  'moderation.ban': ['remote', 'ban'],
  'player.share': ['remote', 'player_share'],
  'geo.request': ['remote', 'geo_request'],
  'annotate.toggle': ['main', 'annotate'],
  'view.volume': ['remote', 'volume'],
  'view.focus': ['local', 'focus'],
  'view.zoomIn': ['local', 'zoom'],
  'view.zoomOut': ['local', 'zoom'],
  'view.mirror': ['local', 'mirror'],
  'view.privacy': ['local', 'privacy'],
  'view.hideMe': ['local', 'hide_me'],
  snapshot: ['local', 'snapshot'],
  fullscreen: ['main', 'fullscreen'],
  pip: ['main', 'pip'],
  // voice commands of the same names
  'annotate.start': ['main', 'annotate'],
  'player.open': ['main', 'player'],
  'captions.start': ['caption', 'start'],
};

/**
 * Flags that a component reads directly with `useButtonFlag(group, flag)` (no control id in the table above). A test keeps this list equal to the
 * `useButtonFlag` calls found in the sources.
 */
export const COMPONENT_FLAGS: readonly string[] = [
  'main.share_room',
  'settings.room_background',
  'settings.styling',
  // P5-T02: the chat controls
  'chat.emoji',
  'chat.markdown',
  'chat.export',
  'chat.clear',
  'chat.private',
  'chat.reactions',
  'chat.edit_delete',
  'chat.share_video',
  // P5-T03: GIF picker and translation
  'chat.gif',
  'chat.translate',
  // P5-T26: the assistant
  'ai.chat',
  'ai.summary',
  'ai.broadcast',
];

/** Flags (`group.flag`) that no control table entry and no component reads yet: the operator can set them, nothing happens. Debt made visible. */
export function unwiredFlags(): string[] {
  const used = new Set<string>(COMPONENT_FLAGS);
  for (const [group, flag] of Object.values(CONTROL_FLAGS)) used.add(`${group}.${flag}`);
  return BUTTON_GROUPS.flatMap((g) => BUTTON_FLAGS[g].map((f) => `${g}.${f}`)).filter((id) => !used.has(id));
}

/** An id may carry the tile it is for (`snapshot:<tileId>`): the control is what comes before the colon. */
const controlOf = (id: string): string => (id.includes(':') ? id.slice(0, id.indexOf(':')) : id);

/** True unless a flag turned the control off. An id this table does not know is not gated. */
export function controlEnabled(flags: ButtonFlags, id: string): boolean {
  const control = controlOf(id);
  const ref = Object.hasOwn(CONTROL_FLAGS, control) ? CONTROL_FLAGS[control] : undefined;
  if (ref === undefined) return true;
  const [group, flag] = ref;
  const flagsOfGroup: Readonly<Partial<Record<string, boolean>>> | undefined = flags[group];
  return flagsOfGroup?.[flag] !== false;
}

/**
 * The `buttons` prop of the dock and of the shortcut layer: `{<control id>: false}` for every control that is off (`Dock` hides a control whose
 * entry is `false`; a missing entry is on).
 */
export function controlMap(flags: ButtonFlags): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const id of Object.keys(CONTROL_FLAGS)) if (!controlEnabled(flags, id)) out[id] = false;
  return out;
}

/** Items (`{id}`) that survive the flags; the array is returned as it came when nothing is filtered. */
export function filterControls<T extends { readonly id: string }>(items: readonly T[], flags: ButtonFlags): readonly T[] {
  return items.some((item) => !controlEnabled(flags, item.id)) ? items.filter((item) => controlEnabled(flags, item.id)) : items;
}

/** Handlers of shortcut actions that survive the flags (an action whose control is off gets no handler). */
export function filterHandlers<T>(handlers: Readonly<Record<string, T>>, flags: ButtonFlags): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [action, handler] of Object.entries(handlers)) if (controlEnabled(flags, action)) out[action] = handler;
  return out;
}

/**
 * A tile-menu provider (`Grid.tileMenuItems`) without the entries whose control is off. The arrays it returns keep their identity while the
 * arrays of the provider do (the tile memoises on them); a menu left with no entry gives `undefined`, so no empty menu button is drawn; an entry
 * that would now start the menu does not keep a separator above it.
 */
export function gateTileMenu<A, T extends { readonly id: string; readonly separatorBefore?: boolean }>(
  provider: (tile: A) => readonly T[] | undefined,
  flags: ButtonFlags,
): (tile: A) => readonly T[] | undefined {
  if (Object.keys(controlMap(flags)).length === 0) return provider;
  const cache = new WeakMap<readonly T[], readonly T[]>();
  return (tile) => {
    const items = provider(tile);
    if (items === undefined) return undefined;
    let gated = cache.get(items);
    if (gated === undefined) {
      const kept = filterControls(items, flags);
      const first = kept[0];
      gated = kept === items || first?.separatorBefore !== true ? kept : [{ ...first, separatorBefore: false }, ...kept.slice(1)];
      cache.set(items, gated);
    }
    return gated.length === 0 ? undefined : gated;
  };
}

// ------------------------------------------------------------------------------------------------ the store

export interface ButtonFlagsState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  flags: ButtonFlags;
}

export interface ButtonFlagsStore extends StoreApi<ButtonFlagsState> {
  /** Loads `GET /buttons` once; after a failure the next call tries again. Never rejects; on failure every control stays on. */
  load(fetchImpl?: typeof fetch): Promise<void>;
}

export function createButtonFlagsStore(): ButtonFlagsStore {
  const store = createStore<ButtonFlagsState>()(() => ({ status: 'idle', flags: NO_BUTTON_FLAGS }));
  let inflight: Promise<void> | null = null;
  return Object.assign(store, {
    load(fetchImpl?: typeof fetch): Promise<void> {
      if (store.getState().status === 'ready') return Promise.resolve();
      if (inflight !== null) return inflight;
      store.setState({ status: 'loading' });
      const run = getUiConfig('/buttons', fetchImpl).then((result) => {
        inflight = null;
        store.setState(result.ok ? { status: 'ready', flags: parseButtons(result.message) } : { status: 'failed', flags: NO_BUTTON_FLAGS });
      });
      inflight = run;
      return run;
    },
  });
}

export const buttonFlagsStore: ButtonFlagsStore = createButtonFlagsStore();

/** The flags of the server (all on until they are loaded or when they cannot be). */
export function useButtonFlags(): ButtonFlags {
  return useStore(buttonFlagsStore, (s) => s.flags);
}

/** One flag as a boolean: `useButtonFlag('chat', 'gif')`. */
export function useButtonFlag<G extends ButtonGroup>(group: G, flag: ButtonFlag<G>): boolean {
  return useStore(buttonFlagsStore, (s) => flagOn(s.flags, group, flag));
}

/** Non-React read of one control (voice commands, shortcut handlers). */
export function isControlEnabled(id: string): boolean {
  return controlEnabled(buttonFlagsStore.getState().flags, id);
}
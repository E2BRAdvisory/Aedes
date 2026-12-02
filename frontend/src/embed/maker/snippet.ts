/**
 * Snippet generator of the maker page (/maker): turns the options of the form into the code an embedder pastes in a page.
 * Plain TypeScript (no React). Every value goes through the same validators the runtime uses (pickJoinOptions,
 * parseWidgetInput, cleanLength), so a snippet never carries an option the iframe API or the widget would ignore, and
 * every value is escaped for the place it lands in: HTML attributes (&, <, >, quotes) or a JavaScript string literal
 * (JSON plus <, >, &, U+2028/2029, so a value can neither close the script element nor break the string).
 * The peer token is never written into a snippet: it is a credential, and a snippet is meant to be copied around.
 */
import { IFRAME_ALLOW, buildJoinUrl, isValidRoomId, parseDomain, pickJoinOptions, type JoinOptions } from '../common';
import { cleanLength } from '../roomFrame';
import { PANEL_HEIGHT, PANEL_WIDTH, WIDGET_POSITIONS, WIDGET_STATES, WIDGET_THEMES, parseWidgetInput } from '../widgetConfig';

export const SNIPPET_KINDS = ['iframe', 'iframe-api', 'widget', 'widget-js'] as const;
export type SnippetKind = (typeof SNIPPET_KINDS)[number];

export { WIDGET_POSITIONS, WIDGET_STATES, WIDGET_THEMES, PANEL_HEIGHT, PANEL_WIDTH };

/** The form: every field is text (an empty string = "not set"; a tri-state boolean is '', 'true' or 'false'). */
export interface MakerInput {
  kind: SnippetKind;
  domain: string;
  room: string;
  // join options (iframe, iframe API and widget)
  name: string;
  avatar: string;
  audio: string;
  video: string;
  screen: string;
  chat: string;
  hide: string;
  notify: string;
  duration: string;
  // iframe and iframe API
  title: string;
  width: string;
  height: string;
  // widget
  theme: string;
  state: string;
  position: string;
  draggable: string;
  subtitle: string;
  onlineText: string;
  offlineText: string;
  buttonLabel: string;
  expertImages: string;
  expertNames: string;
  showMinimize: string;
  showClose: string;
  showPopup: string;
  popup: string;
  checkStatus: string;
  statusInterval: string;
}

export const EMPTY_MAKER_INPUT: Readonly<MakerInput> = {
  kind: 'iframe-api',
  domain: '',
  room: '',
  name: '',
  avatar: '',
  audio: '',
  video: '',
  screen: '',
  chat: '',
  hide: '',
  notify: '',
  duration: '',
  title: '',
  width: '',
  height: '',
  theme: '',
  state: '',
  position: '',
  draggable: '',
  subtitle: '',
  onlineText: '',
  offlineText: '',
  buttonLabel: '',
  expertImages: '',
  expertNames: '',
  showMinimize: '',
  showClose: '',
  showPopup: '',
  popup: '',
  checkStatus: '',
  statusInterval: '',
};

export type MakerError = 'domain' | 'room';
export type MakerResult = { ok: true; code: string; url: string | null } | { ok: false; errors: MakerError[] };

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text for an HTML attribute value written between double quotes (safe between single quotes as well). */
export function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
}

const BACKSLASH = String.fromCharCode(92);
const JS_UNSAFE = new RegExp('[<>&' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');

/** A JavaScript string literal that can sit inside an inline script element. */
export function jsString(value: string): string {
  return JSON.stringify(value).replace(JS_UNSAFE, (c) => BACKSLASH + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

type Scalar = string | number | boolean;
type Entry = readonly [camel: string, kebab: string, value: Scalar];

const JOIN_KEYS = ['name', 'avatar', 'audio', 'video', 'screen', 'chat', 'hide', 'notify', 'duration'] as const;

function joinEntries(join: JoinOptions): Entry[] {
  const out: Entry[] = [];
  for (const key of JOIN_KEYS) {
    const v = join[key];
    if (v !== undefined) out.push([key, key, v]);
  }
  return out;
}

function widgetEntries(input: MakerInput, room: string): Entry[] {
  const w = parseWidgetInput({
    theme: input.theme,
    state: input.state,
    position: input.position,
    draggable: input.draggable,
    title: input.title,
    subtitle: input.subtitle,
    online_text: input.onlineText,
    offline_text: input.offlineText,
    button_label: input.buttonLabel,
    expert_images: input.expertImages,
    expert_names: input.expertNames,
    show_minimize: input.showMinimize,
    show_close: input.showClose,
    show_popup: input.showPopup,
    popup: input.popup,
    check_status: input.checkStatus,
    status_interval: input.statusInterval,
    width: input.width,
    height: input.height,
  });
  const out: Entry[] = [];
  if (room !== '') out.push(['room', 'room', room]);
  const add = (camel: string, kebab: string, value: Scalar | undefined): void => {
    if (value !== undefined) out.push([camel, kebab, value]);
  };
  add('theme', 'theme', w.theme);
  add('state', 'state', w.state);
  add('position', 'position', w.position);
  add('draggable', 'draggable', w.draggable);
  add('title', 'title', w.title ?? undefined);
  add('subtitle', 'subtitle', w.subtitle ?? undefined);
  add('onlineText', 'online-text', w.onlineText ?? undefined);
  add('offlineText', 'offline-text', w.offlineText ?? undefined);
  add('buttonLabel', 'button-label', w.buttonLabel ?? undefined);
  if (w.experts !== undefined && w.experts.length > 0) {
    // the data attribute is a comma separated list: a comma inside a value would shift the pairs
    const usable = w.experts.filter((e) => !e.image.includes(','));
    if (usable.length > 0) {
      add('expertImages', 'expert-images', usable.map((e) => e.image).join(','));
      add('expertNames', 'expert-names', usable.map((e) => e.name.replace(/,/g, ' ')).join(','));
    }
  }
  add('showMinimize', 'show-minimize', w.showMinimize);
  add('showClose', 'show-close', w.showClose);
  add('showPopup', 'show-popup', w.showPopup);
  add('popup', 'popup', w.popup);
  add('checkStatus', 'check-status', w.checkStatus);
  add('statusInterval', 'status-interval', w.statusIntervalMs === undefined ? undefined : w.statusIntervalMs / 1000);
  add('width', 'width', w.width);
  add('height', 'height', w.height);
  return out;
}

function literal(v: Scalar): string {
  return typeof v === 'string' ? jsString(v) : String(v);
}

function objectLiteral(entries: readonly (readonly [string, Scalar])[], indent: string): string {
  return entries.map(([k, v]) => indent + k + ': ' + literal(v) + ',').join('\n');
}

/** width/height of the plain iframe: pixels and percentages are attributes, other units go to style. */
function frameSize(raw: string, fallback: string): { attr: string | null; css: string | null } {
  const value = raw.trim() === '' ? fallback : cleanLength(raw, fallback);
  const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
  if (px !== null) return { attr: px[1] ?? null, css: null };
  if (/^\d+(?:\.\d+)?%$/.test(value)) return { attr: value, css: null };
  return { attr: null, css: value };
}

/** Validates the form and writes the snippet. url is the join URL for the two iframe kinds (shown next to the code). */
export function generateSnippet(input: MakerInput): MakerResult {
  const origin = parseDomain(input.domain);
  const room = input.room.trim();
  const needsRoom = input.kind === 'iframe' || input.kind === 'iframe-api';
  const errors: MakerError[] = [];
  if (origin === null) errors.push('domain');
  if (needsRoom ? !isValidRoomId(room) : room !== '' && !isValidRoomId(room)) errors.push('room');
  if (origin === null || errors.length > 0) return { ok: false, errors };

  const picked = pickJoinOptions({
    name: input.name,
    avatar: input.avatar,
    audio: input.audio,
    video: input.video,
    screen: input.screen,
    chat: input.chat,
    hide: input.hide,
    notify: input.notify,
    duration: input.duration,
  });
  const join: JoinOptions = picked; // no token key: pickJoinOptions only reads the ones listed above

  switch (input.kind) {
    case 'iframe': {
      const url = buildJoinUrl(origin, room, join);
      const title = input.title.trim() === '' ? 'Aedes video room' : input.title.trim().slice(0, 120);
      const w = frameSize(input.width, '100%');
      const h = frameSize(input.height, '640px');
      const style = ['border:0', w.css === null ? null : 'width:' + w.css, h.css === null ? null : 'height:' + h.css].filter((s) => s !== null).join(';');
      const attrs = [
        'src="' + escapeAttr(url) + '"',
        'title="' + escapeAttr(title) + '"',
        'allow="' + escapeAttr(IFRAME_ALLOW) + '"',
        'allowfullscreen',
        w.attr === null ? null : 'width="' + escapeAttr(w.attr) + '"',
        h.attr === null ? null : 'height="' + escapeAttr(h.attr) + '"',
        'style="' + escapeAttr(style) + '"',
      ].filter((a) => a !== null);
      return { ok: true, url, code: '<iframe\n  ' + attrs.join('\n  ') + '\n></iframe>' };
    }
    case 'iframe-api': {
      const entries: (readonly [string, Scalar])[] = [['room', room], ...joinEntries(join).map(([k, , v]) => [k, v] as const)];
      if (input.title.trim() !== '') entries.push(['title', input.title.trim().slice(0, 120)]);
      if (input.width.trim() !== '') entries.push(['width', cleanLength(input.width, '100%')]);
      if (input.height.trim() !== '') entries.push(['height', cleanLength(input.height, '640px')]);
      const code = [
        '<script src="' + escapeAttr(origin + '/embed/iframe-api.js') + '"></script>',
        '<script>',
        '  new AedesIframeApi(' + jsString(origin) + ', {',
        objectLiteral(entries, '    '),
        '  });',
        '</script>',
      ].join('\n');
      return { ok: true, url: buildJoinUrl(origin, room, join), code };
    }
    case 'widget': {
      const entries = [...widgetEntries(input, room), ...joinEntries(join)];
      const attrs = entries.map(([, kebab, v]) => '\n  data-' + kebab + '="' + escapeAttr(String(v)) + '"');
      const code = '<script\n  src="' + escapeAttr(origin + '/embed/widget.js') + '"\n  data-aedes-widget' + attrs.join('') + '\n></script>';
      return { ok: true, url: null, code };
    }
    case 'widget-js': {
      const all = [...widgetEntries(input, room), ...joinEntries(join)];
      const entries: (readonly [string, Scalar])[] = [['domain', origin], ...all.map(([k, , v]) => [k, v] as const)];
      const code = [
        '<script src="' + escapeAttr(origin + '/embed/widget.js') + '"></script>',
        '<script>',
        '  AedesWidget.create({',
        objectLiteral(entries, '    '),
        '  });',
        '</script>',
      ].join('\n');
      return { ok: true, url: null, code };
    }
  }
}

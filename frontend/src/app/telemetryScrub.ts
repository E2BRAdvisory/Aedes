/**
 * What may leave this page toward an analytics or error service, and nothing else (P6-T12).
 *
 * The rule is an allow-list, not a clean-up: the page address is reduced to a route template (`/join/:room`: the room name is a secret for people
 * who were not invited), error messages are dropped (they can hold a chat line or a display name), and the only text of a stack that is sent is
 * what the code itself wrote (function names, script paths, line and column). A `#clavis` key lives in the address fragment, so the fragment, the
 * query and any credentials are cut from every URL; text that still names the key (`clavis=...`) is blanked as a second line of defence.
 */
import { APP_ROUTES } from './navigation';

const ROUTES: readonly string[] = APP_ROUTES;
/** The route template of a pathname: known pages as they are, a room page as `/join/:room`, anything else as `/other`. */
export function scrubPath(pathname: string): string {
  let path = pathname.split(/[?#]/)[0] ?? '/';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path.startsWith('/join/')) return '/join/:room';
  return ROUTES.includes(path) ? path : '/other';
}

/** `origin` + route template of an absolute http(s) URL, or the template of a path. Fragment, query and credentials never survive; anything else is `/other`. */
export function scrubUrl(raw: string): string {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) return scrubPath(raw);
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? `${u.origin}${scrubPath(u.pathname)}` : '/other';
  } catch {
    return '/other';
  }
}

/** Blanks every mention of a room key, whatever surrounds it. */
export function scrubKeyMentions(text: string): string {
  return text.replace(/clavis[^\s"'<>)\]]*/gi, '[key]');
}

export interface ScrubbedFrame {
  function?: string;
  filename: string;
  lineno?: number;
  colno?: number;
}

const FUNCTION_NAME = /^[\w$.<>[\] ]{1,80}$/;
const FRAME_V8 = /^\s*at\s+(?:(.+?)\s+\()?((?:https?:|blob:|file:|chrome-extension:|moz-extension:)?[^\s()]+?):(\d+):(\d+)\)?\s*$/;
const FRAME_GECKO = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;
export const MAX_FRAMES = 50;

/**
 * The stack without the error message. V8 puts `Name: message` ahead of the frames and a message can span lines, so a line of it can look like a
 * frame (`    at Alice (https://x.test/a.js:1:1)`). The message is cut out before anything is parsed; Gecko and WebKit stacks have no header.
 * A message that was reassigned after the stack was captured is not in the text any more and cannot be cut: the stack keeps the original one.
 */
function withoutMessage(stack: string, message: string | undefined): string {
  if (message === undefined || message === '') return stack;
  const at = stack.indexOf(message);
  return at < 0 ? stack : `${stack.slice(0, at)}${stack.slice(at + message.length)}`;
}

/**
 * Frames of a `Error.stack` as code locations only. Lines that are not a frame (the message line of a V8 stack) are dropped, and `message`
 * (the `Error.message` the stack was taken from) is removed from the text first, so that no line of it can be read as a frame.
 */
export function scrubStack(stack: string | undefined, message?: string): ScrubbedFrame[] {
  if (stack === undefined) return [];
  const frames: ScrubbedFrame[] = [];
  for (const line of withoutMessage(stack, message).split('\n').slice(0, 200)) {
    const m = FRAME_V8.exec(line) ?? FRAME_GECKO.exec(line);
    if (m === null) continue;
    const [, fn, file, l, c] = m;
    if (file === undefined || l === undefined || c === undefined) continue;
    const frame: ScrubbedFrame = { filename: scrubFile(file), lineno: Number(l), colno: Number(c) };
    if (fn !== undefined && FUNCTION_NAME.test(fn)) frame.function = fn;
    frames.push(frame);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames.reverse(); // the service wants the oldest call first
}

/** A script URL keeps its origin and path (the hashed file name is what makes a frame readable) but loses query, fragment and credentials. */
function scrubFile(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '[redacted]';
    return `${u.origin}${u.pathname}`;
  } catch {
    return '[redacted]';
  }
}

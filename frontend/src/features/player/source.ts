import { isSafePlayerUrl } from '../../app/services';

/**
 * What the player can do with a shared link. The URL comes from another participant: nothing of it reaches an `src` unless
 * it passed `isSafePlayerUrl` (https, public host, no credentials) and, for the embedded services, the identifier was
 * extracted and validated and the embed address REBUILT from it (the peer's string is never interpolated).
 */
export type PlayerSource =
  | { kind: 'youtube'; id: string; startSeconds: number | null; embedUrl: string; pageUrl: string }
  | { kind: 'vimeo'; id: string; hash: string | null; embedUrl: string; pageUrl: string }
  | { kind: 'video'; url: string; host: string }
  | { kind: 'audio'; url: string; host: string }
  | { kind: 'unsupported' };

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);
const VIMEO_ID = /^[0-9]{1,12}$/;
const VIMEO_HASH = /^[0-9a-f]{6,32}$/;
const AUDIO_EXTENSION = /\.(mp3|oga|wav|m4a|aac|flac)$/i;
/** A start offset can be written `90`, `1m30s` or `1h2m3s`; one day is more than enough. */
const START_LIMIT_SECONDS = 86_400;

function parseStart(raw: string | null): number | null {
  if (raw === null || raw === '') return null;
  let seconds: number;
  if (/^[0-9]{1,6}s?$/.test(raw)) {
    seconds = Number(raw.replace('s', ''));
  } else {
    const m = /^(?:([0-9]{1,3})h)?(?:([0-9]{1,4})m)?(?:([0-9]{1,6})s)?$/.exec(raw);
    if (!m) return null;
    seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  }
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= START_LIMIT_SECONDS ? seconds : null;
}

function youtubeId(u: URL): string | null {
  const segments = u.pathname.split('/').filter((s) => s !== '');
  let candidate: string | null = null;
  if (u.hostname === 'youtu.be' || u.hostname === 'www.youtu.be') {
    candidate = segments[0] ?? null;
  } else if (YOUTUBE_HOSTS.has(u.hostname)) {
    if (segments[0] === 'watch') candidate = u.searchParams.get('v');
    else if (segments[0] === 'embed' || segments[0] === 'shorts' || segments[0] === 'live' || segments[0] === 'v') candidate = segments[1] ?? null;
  }
  return candidate !== null && YOUTUBE_ID.test(candidate) ? candidate : null;
}

function vimeoParts(u: URL): { id: string; hash: string | null } | null {
  if (!VIMEO_HOSTS.has(u.hostname)) return null;
  const segments = u.pathname.split('/').filter((s) => s !== '');
  if (segments[0] === 'video') segments.shift(); // player.vimeo.com/video/<id>
  const id = segments[0] ?? '';
  if (!VIMEO_ID.test(id)) return null;
  const fromPath = segments[1] ?? '';
  const fromQuery = u.searchParams.get('h') ?? '';
  const hash = [fromPath, fromQuery].find((h) => VIMEO_HASH.test(h)) ?? null;
  return { id, hash };
}

/** Classifies a shared link. Pure; never throws. */
export function resolvePlayerSource(url: string): PlayerSource {
  if (!isSafePlayerUrl(url)) return { kind: 'unsupported' };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'unsupported' };
  }
  const yt = youtubeId(u);
  if (yt !== null) {
    const startSeconds = parseStart(u.searchParams.get('t') ?? u.searchParams.get('start'));
    const query = new URLSearchParams({ rel: '0', playsinline: '1' });
    if (startSeconds !== null) query.set('start', String(startSeconds));
    return {
      kind: 'youtube',
      id: yt,
      startSeconds,
      embedUrl: `https://www.youtube-nocookie.com/embed/${yt}?${query.toString()}`,
      pageUrl: `https://www.youtube.com/watch?v=${yt}${startSeconds === null ? '' : `&t=${startSeconds}s`}`,
    };
  }
  const vimeo = vimeoParts(u);
  if (vimeo !== null) {
    return {
      kind: 'vimeo',
      id: vimeo.id,
      hash: vimeo.hash,
      embedUrl: `https://player.vimeo.com/video/${vimeo.id}${vimeo.hash === null ? '' : `?h=${vimeo.hash}`}`,
      pageUrl: `https://vimeo.com/${vimeo.id}${vimeo.hash === null ? '' : `/${vimeo.hash}`}`,
    };
  }
  // a video or audio YouTube/Vimeo-looking host that did not give an id is not a medium either
  if (YOUTUBE_HOSTS.has(u.hostname) || u.hostname === 'youtu.be' || VIMEO_HOSTS.has(u.hostname)) return { kind: 'unsupported' };
  const host = u.hostname;
  return AUDIO_EXTENSION.test(u.pathname) ? { kind: 'audio', url: u.href, host } : { kind: 'video', url: u.href, host };
}

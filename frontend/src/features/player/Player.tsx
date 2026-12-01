import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { getPlayer, type PlayerApi } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useCollabStore } from '../../store/collabStore';
import { useRoomStore } from '../../store/roomStore';
import { usePeersStore } from '../../store/peersStore';
import { Button } from '../../ui/Button';
import { announce } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import './Player.css';
import { resolvePlayerSource, type PlayerSource } from './source';

export interface PlayerProps {
  /**
   * Embed Vimeo links (`player.vimeo.com`). On by default. The default CSP of the server (`frame-src`) allows only
   * `youtube-nocookie.com`, so Vimeo needs `http.csp.extra_frame_src: [https://player.vimeo.com]` in the server config; without it
   * the browser blocks the frame, the player notices (`securitypolicyviolation`) and shows an explanation with a link to the video.
   * `false` skips the attempt and shows that card at once.
   */
  vimeoEmbed?: boolean;
  /** Player commands; the registered ones (`getPlayer()`) by default. Test seam. */
  api?: PlayerApi;
}

/**
 * The shared player (Spatium overlay). It reads `collabStore.player` and renders nothing while no player is open.
 *
 *  - YouTube / Vimeo: an iframe whose address is rebuilt from the validated video id; sandboxed, no autoplay permission. A frame the
 *    CSP blocks is replaced by a card that names the service, says the server's policy does not allow it and links to the video.
 *  - Direct media (`mp4`/`webm`/`ogg`, `mp3`...): `<video>` or `<audio>` with controls and `preload="metadata"`. The address is set
 *    as a DOM property by an effect, never in markup. There is no `autoplay` attribute; the browser is asked once to start the
 *    playback and, when its policy refuses, a "Play" button waits for the click (click-to-play).
 *  - Anything else (Vimeo without `vimeoEmbed`, a link the player cannot handle): a card with the host and, for Vimeo, an explicit link.
 *
 * Closing: a room player can be hidden for the participant only ("Hide for me", also Escape) or closed for everybody
 * ("Close for everyone", `player.close`); what was shared with this participant alone has just "Close". Nothing the peer wrote is
 * rendered as HTML. The media is stopped and released on unmount.
 */
export function Player({ vimeoEmbed = true, api }: PlayerProps) {
  const player = useCollabStore((s) => s.player);
  if (!player.open || player.url === null) return null;
  // keyed by the link: a new link starts from a clean state (blocked/failed flags, a fresh element)
  return <PlayerPanel key={player.url} url={player.url} openedBy={player.openedBy} scope={player.scope} vimeoEmbed={vimeoEmbed} api={api ?? getPlayer()} />;
}

interface PanelProps {
  url: string;
  openedBy: string | null;
  scope: 'room' | 'private';
  vimeoEmbed: boolean;
  api: PlayerApi;
}

function PlayerPanel({ url, openedBy, scope, vimeoEmbed, api }: PanelProps) {
  const { t, translateError } = useI18n();
  const titleId = useId();
  const source = useMemo(() => resolvePlayerSource(url), [url]);
  const selfId = useRoomStore((s) => s.selfPeerId);
  const sharer = usePeersStore((s) => (openedBy === null ? null : (s.peers.get(openedBy)?.name ?? null)));
  const [busy, setBusy] = useState(false);
  const mine = openedBy !== null && openedBy === selfId;
  const title = source.kind === 'audio' ? t('Shared audio', { ns: 'labels' }) : t('Shared video', { ns: 'labels' });
  const byline = mine ? t('Shared by you', { ns: 'labels' }) : sharer !== null ? t('Shared by {{name}}', { ns: 'labels', vars: { name: sharer } }) : null;

  const announced = useRef(false);
  useEffect(() => {
    if (announced.current || mine) return;
    announced.current = true; // once per link, whatever re-renders (language, sharer name) follow
    announce(sharer !== null ? t('{{name}} shared a video', { ns: 'toasts', vars: { name: sharer } }) : t('A video was shared', { ns: 'toasts' }));
  }, [mine, sharer, t]);

  const hide = (): void => {
    api.dismiss();
  };
  const closeForAll = (): void => {
    if (busy) return;
    setBusy(true);
    void api.close().then((outcome) => {
      setBusy(false);
      if (!outcome.ok) toastQueue.push({ kind: 'error', message: translateError(outcome.code) });
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.stopPropagation();
      hide();
    }
  };

  return (
    // The region handles Escape from any control inside it; it is not an interactive widget itself.
    <section className="ae-player" aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <header className="ae-player__header">
        <div className="ae-player__heading">
          <h2 id={titleId} className="ae-player__title">
            {title}
          </h2>
          {byline !== null && <span className="ae-player__byline">{byline}</span>}
        </div>
        <div className="ae-player__actions">
          {scope === 'room' ? (
            <>
              <Button size="sm" variant="ghost" onClick={hide}>
                {t('Hide for me', { ns: 'buttons' })}
              </Button>
              <Button size="sm" variant="secondary" onClick={closeForAll} loading={busy}>
                {t('Close for everyone', { ns: 'buttons' })}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="secondary" onClick={hide}>
              {t('Close player', { ns: 'buttons' })}
            </Button>
          )}
        </div>
      </header>
      <div className="ae-player__body">
        <Body source={source} title={title} vimeoEmbed={vimeoEmbed} />
      </div>
    </section>
  );
}

function Body({ source, title, vimeoEmbed }: { source: PlayerSource; title: string; vimeoEmbed: boolean }) {
  const { t } = useI18n();
  switch (source.kind) {
    case 'youtube':
      return <EmbedFrame source={source} title={title} />;
    case 'vimeo':
      return vimeoEmbed ? (
        <EmbedFrame source={source} title={title} />
      ) : (
        <Notice
          message={t('This Vimeo video cannot be played inside the room.', { ns: 'labels' })}
          linkHref={source.pageUrl}
          linkLabel={t('Open on {{service}}', { ns: 'buttons', vars: { service: 'Vimeo' } })}
        />
      );
    case 'video':
    case 'audio':
      return <MediaElement source={source} title={title} />;
    case 'unsupported':
      return <Notice message={t('This link cannot be played here.', { ns: 'labels' })} />;
  }
}

/**
 * True once the browser reports that the CSP refused to load `src` into a frame (`securitypolicyviolation`, directive `frame-src` or
 * `child-src`, blocked address on the origin of `src`). The listener is added in a layout effect, in the same commit that inserts
 * the iframe, so it is in place before the browser queues the report.
 */
export function useFrameBlocked(src: string): boolean {
  const [blocked, setBlocked] = useState(false);
  useLayoutEffect(() => {
    let origin: string;
    try {
      origin = new URL(src).origin;
    } catch {
      return undefined;
    }
    const onViolation = (event: Event): void => {
      const report = event as Partial<SecurityPolicyViolationEvent>;
      const directive = report.effectiveDirective ?? report.violatedDirective ?? '';
      if (!/^(frame-src|child-src)\b/.test(directive) || typeof report.blockedURI !== 'string') return;
      try {
        if (new URL(report.blockedURI).origin === origin) setBlocked(true);
      } catch {
        /* "inline", "eval", an empty value: not about a frame address */
      }
    };
    document.addEventListener('securitypolicyviolation', onViolation);
    return () => {
      document.removeEventListener('securitypolicyviolation', onViolation);
    };
  }, [src]);
  return blocked;
}

/** Embedded service player. `sandbox` keeps the minimum it needs to run; no `autoplay` in `allow`: the visitor starts it. */
function EmbedFrame({ source, title }: { source: Extract<PlayerSource, { kind: 'youtube' | 'vimeo' }>; title: string }) {
  const { t } = useI18n();
  const blocked = useFrameBlocked(source.embedUrl);
  const service = source.kind === 'youtube' ? 'YouTube' : 'Vimeo';
  if (blocked) {
    return (
      <Notice
        message={t("{{service}} is not allowed by this server's security policy. A server administrator can add it to http.csp.extra_frame_src.", {
          ns: 'labels',
          vars: { service },
        })}
        linkHref={source.pageUrl}
        linkLabel={t('Open on {{service}}', { ns: 'buttons', vars: { service } })}
      />
    );
  }
  return (
    <>
      <iframe
        className="ae-player__frame"
        src={source.embedUrl}
        title={title}
        sandbox="allow-scripts allow-same-origin allow-presentation"
        allow="encrypted-media; picture-in-picture; fullscreen"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
        loading="lazy"
      />
      {/* always there: the sandbox has no allow-popups, so a link in the video cannot open a tab; this one can */}
      <a className="ae-player__link" href={source.pageUrl} target="_blank" rel="noopener noreferrer">
        {t('Open on {{service}}', { ns: 'buttons', vars: { service } })}
      </a>
    </>
  );
}

function Notice({ message, linkHref, linkLabel }: { message: string; linkHref?: string; linkLabel?: string }) {
  return (
    <div className="ae-player__notice" role="status">
      <p className="ae-player__message">{message}</p>
      {linkHref !== undefined && linkLabel !== undefined && (
        <a className="ae-player__link" href={linkHref} target="_blank" rel="noopener noreferrer">
          {linkLabel}
        </a>
      )}
    </div>
  );
}

function MediaElement({ source, title }: { source: Extract<PlayerSource, { kind: 'video' | 'audio' }>; title: string }) {
  const { t } = useI18n();
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const [failed, setFailed] = useState(false);
  const { url } = source;

  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    let live = true;
    el.src = url; // a DOM property of a validated URL, never markup
    try {
      void Promise.resolve(el.play()).catch((err: unknown) => {
        // only the browser's autoplay policy matters here; an unplayable source is reported by the `error` event
        if (live && err instanceof DOMException && err.name === 'NotAllowedError') setBlocked(true);
      });
    } catch {
      /* no playback API (very old engine): the controls remain */
    }
    return () => {
      live = false;
      try {
        el.pause();
        el.removeAttribute('src');
        el.load(); // drops the connection and the buffered data
      } catch {
        /* element already gone */
      }
    };
  }, [url]);

  const start = (): void => {
    const el = ref.current;
    if (el === null) return;
    void Promise.resolve(el.play()).then(
      () => {
        setBlocked(false);
      },
      () => undefined,
    );
  };
  const common = {
    controls: true,
    preload: 'metadata',
    'aria-label': title,
    onPlay: () => {
      setBlocked(false);
    },
    onError: () => {
      setFailed(true);
    },
  } as const;

  if (failed) {
    return <Notice message={t('This media could not be played.', { ns: 'labels' })} linkHref={url} linkLabel={t('Open the link', { ns: 'buttons' })} />;
  }
  return (
    <>
      {blocked && (
        <div className="ae-player__notice" role="status">
          <p className="ae-player__message">{t('Your browser blocked automatic playback.', { ns: 'labels' })}</p>
          <Button size="sm" variant="primary" onClick={start}>
            {t('Play', { ns: 'buttons' })}
          </Button>
        </div>
      )}
      {source.kind === 'video' ? (
        <video {...common} ref={ref} className="ae-player__video" playsInline />
      ) : (
        <audio {...common} ref={ref} className="ae-player__audio" />
      )}
      <p className="ae-player__host">{source.host}</p>
    </>
  );
}
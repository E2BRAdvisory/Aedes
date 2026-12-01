import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { useButtonFlag } from '../../app/features';
import { getRoomBackground, type RoomBackgroundApi, type RoomBackgroundUpload } from '../../app/services';
import { useI18n, type UseI18n } from '../../i18n/react';
import { useSettingsStore, settingsStore } from '../../store/settingsStore';
import { Button } from '../../ui/Button';
import { Slider } from '../../ui/Slider';
import { dimPercent, DIM_MAX_PERCENT, useAppliedDimFloor, useBackgroundRoomId, useRoomImage } from './roomBackgroundState';
import './RoomBackground.css';

export interface RoomBackgroundProps {
  /** Room background of the browser; the registered one by default. Test seam. */
  api?: RoomBackgroundApi;
  /** Room id of the page, for "only this room" before the join has answered. */
  roomId?: string;
}

const PRESET_PREFIX = 'preset-';

function presetLabel(t: UseI18n['t'], id: string): string {
  switch (id.slice(PRESET_PREFIX.length)) {
    case 'ardesia':
      return t('Slate', { ns: 'labels' });
    case 'basalto':
      return t('Basalt', { ns: 'labels' });
    case 'lava':
      return t('Lava stone', { ns: 'labels' });
    case 'calce':
      return t('Limestone', { ns: 'labels' });
    case 'ossidiana':
      return t('Obsidian', { ns: 'labels' });
    case 'travertino':
      return t('Travertine', { ns: 'labels' });
    default:
      return id;
  }
}

function uploadErrorText(t: UseI18n['t'], code: string): string {
  switch (code) {
    case 'too_large':
      return t('This picture is too large: the limit is 25 MB.', { ns: 'labels' });
    case 'limit':
      return t('You have saved as many pictures as fit. Remove one first.', { ns: 'labels' });
    case 'quota':
      return t('There is no room left in this browser to save another picture.', { ns: 'labels' });
    case 'storage':
      return t('Pictures cannot be saved in this browser.', { ns: 'labels' });
    case 'dimensions':
      return t('This picture is too small or too big in pixels.', { ns: 'labels' });
    default:
      return t('This file cannot be used: choose a PNG, JPEG or WebP picture.', { ns: 'labels' });
  }
}

/** A small preview of an upload: its own object URL, released when the tile goes. */
function UploadThumb({ api, id }: { api: RoomBackgroundApi; id: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const held: { release: (() => void) | null } = { release: null };
    void api.open(id).then((opened) => {
      if (opened === null) return;
      if (cancelled) {
        opened.release();
        return;
      }
      held.release = () => {
        opened.release();
      };
      setUrl(opened.url);
    });
    return () => {
      cancelled = true;
      held.release?.();
    };
  }, [api, id]);
  return url === null ? <span className="rbs__thumb rbs__thumb--empty" aria-hidden="true" /> : <img className="rbs__thumb" src={url} alt="" decoding="async" draggable={false} />;
}

/**
 * Room background settings: six presets and the user's own pictures (kept in this browser only), the scope (everywhere, or only this room),
 * and how much the picture is dimmed (0 to 80 %). Everything is a native radio, a native slider and a native file input, so that the keyboard and
 * assistive technology work without custom roles. File names are shown as text only. Without IndexedDB the presets and the global choice still
 * work; pictures of your own and the per-room choice are switched off with a reason.
 */
export function RoomBackground({ api: given, roomId }: RoomBackgroundProps) {
  const api = given ?? getRoomBackground();
  const { t } = useI18n();
  const uid = useId();
  const allowed = useButtonFlag('settings', 'room_background');
  const scope = useSettingsStore((s) => s.roomBackgroundScope);
  const globalImage = useSettingsStore((s) => s.roomBackgroundImage);
  const dim = useSettingsStore((s) => s.roomBackgroundDim);
  const floor = Math.round(useAppliedDimFloor() * 100);
  const slug = useBackgroundRoomId(roomId);
  const room = useRoomImage(api, slug, scope === 'room');
  const [uploads, setUploads] = useState<RoomBackgroundUpload[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = (): void => {
      void api.list().then((list) => {
        if (!cancelled) setUploads(list);
      });
    };
    read();
    const off = api.subscribe(read);
    return () => {
      cancelled = true;
      off();
    };
  }, [api]);

  if (!allowed) return null;

  const perRoom = scope === 'room';
  const roomScopeUsable = api.canStore && slug !== null;
  /** What this scope shows as chosen: the picture of the room, or the global one. */
  const selected = perRoom ? room.id : globalImage;

  const choose = (id: string | null): void => {
    setProblem(null);
    if (perRoom) {
      if (slug === null) return;
      void api.setRoomImage(slug, id).then((saved) => {
        if (!saved) setProblem(t('The choice could not be saved in this browser.', { ns: 'labels' }));
      });
    } else {
      settingsStore.getState().set('roomBackgroundImage', id);
    }
  };

  const onFile = (file: File): void => {
    setProblem(null);
    setNotice('');
    setBusy(true);
    void api.add(file).then((result) => {
      setBusy(false);
      if (!result.ok) {
        setProblem(uploadErrorText(t, result.code));
        return;
      }
      setNotice(t('Picture added.', { ns: 'labels' }));
      choose(result.id);
    });
  };

  const removeUpload = (upload: RoomBackgroundUpload): void => {
    setProblem(null);
    void api.remove(upload.id).then(() => {
      if (settingsStore.getState().roomBackgroundImage === upload.id) settingsStore.getState().set('roomBackgroundImage', null);
      setNotice(t('Picture removed.', { ns: 'labels' }));
    });
  };

  const name = `${uid}-pic`;
  const radio = (id: string | null, label: string, thumb: ReactNode) => (
    <label className="rbs__tile" data-active={selected === id ? 'true' : undefined}>
      <input
        type="radio"
        name={name}
        checked={selected === id}
        onChange={() => {
          choose(id);
        }}
      />
      {thumb}
      <span className="rbs__name">{label}</span>
    </label>
  );

  return (
    <section className="rbs" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="rbs__title">
        {t('Room background', { ns: 'labels' })}
      </h2>
      <p className="rbs__hint">{t('A picture behind the video of everyone. Only you see it.', { ns: 'labels' })}</p>

      <fieldset className="rbs__group">
        <legend className="rbs__legend">{t('Where to show it', { ns: 'labels' })}</legend>
        <div className="rbs__scopes">
          <label className="rbs__scope">
            <input
              type="radio"
              name={`${uid}-scope`}
              checked={!perRoom}
              onChange={() => {
                settingsStore.getState().set('roomBackgroundScope', 'global');
              }}
            />
            <span>{t('In every room', { ns: 'labels' })}</span>
          </label>
          <label className="rbs__scope">
            <input
              type="radio"
              name={`${uid}-scope`}
              checked={perRoom}
              disabled={!roomScopeUsable}
              onChange={() => {
                settingsStore.getState().set('roomBackgroundScope', 'room');
              }}
            />
            <span>{t('Only in this room', { ns: 'labels' })}</span>
          </label>
        </div>
        {!api.canStore && <p className="rbs__hint">{t('A picture for one room needs storage in this browser, which is not available here.', { ns: 'labels' })}</p>}
      </fieldset>

      <fieldset className="rbs__group">
        <legend className="rbs__legend">{t('Picture', { ns: 'labels' })}</legend>
        <div className="rbs__grid">
          {radio(null, perRoom ? t('Same as every room', { ns: 'labels' }) : t('No picture', { ns: 'labels' }), <span className="rbs__thumb rbs__thumb--none" aria-hidden="true" />)}
          {api.presets.map((id) => (
            <div key={id} className="rbs__cell">
              {radio(id, presetLabel(t, id), <img className="rbs__thumb" src={`/images/room-background/${id.slice(PRESET_PREFIX.length)}.webp`} alt="" loading="lazy" decoding="async" draggable={false} />)}
            </div>
          ))}
          {uploads.map((upload) => (
            <div key={upload.id} className="rbs__cell rbs__cell--upload">
              {radio(upload.id, upload.name, <UploadThumb api={api} id={upload.id} />)}
              <button
                type="button"
                className="rbs__remove"
                aria-label={t('Remove {{name}}', { ns: 'buttons', vars: { name: upload.name } })}
                onClick={() => {
                  removeUpload(upload);
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          ))}
        </div>
        <div className="rbs__upload">
          <input
            ref={fileRef}
            className="rbs__file"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            tabIndex={-1}
            aria-label={t('Choose a picture file', { ns: 'labels' })}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file !== undefined) onFile(file);
            }}
          />
          <Button
            size="sm"
            loading={busy}
            disabled={!api.canStore}
            onClick={() => {
              fileRef.current?.click();
            }}
          >
            {t('Upload a picture', { ns: 'buttons' })}
          </Button>
          <p className="rbs__hint">
            {api.canStore
              ? t('PNG, JPEG or WebP up to 25 MB. It is resized and stays in this browser; it is never sent to anyone.', { ns: 'labels' })
              : t('Pictures of your own cannot be saved in this browser. The presets still work.', { ns: 'labels' })}
          </p>
          {problem !== null && (
            <p className="rbs__error" role="alert">
              {problem}
            </p>
          )}
        </div>
      </fieldset>

      <div className="rbs__dim">
        <span id={`${uid}-dim`} className="rbs__legend">
          {t('Dimming', { ns: 'labels' })}
        </span>
        <Slider
          min={0}
          max={DIM_MAX_PERCENT}
          step={5}
          value={dimPercent(dim)}
          labelledBy={`${uid}-dim`}
          valueText={(v) => t('{{percent}} percent', { ns: 'labels', vars: { percent: v } })}
          onValueChange={(v) => {
            settingsStore.getState().set('roomBackgroundDim', v / 100);
          }}
        />
        <span className="rbs__value" aria-hidden="true">
          {dimPercent(dim)}%
        </span>
      </div>

      {floor > dimPercent(dim) && (
        <p className="rbs__hint" data-testid="dim-floor-hint">
          {t('This picture is darkened to at least {{percent}} percent so that the text on it stays readable.', { ns: 'labels', vars: { percent: floor } })}
        </p>
      )}

      <p className="rbs__status" role="status" aria-live="polite">
        {notice}
      </p>
    </section>
  );
}

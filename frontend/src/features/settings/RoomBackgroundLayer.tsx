import { useEffect, useMemo, useState, type CSSProperties } from 'react';

import { getRoomBackground, type RoomBackgroundApi } from '../../app/services';
import { useButtonFlag } from '../../app/features';
import { useThemeCatalog } from '../../app/themes';
import { useSettingsStore } from '../../store/settingsStore';
import { DIM_MAX, dimFloorStore, readRoomPalette, roomDimFloor, sampleLuminance, useBackgroundRoomId, useEffectiveBackground } from './roomBackgroundState';
import './RoomBackgroundLayer.css';

export interface RoomBackgroundLayerProps {
  /** Room id of the page (used until the join has answered). */
  roomId?: string;
  /** Room background of the browser; the registered one by default. Test seam. */
  api?: RoomBackgroundApi;
  /** Measures the picture (default: a 16 by 9 canvas). Test seam. */
  measureLuminance?: (img: HTMLImageElement) => number | null;
}

/**
 * The wallpaper behind the room: a picture under the whole room page, dimmed with the canvas colour. Decoration only (`aria-hidden`, no
 * pointer events). It paints BEHIND the zones: the room element has to make its own stacking context (`isolation: isolate`). An upload that is
 * gone or cannot be decoded shows no picture instead of an error. The object URL of an upload is released when the picture changes or the room
 * unmounts.
 */
export function RoomBackgroundLayer({ roomId, api: given, measureLuminance = sampleLuminance }: RoomBackgroundLayerProps) {
  const api = given ?? getRoomBackground();
  const allowed = useButtonFlag('settings', 'room_background');
  const dim = useSettingsStore((s) => s.roomBackgroundDim);
  const slug = useBackgroundRoomId(roomId);
  const id = useEffectiveBackground(api, slug);
  const [picture, setPicture] = useState<{ id: string; url: string; luminance: number | null } | null>(null);
  // the text that sits straight on the picture has to stay readable whatever the picture is: a floor for the dimming, from the luminance of the
  // picture and the colours of the current theme
  const catalog = useThemeCatalog();
  const themeKey = useSettingsStore((s) => `${s.theme}|${s.themePreset ?? ''}|${s.customAccent ?? ''}|${String(s.themeChosen)}`);
  const luminance = picture?.luminance ?? null;
  const floor = useMemo(() => {
    if (luminance === null) return 0;
    return roomDimFloor(luminance, readRoomPalette());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the palette is read from the page: it changes with the theme and the catalogue
  }, [luminance, themeKey, catalog]);

  useEffect(() => {
    if (id === null || !allowed) return;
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
      setPicture({ id, url: opened.url, luminance: null });
    });
    return () => {
      cancelled = true;
      held.release?.();
      setPicture(null);
    };
  }, [api, id, allowed]);

  const visible = allowed && id !== null && picture?.id === id;
  // the picker shows a hint while the floor is above the user's setting
  useEffect(() => {
    dimFloorStore.setState({ floor: visible ? floor : 0 });
    return () => {
      dimFloorStore.setState({ floor: 0 });
    };
  }, [visible, floor]);

  if (!visible) return null;
  return (
    <div className="rbg" aria-hidden="true" data-testid="room-background" style={{ '--rbg-dim': String(Math.min(DIM_MAX, Math.max(floor, dim, 0))) } as CSSProperties}>
      <img
        className="rbg__image"
        src={picture.url}
        alt=""
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          const measured = measureLuminance(event.currentTarget);
          setPicture((p) => (p === null ? p : { ...p, luminance: measured }));
        }}
        onError={() => {
          setPicture(null);
        }}
      />
      <div className="rbg__dim" />
    </div>
  );
}

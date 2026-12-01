/**
 * What the `/widget` page (the iframe view and the popup of the support widget) shows: `brand.widget` of this server, narrowed
 * by the query of the address (`room`, the join options, `aedes_widget=1` for the popup). The query is untrusted: it only
 * ever selects among validated values.
 */
import { WIDGET_POPUP_PARAM, buildJoinUrl, isValidRoomId, pickJoinOptions, toBoolean, type JoinOptions } from './common';
import {
  fetchWidgetSection,
  parseJoinInput,
  parseWidgetInput,
  resolveWidgetConfig,
  type WidgetConfig,
} from './widgetConfig';

export interface WidgetPageView {
  config: WidgetConfig;
  /** The validated room id, or `null` when none is configured or the one given is not a valid id. */
  room: string | null;
  join: JoinOptions;
  /** Opened by the widget in its own window (`aedes_widget=1`). */
  popup: boolean;
  /**
   * The room whose online status may be asked: `room` only when it is the one `brand.widget.room_id` names (the server answers
   * true for that room alone, so for any other a "false" would be a lie). `null` = do not ask, show no status.
   */
  statusRoom: string | null;
}

/** Pure part: the view for a `brand.widget` section and a query string. */
export function buildWidgetPageView(section: Record<string, unknown>, search: string): WidgetPageView {
  const query = new URLSearchParams(search);
  const fromQuery: Record<string, unknown> = {};
  for (const [k, v] of query) fromQuery[k] = v;
  // only the room and the join options come from the address; the look of the page is the operator's (brand)
  const queryInput = parseWidgetInput({ room: query.get('room') ?? undefined });
  const join = parseJoinInput(fromQuery);
  const brand = parseWidgetInput(section);
  const config = resolveWidgetConfig(brand, queryInput, { join });
  const room = config.room !== null && isValidRoomId(config.room) ? config.room : null;
  const statusRoom = room !== null && brand.room === room ? room : null;
  return { config, room, join, popup: toBoolean(query.get(WIDGET_POPUP_PARAM)) === true, statusRoom };
}

/** Reads `/brand` (same origin) and builds the view. Never rejects. */
export async function loadWidgetPageView(search: string, fetchImpl?: typeof fetch, signal?: AbortSignal): Promise<WidgetPageView> {
  return buildWidgetPageView(await fetchWidgetSection('', fetchImpl, signal), search);
}

/** The path of the join page for the view and the name typed in (join options from the address are forwarded, `token` included). */
export function widgetJoinPath(view: WidgetPageView, name: string): string | null {
  if (view.room === null) return null;
  const typed = name.trim();
  const join = pickJoinOptions({ ...view.join, ...(typed === '' ? {} : { name: typed }) }); // the typed name is cleaned like any other
  return buildJoinUrl('', view.room, join, view.popup ? { [WIDGET_POPUP_PARAM]: '1' } : undefined);
}

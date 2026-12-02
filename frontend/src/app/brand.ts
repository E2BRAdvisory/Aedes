/**
 * Brand configuration (`GET /brand`, answer `{message: <brand>|false}`). Cached in sessionStorage; `brand:ready` is
 * dispatched on `window` when a brand (or the defaults, after a failure) is available.
 */
export const BRAND_STORAGE_KEY = 'aedes:brand';
export const BRAND_READY_EVENT = 'brand:ready';

export interface Brand {
  name: string;
  title: string;
  description: string;
  /**
   * `http.embed.origins` as the server canonicalised them (`scheme://host[:port]`): the allow-list of the redirect bridge when the room
   * is framed (W15 integration). Empty when the server lists none.
   */
  embedOrigins: readonly string[];
  /** P6-T12: the other apps of the deployment (`brand.app_switcher`), validated; empty when the section is off or has no valid entry. */
  appSwitcher: readonly AppSwitcherEntry[];
  /** P6-T12: `brand.translation_fallback`; only the exact word `google` turns the Google Translate widget on. */
  translationFallback: 'google' | 'none';
}

/** One link of the app switcher: a label rendered as text and an http(s) URL without credentials. */
export interface AppSwitcherEntry {
  label: string;
  url: string;
}

export const DEFAULT_BRAND: Brand = {
  name: 'Aedes',
  title: 'Aedes Emmanuelis',
  description: 'Ephemeral peer-to-peer WebRTC rooms.',
  embedOrigins: Object.freeze([]),
  appSwitcher: Object.freeze([]),
  translationFallback: 'none',
};

const SWITCHER_MAX = 8;
const SWITCHER_LABEL_MAX = 40;
const SWITCHER_ID = /^[a-z0-9]{1,16}$/;

/**
 * `brand.app_switcher` is an open key/value section ([01] 6.3). Convention used by this UI: `enabled: "true"` switches it on; the other apps are
 * `url` (+ optional `label`) and any number of `<id>_url` (+ `<id>_label`) pairs, `<id>` being 1-16 lowercase letters or digits. A URL that is
 * not plain http(s) (credentials, other schemes) drops its entry; a missing label shows the host. At most 8 entries, the plain one first, then by id.
 */
export function parseAppSwitcher(section: unknown): readonly AppSwitcherEntry[] {
  if (!isRecord(section)) return DEFAULT_BRAND.appSwitcher;
  const enabled = section['enabled'];
  if (!(enabled === true || (typeof enabled === 'string' && enabled.trim().toLowerCase() === 'true'))) return DEFAULT_BRAND.appSwitcher;
  const ids = ['', ...Object.keys(section).flatMap((k) => (k.endsWith('_url') && SWITCHER_ID.test(k.slice(0, -4)) ? [k.slice(0, -4)] : [])).sort()];
  const out: AppSwitcherEntry[] = [];
  for (const id of ids) {
    const rawUrl = section[id === '' ? 'url' : `${id}_url`];
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) continue;
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      continue;
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') continue;
    const rawLabel = section[id === '' ? 'label' : `${id}_label`];
    const label = typeof rawLabel === 'string' && rawLabel.trim() !== '' ? Array.from(rawLabel.trim()).slice(0, SWITCHER_LABEL_MAX).join('') : url.host;
    out.push({ label, url: url.href });
    if (out.length === SWITCHER_MAX) break;
  }
  return out.length === 0 ? DEFAULT_BRAND.appSwitcher : out;
}

const FIELD_MAX = 300;
const ORIGINS_MAX = 64;

/** Only canonical http(s) origins (what `new URL(o).origin` gives back unchanged); anything else is dropped. */
function embedOriginsOf(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return DEFAULT_BRAND.embedOrigins;
  const out: string[] = [];
  for (const item of v.slice(0, ORIGINS_MAX)) {
    if (typeof item !== 'string' || item.length > FIELD_MAX) continue;
    try {
      const u = new URL(item);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.origin === item && !out.includes(item)) out.push(item);
    } catch {
      /* not a URL: dropped */
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function text(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  const s = v.trim().slice(0, FIELD_MAX);
  return s === '' ? fallback : s;
}

/** Validates the `message` of the response; anything unexpected gives the defaults. */
export function normalizeBrand(message: unknown): Brand {
  if (!isRecord(message)) return DEFAULT_BRAND;
  const embedOrigins = embedOriginsOf(message['embedOrigins']);
  const appSwitcher = parseAppSwitcher(message['appSwitcher']);
  const translationFallback = typeof message['translationFallback'] === 'string' && message['translationFallback'].trim().toLowerCase() === 'google' ? 'google' : DEFAULT_BRAND.translationFallback;
  const extras = { embedOrigins, appSwitcher, translationFallback } as const;
  if (!isRecord(message['app'])) {
    return embedOrigins.length === 0 && appSwitcher.length === 0 && translationFallback === 'none' ? DEFAULT_BRAND : { ...DEFAULT_BRAND, ...extras };
  }
  const app = message['app'];
  return {
    name: text(app['name'], DEFAULT_BRAND.name),
    title: text(app['title'], DEFAULT_BRAND.title),
    description: text(app['description'], DEFAULT_BRAND.description),
    ...extras,
  };
}

let current: Brand = DEFAULT_BRAND;
const listeners = new Set<() => void>();

export function getBrand(): Brand {
  return current;
}

export function subscribeBrand(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(brand: Brand): void {
  current = brand;
  for (const l of [...listeners]) l();
  window.dispatchEvent(new CustomEvent(BRAND_READY_EVENT, { detail: brand }));
}

export interface LoadBrandOptions {
  fetch?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

/** Cache first (sessionStorage), then the network. Never rejects. */
export async function loadBrand(options: LoadBrandOptions = {}): Promise<Brand> {
  let storage: LoadBrandOptions['storage'] = null;
  try {
    storage = options.storage === undefined ? window.sessionStorage : options.storage;
  } catch {
    storage = null;
  }
  try {
    const cached = storage?.getItem(BRAND_STORAGE_KEY) ?? null;
    if (cached !== null) {
      const brand = normalizeBrand(JSON.parse(cached) as unknown);
      publish(brand);
      return brand;
    }
  } catch {
    /* corrupt cache: fetch again */
  }
  let message: unknown = false;
  try {
    const res = await (options.fetch ?? fetch)('/brand', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (res.ok) {
      const body: unknown = await res.json();
      message = isRecord(body) ? body['message'] : false;
    }
  } catch {
    message = false;
  }
  const brand = normalizeBrand(message);
  try {
    if (message !== false) storage?.setItem(BRAND_STORAGE_KEY, JSON.stringify(message));
  } catch {
    /* ignore quota errors */
  }
  publish(brand);
  return brand;
}

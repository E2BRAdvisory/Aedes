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
}

export const DEFAULT_BRAND: Brand = {
  name: 'Aedes',
  title: 'Aedes Emmanuelis',
  description: 'Ephemeral peer-to-peer WebRTC rooms.',
  embedOrigins: Object.freeze([]),
};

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
  if (!isRecord(message['app'])) return embedOrigins.length === 0 ? DEFAULT_BRAND : { ...DEFAULT_BRAND, embedOrigins };
  const app = message['app'];
  return {
    name: text(app['name'], DEFAULT_BRAND.name),
    title: text(app['title'], DEFAULT_BRAND.title),
    description: text(app['description'], DEFAULT_BRAND.description),
    embedOrigins,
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

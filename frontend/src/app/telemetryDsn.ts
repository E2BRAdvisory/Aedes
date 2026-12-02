/** Shape of a Sentry DSN, shared by the config check (`telemetry.ts`) and the reporter (`telemetrySentry.ts`). Nothing here touches the network. */
export interface ParsedDsn {
  endpoint: string;
}

/** `https://<key>@<host>[:port]/[<path>/]<projectId>` into the envelope endpoint; `null` for anything else (http, no key, no project). */
export function parseDsn(dsn: string): ParsedDsn | null {
  let u: URL;
  try {
    u = new URL(dsn);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username === '' || u.search !== '' || u.hash !== '') return null;
  const cut = u.pathname.lastIndexOf('/');
  const project = u.pathname.slice(cut + 1);
  if (!/^\d{1,20}$/.test(project)) return null;
  const prefix = u.pathname.slice(0, cut);
  return { endpoint: `https://${u.host}${prefix}/api/${project}/envelope/?sentry_key=${encodeURIComponent(u.username)}&sentry_version=7` };
}

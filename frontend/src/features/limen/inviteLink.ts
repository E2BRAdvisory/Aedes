/**
 * Invite link of a room: `<origin>/join/<slug>` plus the key fragment when there is one. The result goes to the
 * clipboard (or a read-only field) and nowhere else: never into `location`, a store, a log or an attribute.
 */
export function buildInviteLink(origin: string, slug: string, fragment: string): string {
  return `${origin}/join/${encodeURIComponent(slug)}${fragment}`;
}

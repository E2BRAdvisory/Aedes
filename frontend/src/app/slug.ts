/** Random room slug `ae-xxxx-xxxx` (Brand: slug format) with an adult-word filter, plus the `#clavis` key generator. */

/** No vowels-look-alikes (0/o, 1/l/i) so the slug can be read aloud and typed. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Substrings that must not appear in a generated slug (dashes removed). A slug that contains one is regenerated. */
export const ADULT_WORDS: readonly string[] = [
  'sex', 'porn', 'xxx', 'fuck', 'fck', 'shit', 'cum', 'dick', 'cock', 'anal', 'rape', 'nude', 'nazi', 'tits', 'boob',
  'slut', 'whore', 'piss', 'cunt', 'milf', 'anus', 'puta', 'cazzo', 'figa', 'merda', 'culo',
];

export function containsAdultWord(slug: string): boolean {
  const flat = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ADULT_WORDS.some((w) => flat.includes(w));
}

export type RandomBytes = (n: number) => Uint8Array;

const cryptoBytes: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

function block(random: RandomBytes): string {
  let out = '';
  // rejection sampling: 248 = 31 * 8, so `% 31` is unbiased below it
  while (out.length < 4) {
    for (const b of random(8)) {
      if (b < 248 && out.length < 4) out += ALPHABET.charAt(b % ALPHABET.length);
    }
  }
  return out;
}

export function generateSlug(random: RandomBytes = cryptoBytes): string {
  for (let i = 0; i < 100; i++) {
    const slug = `ae-${block(random)}-${block(random)}`;
    if (!containsAdultWord(slug)) return slug;
  }
  return 'ae-room-0000';
}

/** 32 random bytes as unpadded base64url (matches `Base64URL32Pattern`). */
export function generateClavis(random: RandomBytes = cryptoBytes): string {
  let bin = '';
  for (const b of random(32)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

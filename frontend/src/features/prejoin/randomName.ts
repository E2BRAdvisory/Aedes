/** Random display name ("Amber Heron"), generated locally from two short word lists written for Aedes. */
const ADJECTIVES = [
  'Amber', 'Bold', 'Bright', 'Calm', 'Cedar', 'Clear', 'Gentle', 'Golden', 'Keen', 'Lucid', 'Mellow', 'Noble',
  'Quiet', 'Rustic', 'Sage', 'Serene', 'Silver', 'Steady', 'Swift', 'Vivid', 'Warm', 'Wise',
] as const;
const NOUNS = [
  'Anvil', 'Atrium', 'Beacon', 'Compass', 'Comet', 'Cypress', 'Falcon', 'Fountain', 'Fresco', 'Harbor', 'Heron',
  'Lantern', 'Marble', 'Meadow', 'Mosaic', 'Olive', 'Otter', 'Portico', 'Quill', 'Thistle',
] as const;

/** Uniform integer in [0, max) from a random source in [0, 1) (injectable for tests). */
export type RandomSource = () => number;

export function secureRandom(): number {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return (buffer[0] ?? 0) / 0x1_0000_0000;
}

export function randomName(random: RandomSource = secureRandom): string {
  const pick = <T,>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(random() * list.length))] as T;
  return `${pick(ADJECTIVES)} ${pick(NOUNS)}`;
}

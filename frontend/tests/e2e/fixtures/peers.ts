import { expect, videoWidthOf, type Participant } from './room';

/** Joins `names` one after the other into `slug` (the first is the host); each join waits for the room page. */
export async function joinAll(newParticipant: (name: string) => Promise<Participant>, slug: string, count: number): Promise<Participant[]> {
  const all: Participant[] = [];
  for (let i = 1; i <= count; i++) {
    const p = await newParticipant(`P${String(i)}`);
    await p.join(slug);
    all.push(p);
  }
  return all;
}

/** Every participant sees every other one with a decoded picture (videoWidth > 0): N-1 remote videos per peer. */
export async function expectFullMesh(all: readonly Participant[]): Promise<void> {
  for (const viewer of all) {
    for (const other of all) {
      if (other === viewer) continue;
      await expect.poll(() => videoWidthOf(viewer.tileOf(other)), { message: `${viewer.name} decodes ${other.name}'s video`, timeout: 45_000 }).toBeGreaterThan(0);
    }
  }
}

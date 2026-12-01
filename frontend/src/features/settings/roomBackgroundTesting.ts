// Test support of the room background UI: the real facade (`createRoomBackground`) over an in-memory store.
import { createRoomBackground, type RoomBackgroundApi, type RoomBackgroundAddResult, type RoomBackgroundUpload } from '../../app/services';

export interface FakeRoomBackground {
  api: RoomBackgroundApi;
  /** Uploads by id (name, and what `add` should answer next time through `nextAdd`). */
  uploads: Map<string, string>;
  rooms: Map<string, string>;
  created: string[];
  revoked: string[];
  /** Answer of the next `add` (default: a new upload named after the file). */
  nextAdd: RoomBackgroundAddResult | null;
  added: File[];
}

export function fakeRoomBackground(options: { canStore?: boolean } = {}): FakeRoomBackground {
  const canStore = options.canStore ?? true;
  const uploads = new Map<string, string>();
  const rooms = new Map<string, string>();
  const created: string[] = [];
  const revoked: string[] = [];
  const fake: FakeRoomBackground = { api: undefined as unknown as RoomBackgroundApi, uploads, rooms, created, revoked, nextAdd: null, added: [] };
  let n = 0;
  fake.api = createRoomBackground({
    store: {
      available: canStore,
      add: (file) => {
        fake.added.push(file as unknown as File);
        if (fake.nextAdd !== null) {
          const answer = fake.nextAdd;
          fake.nextAdd = null;
          if (answer.ok) uploads.set(answer.id, answer.name);
          return Promise.resolve(answer);
        }
        const id = `bg-00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
        const name = (file as { name?: string }).name ?? 'image';
        uploads.set(id, name);
        return Promise.resolve({ ok: true, id, name });
      },
      list: () => (canStore ? Promise.resolve<RoomBackgroundUpload[]>([...uploads].map(([id, name]) => ({ id, name })).reverse()) : Promise.reject(new Error('indexedDB unavailable'))),
      load: (id) => Promise.resolve(uploads.has(id) ? new Blob(['x'], { type: 'image/webp' }) : null),
      remove: (id) => {
        uploads.delete(id);
        for (const [room, image] of [...rooms]) if (image === id) rooms.delete(room);
        return Promise.resolve();
      },
      getRoomImage: (room) => Promise.resolve(rooms.get(room) ?? null),
      setRoomImage: (room, id) => {
        if (!canStore) return Promise.resolve(false);
        if (id === null) rooms.delete(room);
        else rooms.set(room, id);
        return Promise.resolve(true);
      },
    },
    createObjectURL: () => {
      const url = `blob:test/${String(created.length + 1)}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url) => {
      revoked.push(url);
    },
  });
  return fake;
}

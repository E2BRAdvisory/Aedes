// P5-T06: the engine the room builds for a visit takes the canvas feature's bitmap work (R3: an image is reduced BEFORE it is sent).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { whiteboardImages } from '../features/whiteboard/images';
import { clavisService, getWhiteboard } from './services';
import { bootRig, settle, type Rig } from './roomTesting';
import { mediaStore } from '../store/mediaStore';
import { moderationStore } from '../store/moderationStore';
import { resetRoomScopedStores } from '../store/bindings';

let rig: Rig | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig?.runtime.dispose();
  rig = null;
  clavisService.reset({ forget: true });
  vi.useRealTimers();
});

describe('room runtime: the whiteboard engine and the image work (P5-T06)', () => {
  it('a blob: image upserted on the room board is read by the feature reader, then sent as a data URL', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==';
    const read = vi.spyOn(whiteboardImages, 'blobToDataUrl').mockResolvedValue(png);
    rig = bootRig();
    await rig.join();
    await settle();
    expect(getWhiteboard().active).toBe(true);
    const pending = getWhiteboard().upsert('img-1', { type: 'Image', width: 1, height: 1, src: 'blob:https://aedes.example/1' });
    await settle();
    // not answered by the fake hub, so the request is still waiting; what matters is what was prepared and sent
    expect(read).toHaveBeenCalledWith('blob:https://aedes.example/1');
    const sent = rig.frames('wb.object.upsert');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]?.payload)).toContain('data:image/png;base64,');
    expect(JSON.stringify(sent[0]?.payload)).not.toContain('blob:');
    void pending; // the fake hub does not answer
  });
});

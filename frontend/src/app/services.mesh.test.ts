import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../core/events/EventBus';
import * as services from './services';
import { buildMeshEngine, getMeshCommands, meshCommandsOf, retryPeerConnection, setMeshCommands } from './services';

describe('services: mesh engine (P4-T09)', () => {
  afterEach(() => {
    setMeshCommands(null);
  });

  it('does not re-export core values of the mesh (only the facade functions)', () => {
    expect('PeerManager' in services).toBe(false);
    expect('MeshController' in services).toBe(false);
    expect('createMeshEngine' in services).toBe(false);
  });

  it('is inert until the room wiring registers the commands, then routes retry and returns the previous ones', () => {
    expect(() => {
      retryPeerConnection('p');
    }).not.toThrow();
    expect(() => {
      getMeshCommands().trackPort('cam', null);
    }).not.toThrow();
    const commands = { retryPeer: vi.fn(), resyncAll: vi.fn(), trackPort: vi.fn() };
    const previous = setMeshCommands(commands);
    retryPeerConnection('p1');
    expect(commands.retryPeer).toHaveBeenCalledWith('p1');
    expect(setMeshCommands(null)).toBe(commands);
    expect(previous).toBeDefined();
  });

  it('builds an engine whose commands reach the manager and whose dispose releases the bus', () => {
    const bus = createEventBus();
    const engine = buildMeshEngine({
      bus,
      signaling: { send: () => true },
      signalingClient: { request: () => Promise.resolve({ kind: 'ack' }) },
    });
    const commands = meshCommandsOf(engine);
    const retry = vi.spyOn(engine.manager, 'retry');
    const resync = vi.spyOn(engine.manager, 'resyncAll');
    commands.retryPeer('x');
    commands.resyncAll();
    expect(retry).toHaveBeenCalledWith('x');
    expect(resync).toHaveBeenCalled();
    expect(commands.trackPort).toBe(engine.trackPort);
    expect(bus.listenerCount()).toBeGreaterThan(0);
    engine.dispose();
    engine.dispose();
    expect(bus.listenerCount()).toBe(0);
  });
});

import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { EventBus, type CoreEvents, type LocalEvents, type ServerEvents } from './EventBus';

interface T {
  a: number;
  b: string;
}

describe('EventBus', () => {
  it('delivers typed payloads and unsubscribes idempotently', () => {
    const bus = new EventBus<T>();
    const fn = vi.fn();
    const off = bus.on('a', fn);
    bus.emit('a', 1);
    off();
    off();
    bus.emit('a', 2);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(1);
    expect(bus.listenerCount()).toBe(0);
  });

  it('isolates a throwing listener from the others and reports it', () => {
    const onListenerError = vi.fn();
    const bus = new EventBus<T>({ onListenerError });
    const after = vi.fn();
    bus.on('a', () => {
      throw new Error('boom');
    });
    bus.on('a', after);
    bus.emit('a', 7);
    expect(after).toHaveBeenCalledWith(7);
    expect(onListenerError).toHaveBeenCalledWith('a', expect.any(Error));
  });

  it('survives an error reporter that throws', () => {
    const bus = new EventBus<T>({
      onListenerError: () => {
        throw new Error('reporter');
      },
    });
    const after = vi.fn();
    bus.on('a', () => {
      throw new Error('boom');
    });
    bus.on('a', after);
    expect(() => {
      bus.emit('a', 1);
    }).not.toThrow();
    expect(after).toHaveBeenCalled();
  });

  it('once fires a single time and leaves no listener behind', () => {
    const bus = new EventBus<T>();
    const fn = vi.fn();
    bus.once('b', fn);
    bus.emit('b', 'x');
    bus.emit('b', 'y');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount('b')).toBe(0);
  });

  it('once can be cancelled before it fires', () => {
    const bus = new EventBus<T>();
    const fn = vi.fn();
    bus.once('b', fn)();
    bus.emit('b', 'x');
    expect(fn).not.toHaveBeenCalled();
  });

  it('does not call a listener removed during the same emit, nor one added during it', () => {
    const bus = new EventBus<T>();
    const second = vi.fn();
    const late = vi.fn();
    let offSecond: () => void = () => undefined;
    bus.on('a', () => {
      offSecond();
      bus.on('a', late);
    });
    offSecond = bus.on('a', second);
    bus.emit('a', 1);
    expect(second).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
    bus.emit('a', 2);
    expect(late).toHaveBeenCalledWith(2);
  });

  it('registers the same function twice independently', () => {
    const bus = new EventBus<T>();
    const fn = vi.fn();
    const off1 = bus.on('a', fn);
    bus.on('a', fn);
    bus.emit('a', 1);
    expect(fn).toHaveBeenCalledTimes(2);
    off1();
    expect(bus.listenerCount('a')).toBe(1);
  });

  it('clear drops every listener', () => {
    const bus = new EventBus<T>();
    bus.on('a', vi.fn());
    bus.on('b', vi.fn());
    bus.clear();
    expect(bus.listenerCount()).toBe(0);
  });

  it('keeps server and local event names disjoint and carries whole envelopes', () => {
    type Overlap = Extract<keyof ServerEvents, keyof LocalEvents>;
    expectTypeOf<Overlap>().toEqualTypeOf<never>();
    expectTypeOf<CoreEvents['room.joined']['payload']['roomId']>().toEqualTypeOf<string>();
    expectTypeOf<CoreEvents['room.joined']['senderId']>().toEqualTypeOf<string | undefined>();
    expect(true).toBe(true);
  });
});

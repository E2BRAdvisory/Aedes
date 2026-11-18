/**
 * Test-only: gives the fake senders of `FakePeerConnection` the parts of `RTCRtpSender` that `MeshController` needs
 * (`getParameters`/`setParameters` with the transaction rule, `getStats` with a settable `qualityLimitationReason`).
 * Encodings appear only once the transceiver has a `mid` (like Firefox before the first negotiation).
 */
import type { PeerConnectionLike } from '../PeerSession';
import type { FakePcFactory, FakePeerConnection, FakeTransceiver } from './FakePeerConnection';

export interface SenderControl {
  encodings: Record<string, unknown>[];
  setCalls: Record<string, unknown>[][];
  /** Names of the errors the next `setParameters` calls throw (consumed in order). */
  failWith: string[];
  reason: string;
  fresh: boolean;
}

const controls = new WeakMap<object, SenderControl>();

export function controlOf(transceiver: FakeTransceiver): SenderControl {
  const control = controls.get(transceiver.sender);
  if (control === undefined) throw new Error('sender not instrumented');
  return control;
}

function instrument(transceiver: FakeTransceiver): void {
  if (controls.has(transceiver.sender)) return;
  const control: SenderControl = { encodings: [{}], setCalls: [], failWith: [], reason: 'none', fresh: false };
  controls.set(transceiver.sender, control);
  const sender = transceiver.sender as unknown as Record<string, unknown>;
  sender['getParameters'] = () => {
    control.fresh = true;
    return { encodings: transceiver.mid === null ? [] : control.encodings.map((e) => ({ ...e })), transactionId: 't', codecs: [], headerExtensions: [], rtcp: {} };
  };
  sender['setParameters'] = (params: { encodings: Record<string, unknown>[] }) => {
    const error = control.failWith.shift();
    const fresh = control.fresh;
    control.fresh = false;
    if (error !== undefined) return Promise.reject(Object.assign(new Error(error), { name: error }));
    if (!fresh) return Promise.reject(Object.assign(new Error('stale'), { name: 'InvalidStateError' }));
    control.encodings = params.encodings.map((e) => ({ ...e }));
    control.setCalls.push(params.encodings.map((e) => ({ ...e })));
    return Promise.resolve();
  };
  sender['getStats'] = () => Promise.resolve(new Map<string, unknown>([['o', { type: 'outbound-rtp', kind: 'video', qualityLimitationReason: control.reason }]]));
}

/** Wraps a factory so every transceiver of every PC it creates is instrumented. */
export function withSenderParams(factory: FakePcFactory): (configuration: RTCConfiguration) => PeerConnectionLike {
  return (configuration) => {
    const pc = factory.create(configuration) as unknown as FakePeerConnection;
    const original = pc.addTransceiver.bind(pc);
    pc.addTransceiver = ((...args: Parameters<FakePeerConnection['addTransceiver']>) => {
      const t = original(...args) as unknown as FakeTransceiver;
      instrument(t);
      return t;
    });
    // transceivers created by a remote offer have no `addTransceiver` call: instrument them when they are listed
    const list = pc.getTransceivers.bind(pc);
    pc.getTransceivers = () => {
      instrumentAll(pc);
      return list();
    };
    return pc;
  };
}

/** Instruments the transceivers that remote offers created (responder side) too. */
export function instrumentAll(pc: FakePeerConnection): void {
  for (const t of pc.transceivers) instrument(t);
}

// Aedes VolumeMeter worklet: posts the RMS level (0..1) of its input about every 100 ms (10 Hz).
/* global AudioWorkletProcessor, sampleRate, registerProcessor */
// Plain script (AudioWorkletGlobalScope): no imports, no allocation inside process().
class AedesVolumeMeter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sum = 0;
    this.count = 0;
    this.interval = Math.max(1, Math.round(sampleRate / 10));
    this.alive = true;
    this.port.onmessage = (event) => {
      if (event.data === 'stop') this.alive = false;
    };
  }

  process(inputs) {
    if (!this.alive) return false;
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) this.sum += channel[i] * channel[i];
      this.count += channel.length;
      if (this.count >= this.interval) {
        this.port.postMessage(Math.min(1, Math.sqrt(this.sum / this.count) * 2));
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor('aedes-volume-meter', AedesVolumeMeter);

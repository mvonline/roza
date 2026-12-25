// Downsamples device-rate mono microphone audio to 16 kHz Float32 PCM in 40 ms (640-sample) chunks.
class RozaPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.prevRaw = 0;
    this.prevFiltered = 0;
    this.out = [];
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || !channel.length) return true;

    const r = this.ratio;
    const n = channel.length;

    if (Math.abs(r - 1) < 1e-4) {
      for (let i = 0; i < n; i += 1) this.out.push(channel[i]);
    } else {
      const filtered = new Float32Array(n);
      for (let i = 0; i < n; i += 1) {
        const a = i > 0 ? channel[i - 1] : this.prevRaw;
        const b = channel[i];
        const c = i + 1 < n ? channel[i + 1] : channel[i];
        filtered[i] = r >= 2 ? (a + b + c) / 3 : b;
      }

      let t = this.pos;
      while (t < n - 1) {
        const k = Math.floor(t);
        const frac = t - k;
        const left = k < 0 ? this.prevFiltered : filtered[k];
        this.out.push(left + (filtered[k + 1] - left) * frac);
        t += r;
      }

      this.pos = t - n;
      this.prevRaw = channel[n - 1];
      this.prevFiltered = filtered[n - 1];
    }

    if (this.out.length >= 640) {
      const chunk = Float32Array.from(this.out);
      this.out = [];
      this.port.postMessage(chunk, [chunk.buffer]);
    }

    return true;
  }
}

registerProcessor("roza-pcm-processor", RozaPcmProcessor);

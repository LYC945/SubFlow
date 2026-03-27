/**
 * AudioWorklet processor — captures PCM float32 from browser mic.
 *
 * Receives the actual sampleRate from the AudioContext. If it differs
 * from 16kHz, resamples using simple linear interpolation before posting
 * chunks to the main thread.
 */
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._targetRate = 16000;
    this._chunkSamples = 8000;  // 0.5s at 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const raw = input[0];

    // Resample if needed
    if (Math.abs(sampleRate - this._targetRate) > 100) {
      const ratio = this._targetRate / sampleRate;
      const outLen = Math.round(raw.length * ratio);
      for (let i = 0; i < outLen; i++) {
        const srcIdx = i / ratio;
        const lo = Math.floor(srcIdx);
        const hi = Math.min(lo + 1, raw.length - 1);
        const frac = srcIdx - lo;
        this._buffer.push(raw[lo] * (1 - frac) + raw[hi] * frac);
      }
    } else {
      for (let i = 0; i < raw.length; i++) {
        this._buffer.push(raw[i]);
      }
    }

    // Post chunks to main thread
    while (this._buffer.length >= this._chunkSamples) {
      const chunk = new Float32Array(this._buffer.splice(0, this._chunkSamples));
      this.port.postMessage({ type: 'audio', samples: chunk }, [chunk.buffer]);
    }

    return true;
  }
}

registerProcessor('mic-processor', MicProcessor);

// AudioWorkletProcessor that mixes incoming channels to mono Float32 PCM
// and posts fixed-size batches back to the offscreen document.

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._bufferSize = 4096;
    this._buffer = new Float32Array(this._bufferSize);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const channelCount = input.length;
    const frameCount = input[0].length;
    if (frameCount === 0) {
      return true;
    }

    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      for (let ch = 0; ch < channelCount; ch++) {
        sum += input[ch][i];
      }
      this._buffer[this._offset++] = sum / channelCount;

      if (this._offset >= this._bufferSize) {
        const chunk = this._buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this._buffer = new Float32Array(this._bufferSize);
        this._offset = 0;
      }
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);

// AudioWorklet processor for capturing and resampling audio to 16kHz 16-bit Linear PCM
class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.targetSampleRate = 16000;
        this.inputSampleRate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 16000;
        this.phase = 0;
        this.prevSample = 0;
        this.hasPrev = false;
    }

    process(inputs) {
        const input = inputs[0];
        if (!input || !input[0] || input[0].length === 0) {
            return true;
        }

        const channelData = input[0];
        const inRate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : this.inputSampleRate;

        // Fast path when hardware/AudioContext already runs at 16kHz
        if (inRate === this.targetSampleRate) {
            const pcmData = new Int16Array(channelData.length);
            for (let i = 0; i < channelData.length; i++) {
                const s = Math.max(-1, Math.min(1, channelData[i]));
                pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }
            this.port.postMessage(pcmData.buffer, [pcmData.buffer]);
            return true;
        }

        // Fractional linear resampling (e.g. 48kHz / 44.1kHz mobile mic -> 16kHz PCM)
        const ratio = inRate / this.targetSampleRate;
        const maxOut = Math.ceil((channelData.length + 1) / ratio) + 1;
        const out = new Int16Array(maxOut);
        let outIdx = 0;

        let pos = this.phase;
        while (pos < channelData.length) {
            const i0 = Math.floor(pos);
            const frac = pos - i0;
            const s0 = i0 < 0 ? (this.hasPrev ? this.prevSample : channelData[0]) : channelData[i0];
            const i1 = i0 + 1;
            let sample;
            if (i1 < channelData.length) {
                sample = s0 + (channelData[i1] - s0) * frac;
            } else {
                sample = s0;
            }
            const clamped = Math.max(-1, Math.min(1, sample));
            out[outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7FFF;
            pos += ratio;
        }

        this.phase = pos - channelData.length;
        this.prevSample = channelData[channelData.length - 1];
        this.hasPrev = true;

        if (outIdx > 0) {
            const trimmed = out.slice(0, outIdx);
            this.port.postMessage(trimmed.buffer, [trimmed.buffer]);
        }
        return true;
    }
}

registerProcessor("pcm-processor", PCMProcessor);

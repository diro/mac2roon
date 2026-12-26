// Sits between the capture (WAV) and the encoder. It counts the audio sent on and
// can hold back silence, or everything, so the listener falls less far behind.
import { Transform } from "node:stream";

const BLOCK_FRAMES = 64;

export class Gate extends Transform {
  mode = "pass"; // "pass" | "skip-silence" | "drop"
  rate = 0;
  frame = 0; // bytes per sample frame
  sent = 0; // frames passed on
  lastSound = 0; // when a non-silent block was last passed on (ms)
  #rest = Buffer.alloc(0);

  // Seconds of audio passed on since the stream began.
  get seconds() {
    return this.rate ? this.sent / this.rate : 0;
  }

  _transform(chunk, _enc, done) {
    let buf = this.#rest.length ? Buffer.concat([this.#rest, chunk]) : chunk;
    if (!this.rate) {
      const data = buf.indexOf("data");
      if (data < 0 || buf.length < data + 8) {
        this.#rest = buf;
        return done();
      }
      const fmt = buf.indexOf("fmt ");
      this.rate = buf.readUInt32LE(fmt + 12);
      this.frame = buf.readUInt16LE(fmt + 20);
      this.push(buf.subarray(0, data + 8));
      buf = buf.subarray(data + 8);
    }
    // Only ever cut between whole frames, or channels and bytes would shift.
    const whole = buf.length - (buf.length % this.frame);
    this.#rest = Buffer.from(buf.subarray(whole));
    buf = buf.subarray(0, whole);

    if (this.mode === "pass") this.#pass(buf);
    else if (this.mode === "skip-silence") {
      const step = BLOCK_FRAMES * this.frame;
      for (let i = 0; i < buf.length; i += step) {
        const block = buf.subarray(i, i + step);
        if (block.some((b) => b !== 0)) {
          this.lastSound = Date.now();
          this.#pass(block);
        }
      }
    }
    done();
  }

  #pass(buf) {
    if (!buf.length) return;
    this.sent += buf.length / this.frame;
    this.push(buf);
  }
}

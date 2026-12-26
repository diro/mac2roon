// Sits between the capture (WAV) and the encoder. It counts the audio sent on, and
// can replace the capture with inaudible filler while the delay is being set up.
import { Transform } from "node:stream";

export class Gate extends Transform {
  mode = "pass"; // "pass" | "drop"
  rate = 0;
  frame = 0; // bytes per sample frame
  sent = 0; // frames passed on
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
    done();
  }

  // Send filler: noise in the last bit (below -130 dBFS at 24 bits). Pure silence
  // compresses to almost nothing, and Roon may wait for a number of bytes.
  fill(seconds) {
    if (!this.rate || seconds <= 0) return;
    const bytes = this.frame / 2; // per sample; always stereo or treated as such
    const step = bytes === 4 ? 256 : 1;
    const buf = Buffer.alloc(Math.round(seconds * this.rate) * this.frame);
    for (let i = 0; i + bytes <= buf.length; i += bytes) buf.writeIntLE(((Math.random() * 3) | 0) * step - step, i, bytes);
    this.#pass(buf);
  }

  #pass(buf) {
    if (!buf.length) return;
    this.sent += buf.length / this.frame;
    this.push(buf);
  }
}

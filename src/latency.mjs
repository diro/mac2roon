// Keeps the listener close to live.
//
// Roon buffers some seconds before it starts and then stays that far behind for
// good. So before any music is heard we hold Apple Music, let Roon start on
// inaudible filler, feed it slower than it plays until only `target` seconds are
// left, check that it copes with that, and only then let the music go. Playing
// music is never touched: adjusting it in mid-song is audible.
import { makeLogger, sleep } from "./util.mjs";

const log = makeLogger("latency");
const SLACK = 0.3;
const SAMPLES = 3;
const MAX_TARGET = 3;
const TICK = 50; // ms
const FILL_SPEED = 2; // x real time, until Roon starts
const DRAIN_SPEED = 0.1; // never zero: a Core that receives nothing gives up and refills
const HOLD = 4000; // ms Roon must cope with the short buffer; longer than SAMPLES take
const GIVE_UP = 30000; // ms; then just play, however far behind

export class Latency {
  constructor({ target, music, enabled, mayPlay = () => true, onTarget = () => {} }) {
    Object.assign(this, { target, music, enabled, mayPlay, onTarget });
    this.reset(null);
  }

  // A new stream (or none).
  reset(gate) {
    this.run = {}; // identity of this stream
    this.gate = gate;
    this.playing = false;
    this.ready = false;
    this.last = 0;
    this.starts = [];
    this.guess = false; // starts holds only our own estimate from "Playing"
    this.reported = false;
    this.base = null; // the delay this stream settled at
    this.logged = 0;
    this.low = Infinity; // least we have been ahead during setup
  }

  // How far Roon is behind what we have sent, in seconds.
  behind() {
    return this.gate.seconds - (Date.now() / 1000 - Math.min(...this.starts));
  }

  // The same, or null while it isn't known.
  current() {
    return this.ready && this.gate && this.starts.length === SAMPLES ? this.behind() : null;
  }

  // Delay built up since the stream began. Roon refills its buffer after every
  // hiccup and never gives the time back; only a new stream does.
  excess() {
    const behind = this.current();
    return behind === null || this.base === null ? 0 : behind - this.base;
  }

  // Roon started playing the stream.
  started() {
    if (this.playing) return;
    this.playing = true;
    this.starts = [Date.now() / 1000];
    this.guess = true;
    if (this.gate) log.info(`Roon started with ${this.gate.seconds.toFixed(1)} s buffered`);
  }

  // Roon paused or resumed. While paused, send nothing: it would only queue up.
  paused(yes) {
    this.starts = [];
    if (this.gate && this.ready) this.gate.mode = yes ? "drop" : "pass";
  }

  // Roon reports its position (often whole seconds) about once a second.
  position(seconds) {
    if (!this.gate?.rate || seconds < this.last - 1) return;
    this.last = seconds;
    if (this.guess) {
      this.guess = false;
      this.starts = [];
      this.low = Infinity;
    }
    const before = this.starts.length === SAMPLES ? this.behind() : null;
    this.starts.push(Date.now() / 1000 - seconds);
    if (this.starts.length > SAMPLES) this.starts.shift();
    if (this.ready && !this.reported && this.starts.length === SAMPLES) {
      this.reported = true;
      this.base = this.logged = this.behind();
      log.info(`Roon is ${this.base.toFixed(1)} s behind Apple Music`);
    }
    const behind = this.current();
    if (behind !== null && Math.abs(behind - this.logged) >= 1) {
      log.info(`Roon is now ${behind.toFixed(1)} s behind Apple Music (was ${this.logged.toFixed(1)})`);
      this.logged = behind;
    }
    // Falling further behind means Roon ran dry and stood still for a moment.
    if (this.ready && before !== null && this.behind() - before > SLACK) {
      log.warn(`Roon ran out of audio and is now ${this.behind().toFixed(1)} s behind`);
      this.raise();
    }
  }

  raise() {
    if (!this.target || this.target >= MAX_TARGET) return;
    this.target = Math.min(MAX_TARGET, +(this.target + SLACK).toFixed(1));
    log.info(`will keep ${this.target} s from the next start on`);
    this.onTarget(this.target);
  }

  // Call when Roon opens the stream, before any of it has been sent.
  async prepare() {
    const { run, gate } = this;
    if (!this.target || !this.enabled()) {
      this.ready = true;
      return;
    }
    gate.mode = "drop";
    const current = () => this.run === run;
    if (!(await this.music.pause())) {
      gate.mode = "pass";
      if (current()) this.ready = true;
      return;
    }
    const t0 = Date.now();
    let last = t0;
    let holding = 0;
    try {
      while (current() && Date.now() - t0 < GIVE_UP) {
        await sleep(TICK);
        if (!current()) return;
        const now = Date.now();
        const elapsed = (now - last) / 1000;
        last = now;
        if (!this.playing) {
          gate.fill(elapsed * FILL_SPEED);
          continue;
        }
        const behind = this.behind();
        if (behind > this.low + SLACK) {
          holding = 0; // it stood still to refill: that was too little
          this.raise();
          this.low = behind;
        }
        this.low = Math.min(this.low, behind);
        // Roon says "Playing" some time before its position moves, so our first
        // estimate can be far too low.
        if (holding && behind > this.target + SLACK) holding = 0;
        if (holding) {
          gate.fill(elapsed);
          if (now - holding >= HOLD && this.starts.length === SAMPLES) break;
        } else if (behind > this.target) gate.fill(elapsed * DRAIN_SPEED);
        else {
          gate.fill(elapsed);
          holding = now;
        }
      }
      if (this.playing) log.info(`Roon is ${this.behind().toFixed(1)} s behind; music starts (after ${((Date.now() - t0) / 1000).toFixed(0)} s of setup)`);
    } finally {
      gate.mode = "pass"; // the capture itself is silent until Music resumes
      if (current()) {
        this.starts = [];
        this.ready = true;
      }
      if (this.mayPlay()) await this.music.resume();
    }
  }
}

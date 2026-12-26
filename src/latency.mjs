// Keeps the listener close to live.
//
// Roon buffers some seconds before it starts and then stays that far behind for
// good. Once it is playing we pause Apple Music (already muted on the Mac) and
// withhold the silence, so Roon plays from its buffer, then resume; a few times
// over, until only `target` seconds are left. Nothing is cut from the song: the pause is never heard.
import { makeLogger, sleep } from "./util.mjs";

const log = makeLogger("latency");
const SLACK = 0.3; // don't bother below this
const SAMPLES = 4;
// Catch up in steps: a Core that receives nothing for about 3 s stops and refills
// its buffer, which is audible and undoes most of the gain.
const STEP = 1.2;
const MAX_TRIMS = 15;
const RESUME = 0.25; // Music needs about this long to start again
const MAX_TARGET = 3;
const MAX_BEHIND = 30; // more than this is not a buffer but a misread position

export class Latency {
  constructor({ target, music, canPause, onTarget = () => {} }) {
    Object.assign(this, { target, music, canPause, onTarget });
    this.reset(null);
  }

  // A new stream (or none).
  reset(gate) {
    this.run = {}; // identity of this stream; a trim under way notices the change
    this.gate = gate;
    this.trims = 0;
    this.busy = false;
    this.settled = false;
    this.last = 0;
    this.unreliable = false;
    this.forget();
  }

  // Roon's position is about to jump or stand still: old readings are void.
  forget() {
    this.starts = [];
  }

  // How far Roon is behind what we have sent, in seconds.
  behind(now = Date.now() / 1000) {
    return this.gate.seconds - (now - Math.min(...this.starts));
  }

  // Roon paused or resumed. While paused, send nothing: it would only queue up.
  paused(yes) {
    this.forget();
    if (this.gate) this.gate.mode = yes ? "drop" : "pass";
  }

  // Roon reports its position (whole seconds) about once a second.
  async position(seconds) {
    if (!this.gate?.rate || this.busy || this.unreliable) return;
    if (seconds < this.last - 1) {
      this.unreliable = true; // it no longer counts from the start of the stream
      log.warn(`Roon's position went from ${this.last} to ${seconds} s; not adjusting the delay of this stream`);
      return;
    }
    this.last = seconds;
    const now = Date.now() / 1000;
    const before = this.starts.length ? this.behind(now) : null;
    this.starts.push(now - seconds);
    if (this.starts.length > SAMPLES) this.starts.shift();
    if (this.starts.length < SAMPLES) return;

    const behind = this.behind(now);
    if (behind < -1 || behind > MAX_BEHIND) return; // not a position in this stream
    // A sudden jump after we trimmed means Roon ran dry and refilled its buffer.
    if (this.settled && before !== null && behind - before > SLACK) {
      this.target = Math.min(MAX_TARGET, +(this.target + 0.3).toFixed(1));
      log.warn(`Roon ran out of audio; keeping ${this.target} s from now on`);
      this.onTarget(this.target);
      this.trims = 0;
    }
    if (behind > this.target + SLACK && this.trims < MAX_TRIMS && this.canPause()) await this.trim(behind);
    else if (!this.settled && behind <= this.target + SLACK) this.settle(behind);
  }

  settle(behind) {
    this.settled = true;
    this.trims = 0;
    log.info(`Roon is ${behind.toFixed(1)} s behind Apple Music`);
  }

  async trim(behind) {
    const { run, gate } = this;
    this.busy = true;
    this.trims++;
    this.settled = false;
    if (this.trims === 1) log.info(`Roon is ${behind.toFixed(1)} s behind; catching up to ${this.target} s in small steps`);
    else log.debug(`${behind.toFixed(1)} s behind`);
    const goal = Math.max(this.target, behind - STEP) + RESUME;
    const current = () => this.run === run && gate.mode === "skip-silence";
    gate.mode = "skip-silence";
    try {
      if (!(await this.music.pause())) return;
      const deadline = Date.now() + (STEP + 1) * 1000;
      while (current() && this.behind() > goal && Date.now() < deadline) await sleep(20);
      if (!current()) return; // stopped or paused meanwhile: leave Music as it is
      const resumed = Date.now();
      await this.music.play();
      // Keep holding back silence until the song is really back.
      while (current() && gate.lastSound < resumed && Date.now() < resumed + 1500) await sleep(10);
    } finally {
      if (this.run === run) {
        if (gate.mode === "skip-silence") gate.mode = "pass";
        this.busy = false;
        this.forget();
      }
    }
  }
}

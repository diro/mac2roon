// Real-time simulation: a "Music" that only advances while playing, and a "Roon"
// that fills a buffer before it starts and reports its position every second.
import test from "node:test";
import assert from "node:assert/strict";
import { Gate } from "../src/gate.mjs";
import { Latency } from "../src/latency.mjs";
import { sleep } from "../src/util.mjs";

const RATE = 8000;
const FRAME = 8; // 32-bit stereo

function wavHeader() {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * FRAME, 28); h.writeUInt16LE(FRAME, 32); h.writeUInt16LE(32, 34);
  h.write("data", 36);
  return h;
}

async function simulate({ prebuffer, seconds, script = () => {}, starveAt, patience = 2 }) {
  const gate = new Gate();
  const got = []; // samples Roon received
  let head = true;
  gate.on("data", (b) => {
    if (head) return void (head = false);
    for (let i = 0; i < b.length; i += FRAME) {
      assert.equal(b.readInt32LE(i), b.readInt32LE(i + 4), "channels shifted");
      got.push(b.readInt32LE(i));
    }
  });
  let playing = true, song = 0, plays = 0;
  const music = {
    pause: async () => (await sleep(80), (playing = false), true),
    play: async () => (await sleep(80), setTimeout(() => (playing = true), 120), plays++, true),
  };
  const lat = new Latency({ target: 0.7, music, canPause: () => true });
  lat.reset(gate);
  gate.write(wavHeader());
  const t0 = performance.now();
  let arrived = t0, had = 0;
  let made = 0, pos = 0, started = false, last = t0, gaps = 0, tick = 0;
  const log = [];
  while (performance.now() - t0 < seconds * 1000) {
    await sleep(10);
    const now = performance.now(), due = Math.floor(((now - t0) / 1000) * RATE) - made;
    const b = Buffer.alloc(due * FRAME);
    if (playing) for (let i = 0; i < due; i++) { song++; b.writeInt32LE(song, i * FRAME); b.writeInt32LE(song, i * FRAME + 4); }
    made += due;
    // odd-sized pieces, as from a pipe
    gate.write(b.subarray(0, 13)); gate.write(b.subarray(13));
    if (got.length > had) (had = got.length), (arrived = now);
    if (started && now - arrived > patience * 1000) { gaps++; started = false; prebuffer = got.length / RATE + 2; } // gave up waiting
    if (!started && got.length >= prebuffer * RATE) started = true;
    else if (started) {
      pos += ((now - last) / 1000) * RATE;
      if (pos > got.length) { pos = got.length; gaps++; started = false; prebuffer = got.length / RATE + starveAt; }
      if (pos / RATE >= tick + 1) { tick = Math.floor(pos / RATE); lat.position(tick); }
    }
    last = now;
    log.push((got.length - pos) / RATE);
    script((now - t0) / 1000, { lat, music: { set: (p) => (playing = p) } });
  }
  return { got, behind: log.at(-1), plays, gaps, lat };
}

test("catches up to under a second without losing or repeating any audio", async () => {
  const r = await simulate({ prebuffer: 4, seconds: 26 });
  const sound = r.got.filter((v) => v !== 0);
  sound.forEach((v, i) => assert.equal(v, i + 1));
  assert.ok(r.got.length - sound.length < RATE * 0.05, "audible pause left in the stream");
  assert.ok(r.behind < 1 && r.behind > 0.3, `ended ${r.behind} s behind`);
  assert.equal(r.gaps, 0);
});

test("a short buffer is left alone", async () => {
  const r = await simulate({ prebuffer: 0.6, seconds: 7 });
  assert.equal(r.plays, 0);
});

test("nothing queues up while Roon is paused, and Music isn't restarted", async () => {
  const gate = new Gate();
  gate.resume();
  const lat = new Latency({ target: 0.7, music: {}, canPause: () => true });
  lat.reset(gate);
  gate.write(wavHeader());
  gate.write(Buffer.alloc(FRAME * 100, 1));
  lat.paused(true);
  gate.write(Buffer.alloc(FRAME * 5000, 1));
  lat.paused(false);
  gate.write(Buffer.alloc(FRAME * 10, 1));
  assert.equal(gate.sent, 110);
});

test("keeps more in reserve after Roon runs dry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const lat = new Latency({ target: 0.7, music: {}, canPause: () => false });
  lat.reset({ rate: 1, mode: "pass", get seconds() { return (Date.now() - 1e12) / 1000; } });
  let position = -0.7;
  const play = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      await lat.position((position += 1));
    }
  };
  await play(8);
  assert.equal(lat.settled, true);
  assert.equal(lat.target, 0.7);
  t.mock.timers.tick(2000); // silence: Roon stands still while audio keeps coming
  await play(8);
  assert.equal(lat.target, 1);
});

test("a position that jumps back never pauses Music", async () => {
  const lat = new Latency({ target: 0.7, music: { pause: () => assert.fail("paused Music") }, canPause: () => true });
  lat.reset({ rate: 1, seconds: 20, mode: "pass" });
  for (const p of [18, 19, 0, 1, 2, 3, 4, 5]) await lat.position(p);
  assert.equal(lat.unreliable, true);
});

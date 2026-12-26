// Real-time simulation: a "Music" that only advances while playing, and a "Roon"
// that fills a buffer before it starts, reports its position every second, and
// refills when it runs dry or receives nothing for a while.
import test from "node:test";
import assert from "node:assert/strict";
import { Gate } from "../src/gate.mjs";
import { Latency } from "../src/latency.mjs";
import { sleep } from "../src/util.mjs";

const RATE = 8000;
const FRAME = 8; // 32-bit stereo
const PATIENCE = 2000;

function wavHeader() {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * FRAME, 28); h.writeUInt16LE(FRAME, 32); h.writeUInt16LE(32, 34);
  h.write("data", 36);
  return h;
}

async function simulate({ prebuffer, minimum = 0, seconds, target = 0.7, lateStart = 0 }) {
  const gate = new Gate();
  const got = [];
  let head = true;
  gate.on("data", (b) => {
    if (head) return void (head = false);
    for (let i = 0; i < b.length; i += FRAME) got.push(b.readInt32LE(i) >> 9);
  });
  let playing = true, song = 0, plays = 0, pauses = 0;
  const music = {
    pause: async () => (await sleep(80), (playing = false), pauses++, true),
    resume: async () => (await sleep(80), setTimeout(() => (playing = true), 120), plays++, true),
  };
  const lat = new Latency({ target, music, enabled: () => true });
  lat.reset(gate);
  gate.write(wavHeader());
  lat.prepare();
  const t0 = performance.now();
  let made = 0, pos = 0, started = false, want = prebuffer * RATE, last = t0, tick = 0, had = 0, arrived = t0;
  let musicStalls = 0, hold = 0;
  while (performance.now() - t0 < seconds * 1000) {
    await sleep(10);
    const now = performance.now(), due = Math.floor(((now - t0) / 1000) * RATE) - made;
    const b = Buffer.alloc(due * FRAME);
    if (playing) for (let i = 0; i < due; i++) { song++; b.writeInt32LE(song << 9, i * FRAME); b.writeInt32LE(song << 9, i * FRAME + 4); }
    made += due;
    gate.write(b.subarray(0, 13)); gate.write(b.subarray(13)); // odd pieces, as from a pipe
    if (got.length > had) (had = got.length), (arrived = now);
    if (!started && got.length - pos >= want) (started = true), (hold = now + lateStart * 1000), (lateStart = 0), lat.started();
    else if (started && now >= hold) {
      pos += ((now - last) / 1000) * RATE;
      if (got.length - pos <= minimum * RATE || now - arrived > PATIENCE) {
        pos = Math.min(pos, got.length);
        started = false;
        want = 2 * RATE;
        if (plays) musicStalls++;
      }
      if (pos / RATE >= tick + 1) lat.position((tick = Math.floor(pos / RATE)));
    }
    last = now;
  }
  return { sound: got.filter((v) => v > 0), behind: (got.length - pos) / RATE, plays, pauses, musicStalls, lat };
}

const intact = (r) => r.sound.forEach((v, i) => assert.equal(v, r.sound[0] + i));

test("music starts under a second behind and is never touched again", async () => {
  const r = await simulate({ prebuffer: 5, seconds: 20 });
  intact(r);
  assert.ok(r.sound.length > RATE * 2);
  assert.ok(r.behind < 1 && r.behind > 0.3, `ended ${r.behind} s behind`);
  assert.deepEqual([r.pauses, r.plays, r.musicStalls], [1, 1, 0]);
});

test("finds a longer delay, still in silence, when Roon needs one", async () => {
  const r = await simulate({ prebuffer: 3, minimum: 0.8, seconds: 34 });
  intact(r);
  assert.ok(r.lat.target > 0.7);
  assert.deepEqual([r.pauses, r.plays, r.musicStalls], [1, 1, 0]);
});

test("isn't fooled when Roon says Playing long before it moves", async () => {
  const r = await simulate({ prebuffer: 2, lateStart: 4, seconds: 24 });
  intact(r);
  assert.ok(r.sound.length > RATE && r.behind < 1.3, `ended ${r.behind} s behind`);
  assert.deepEqual([r.pauses, r.plays, r.musicStalls], [1, 1, 0]);
});

test("0 turns it off", async () => {
  const r = await simulate({ prebuffer: 1, seconds: 3, target: 0 });
  assert.deepEqual([r.pauses, r.plays], [0, 0]);
});

test("nothing queues up while Roon is paused", () => {
  const gate = new Gate();
  gate.resume();
  const lat = new Latency({ target: 0, music: {}, enabled: () => true });
  lat.reset(gate);
  lat.prepare();
  gate.write(wavHeader());
  gate.write(Buffer.alloc(FRAME * 100, 1));
  lat.paused(true);
  gate.write(Buffer.alloc(FRAME * 5000, 1));
  lat.paused(false);
  gate.write(Buffer.alloc(FRAME * 10, 1));
  assert.equal(gate.sent, 110);
});

test("Music is released if the stream fails during setup, but not after Stop", async () => {
  for (const stopped of [false, true]) {
    let resumed = 0;
    const music = { pause: async () => true, resume: async () => resumed++ };
    const lat = new Latency({ target: 0.7, music, enabled: () => true, mayPlay: () => !stopped });
    const gate = new Gate();
    gate.resume();
    lat.reset(gate);
    const p = lat.prepare();
    await sleep(120);
    lat.reset(null);
    await p;
    assert.equal(resumed, stopped ? 0 : 1);
  }
});

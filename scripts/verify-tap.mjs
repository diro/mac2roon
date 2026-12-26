#!/usr/bin/env node
// Is the tap bit-perfect, and is what Apple Music plays? Plays a known signal
// through each way of capturing, compares sample by sample, then measures Music
// with the best one.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helper = process.env.TAP_HELPER || fileURLToPath(new URL("../native/build/mac2roon-tap", import.meta.url));
const tmp = (f) => path.join(os.tmpdir(), `mac2roon-verify.${f}`);
const SECONDS = 4;
const VARIANTS = [
  { name: "mixdown", args: [] },
  { name: "mixdown, no sub-device", args: ["--no-subdevice"] },
  { name: "device stream", args: ["--device-stream"] },
  { name: "device stream, no sub-device", args: ["--device-stream", "--no-subdevice"] },
];

function music(script) {
  try {
    return execFileSync("osascript", ["-e", `tell application "Music" to ${script}`], { encoding: "utf8" }).trim();
  } catch (e) {
    return `(unavailable: ${String(e.stderr || e.message).trim()})`;
  }
}

// Quiet white noise covering every 24-bit step up to +/-2^16 (about -42 dBFS).
const signal = new Int32Array(192000 * SECONDS * 2);
for (let i = 0, seed = 1; i < signal.length; i++) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  signal[i] = (seed >>> 15) - 65536;
}

function writeSignal(rate) {
  const n = rate * SECONDS * 2;
  writeFileSync(tmp("f32"), Buffer.from(Float32Array.from(signal.subarray(0, n), (v) => v / 8388608).buffer));
  const b = Buffer.alloc(44 + n * 3);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 3, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 6, 28); b.writeUInt16LE(6, 32);
  b.writeUInt16LE(24, 34); b.write("data", 36); b.writeUInt32LE(n * 3, 40);
  for (let i = 0; i < n; i++) b.writeIntLE(signal[i], 44 + i * 3, 3);
  writeFileSync(tmp("wav"), b);
}

function probe(args, onStarted = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, args, { stdio: ["ignore", "ignore", "pipe"] });
    let buf = "", started, result, error;
    child.on("error", reject);
    child.stderr.on("data", (d) => {
      const lines = (buf += d).split("\n");
      buf = lines.pop();
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.event === "started") onStarted((started = e));
        if (e.event === "probe") result = e;
        if (e.event === "error") error = e.message;
        if (e.event === "restart") error = `the ${e.reason} changed while measuring; run it again`;
      }
    });
    child.on("close", () => (result ? resolve({ ...started, ...result }) : reject(new Error(error || "the helper stopped early"))));
  });
}

// Find the signal in a recording and measure how far each sample is from it.
function compare(rate) {
  const b = readFileSync(tmp("dump"));
  const rec = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~7)));
  const frames = rec.length / 2, W = 2048, ref = rate; // reference window starts 1 s in
  let best = 0, at = -1, rr = 0;
  for (let i = 0; i < W; i++) rr += signal[(ref + i) * 2] ** 2;
  for (let f = 0; f + W < frames; f++) {
    let dot = 0, ee = 0;
    for (let i = 0; i < W; i++) {
      const v = rec[(f + i) * 2];
      dot += v * signal[(ref + i) * 2];
      ee += v * v;
    }
    const c = ee ? Math.abs(dot) / Math.sqrt(ee * rr) : 0;
    if (c > best) [best, at] = [c, f];
  }
  if (at < 0) return { match: 0 };
  const n = Math.min(rate * 2, (frames - at) * 2, signal.length - ref * 2);
  let dot = 0, ss = 0, same = 0, maxErr = 0;
  for (let i = 0; i < n; i++) {
    const v = rec[at * 2 + i] * 8388608, s = signal[ref * 2 + i];
    dot += v * s;
    ss += s * s;
    if (v === s) same++;
    maxErr = Math.max(maxErr, Math.abs(v - s));
  }
  return { match: +best.toFixed(5), gain: +(dot / ss).toFixed(5), exactPercent: +((100 * same) / n).toFixed(2), maxError: +maxErr.toFixed(3) };
}

// player: how to start playback; pid is only known once it runs.
async function known(args, play) {
  rmSync(tmp("dump"), { force: true });
  const player = play();
  try {
    const r = await probe([...args, "--pid", String(player.pid), "--probe", String(SECONDS - 1), "--dump", tmp("dump")]);
    const { rate, tapRate, streamRate } = r;
    return { rate, tapRate, streamRate, ...compare(rate) };
  } catch (e) {
    return { error: e.message };
  } finally {
    player.kill();
    await new Promise((r) => setTimeout(r, 500));
  }
}

const quality = (r) => (r.error ? -1 : r.exactPercent * 10 + r.match);
const start = (cmd, args) => { const c = spawn(cmd, args, { stdio: "ignore" }); c.on("error", () => {}); return c; };

console.log("Music:", music("get {player state, sound volume, EQ enabled}"));
console.log("Track:", music("get {name, kind, sample rate, bit rate} of current track"));
music("pause");
await new Promise((r) => setTimeout(r, 1000));
const first = await probe(["--all", "--probe", "1"]);
console.log(`Output: ${first.device}, ${first.rate} Hz\n`);
writeSignal(first.rate);

console.log("1. Known signal, played straight to the device (faint noise)");
let best;
for (const v of VARIANTS) {
  const r = await known(v.args, () => start(helper, ["--play", tmp("f32")]));
  console.log(`   ${v.name}: ${JSON.stringify(r)}`);
  if (!best || quality(r) > quality(best.r)) best = { v, r };
}
console.log(`   best: ${best.v.name}\n`);

console.log("2. Same signal, played by afplay (a normal player)");
console.log(`   ${JSON.stringify(await known(best.v.args, () => start("afplay", [tmp("wav")])))}\n`);

music("play");
await new Promise((r) => setTimeout(r, 2000));
console.log("3. Apple Music, 10 s");
try {
  const { grid, offGridPercent, step, peak, tapRate, rate } = await probe([...best.v.args, "--probe", "10"]);
  console.log(`   ${JSON.stringify({ grid, offGridPercent, step, peak, tapRate, rate })}\n`);
} catch (e) {
  console.log(`   ${e.message}\n`);
}
console.log(best.r.exactPercent > 99.9 ? "=> The tap is bit-perfect." : "=> The tap changes samples in every mode tried.");
for (const f of ["f32", "wav", "dump"]) rmSync(tmp(f), { force: true });

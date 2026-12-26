#!/usr/bin/env node
// Is the tap bit-perfect, and is what Apple Music plays? Two measurements:
//   1. a known 24-bit signal played by afplay: shows what the tap itself does
//   2. the current Apple Music track: shows what Music did to it before the tap
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helper = process.env.TAP_HELPER || fileURLToPath(new URL("../native/build/mac2roon-tap", import.meta.url));

function music(script) {
  try {
    return execFileSync("osascript", ["-e", `tell application "Music" to ${script}`], { encoding: "utf8" }).trim();
  } catch (e) {
    return `(unavailable: ${String(e.stderr || e.message).trim()})`;
  }
}

// Quiet white noise covering every step up to +/-2^16 (about -42 dBFS).
function noiseWav(rate, seconds) {
  const n = rate * seconds * 2;
  const b = Buffer.alloc(44 + n * 3);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 3, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 6, 28); b.writeUInt16LE(6, 32);
  b.writeUInt16LE(24, 34); b.write("data", 36); b.writeUInt32LE(n * 3, 40);
  let seed = 1;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    b.writeIntLE((seed >>> 15) - 65536, 44 + i * 3, 3);
  }
  return b;
}

function probe(args, onStarted = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, args, { stdio: ["ignore", "ignore", "pipe"] });
    let buf = "", result, error;
    child.on("error", reject);
    child.stderr.on("data", (d) => {
      const lines = (buf += d).split("\n");
      buf = lines.pop();
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.event === "started") onStarted(e);
        if (e.event === "probe") result = e;
        if (e.event === "error") error = e.message;
        if (e.event === "restart") error = `the ${e.reason} changed while measuring; run it again`;
      }
    });
    child.on("close", () => (result ? resolve(result) : reject(new Error(error || "the helper stopped early"))));
  });
}

function verdict(r) {
  if (r.grid === "silent") return "SILENT: nothing was heard";
  if (r.grid !== "off-grid") return `UNTOUCHED: exact ${r.grid} samples`;
  if (r.step > 0) {
    // One 24-bit step is 1, one 16-bit step is 256.
    const gain = r.step <= 1.0001 ? r.step : r.step / 256;
    return `GAIN: samples were scaled by about ${(20 * Math.log10(gain)).toFixed(2)} dB and nothing else`;
  }
  return `PROCESSED: ${r.offGridPercent.toFixed(2)}% of samples changed (resampling, EQ, enhancer, Atmos or a lossy source)`;
}

const show = (r) => console.log(`   ${JSON.stringify(r)}\n   => ${verdict(r)}\n`);

console.log("Music:", music("get {player state, sound volume, EQ enabled}"));
console.log("Track:", music("get {name, kind, sample rate, bit rate} of current track"), "\n");

music("pause");
await new Promise((r) => setTimeout(r, 1000));
console.log("1. Known signal through the tap (faint noise for a few seconds; keep other apps quiet)");
const wav = path.join(os.tmpdir(), "mac2roon-verify.wav");
let player;
show(await probe(["--all", "--probe", "7"], ({ rate }) => {
  writeFileSync(wav, noiseWav(rate, 5));
  player = spawn("afplay", [wav], { stdio: "ignore" });
}));
player?.kill();

music("play");
await new Promise((r) => setTimeout(r, 2000));
console.log("2. Apple Music through the tap (15 s)");
show(await probe(["--probe", "15"]));

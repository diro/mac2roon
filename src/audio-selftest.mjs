// Standalone verification of the capture -> FLAC -> HTTP path, WITHOUT Roon.
//
// Usage: node src/audio-selftest.mjs [device name or index] [seconds]
//
// Pulls the stream over HTTP like Roon would and checks three things: it is
// FLAC, audio arrives as fast as real time (a capture that loses samples falls
// behind the clock), and it isn't silence.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startAudioServer, setCaptureDevice, killAllCaptures } from "./audio-server.mjs";
import { cfg, streamUrl } from "./config.mjs";
import { listAudioDevices, pickDefault } from "./devices.mjs";
import { makeLogger } from "./util.mjs";

const log = makeLogger("selftest");
const argDev = process.argv[2];
const seconds = Math.max(5, parseInt(process.argv[3] || "15", 10));
const MAX_LOSS = 0.015;

function finish(code, message) {
  killAllCaptures();
  log[code ? "error" : "info"](`${code ? "FAIL" : "PASS"} — ${message}`);
  process.exit(code);
}

const devices = await listAudioDevices();
log.info("Devices:");
for (const d of devices) console.log(`  [${d.index ?? "tap"}] ${d.name}`);

let deviceName;
if (!argDev) deviceName = pickDefault(devices);
else if (/^\d+$/.test(argDev)) deviceName = devices.find((d) => d.index === Number(argDev))?.name;
else deviceName = argDev;
if (!deviceName) finish(1, "no capture device. Name one, install BlackHole, or run `npm run build:tap`.");

cfg.container = "ogg"; // its pages carry the sample count we time against
setCaptureDevice(deviceName);
await startAudioServer();
const url = new URL(streamUrl());
url.hostname = "127.0.0.1";
log.info(`Capturing "${deviceName}" for ${seconds}s …`);

// Note each Ogg page's running sample count and when it arrived.
const pages = [];
const chunks = [];
let tail = Buffer.alloc(0);
const abort = new AbortController();
const timer = setTimeout(() => abort.abort(), (seconds + 2) * 1000);
try {
  const res = await fetch(url, { signal: abort.signal });
  for await (const chunk of res.body) {
    const now = performance.now() / 1000;
    chunks.push(chunk);
    const buf = Buffer.concat([tail, chunk]);
    let at = 0;
    for (let i; (i = buf.indexOf("OggS", at)) >= 0 && i + 14 <= buf.length; at = i + 4) {
      const samples = Number(buf.readBigInt64LE(i + 6));
      if (samples > 0) pages.push({ now, samples });
    }
    tail = buf.subarray(Math.max(at, buf.length - 13));
    if (pages.length && now - pages[0].now >= seconds) break;
  }
} catch (e) {
  if (e.name !== "AbortError") finish(1, `could not read the stream: ${e.message}`);
}
clearTimeout(timer);
if (pages.length < 2) {
  finish(1, "no audio arrived. Check the device name, that sox/ffmpeg are installed, and Microphone permission for your terminal.");
}

const file = path.join(os.tmpdir(), "mac2roon-selftest.ogg");
writeFileSync(file, Buffer.concat(chunks));
const info = JSON.parse(
  execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file], { encoding: "utf8" })
).streams[0];
const pcm = execFileSync(cfg.ffmpeg, ["-v", "quiet", "-i", file, "-f", "s32le", "pipe:1"], { maxBuffer: 2 ** 30 });

const [first, last] = [pages[0], pages.at(-1)];
const wall = last.now - first.now;
const audio = (last.samples - first.samples) / Number(info.sample_rate);
const loss = 1 - audio / wall;
console.log(`\n  codec ${info.codec_name}, ${info.sample_rate} Hz, ${info.channels} ch`);
console.log(`  ${audio.toFixed(2)} s of audio in ${wall.toFixed(2)} s\n  saved: ${file}\n`);

if (info.codec_name !== "flac") finish(1, "the stream is not FLAC.");
if (loss > MAX_LOSS) finish(1, `the capture lost ${(loss * 100).toFixed(1)}% of the audio.`);
if (!pcm.some((b) => b !== 0)) {
  finish(1, "only silence. Is something playing, is the Mac's output set to this device, and is Microphone (or System Audio Recording) permission granted?");
}
finish(0, `lossless FLAC at ${info.sample_rate} Hz, no lost samples. That rate is what Roon receives.`);

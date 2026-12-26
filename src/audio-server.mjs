// HTTP server that Roon pulls from:
//   GET /<key>/stream.{flac,wav,ogg}   -> live, lossless FLAC of captured audio
//   GET /<key>/art?v=<token>           -> current track artwork (set by roon.mjs)
//   GET /health                        -> "ok"
//
// Capture is per-connection: each GET spawns an ffmpeg reading the configured
// avfoundation device and encoding to FLAC. ffmpeg is killed when Roon
// disconnects. We do NOT resample (no -ar on the output) so the path stays
// bit-perfect as long as the device/Music.app rate matches cfg.sampleRate.
import http from "node:http";
import { spawn } from "node:child_process";
import { accessKey, cfg, CONTENT_TYPES } from "./config.mjs";
import { makeLogger } from "./util.mjs";
import { handleControl } from "./control.mjs";
import { Gate } from "./gate.mjs";
import { TAP_DEVICE, spawnTap } from "./tap.mjs";

const log = makeLogger("audio");

let currentArt = null; // { buffer, contentType }
let captureDeviceName = null; // CoreAudio device name (sox) or TAP_DEVICE, set by roon.mjs
let tapAllApps = false; // process tap: every app instead of just Apple Music
let control = null; // on/off switch, set by index.mjs
let onStream = () => {}; // called with the Gate of each stream Roon opens
let onTapEvent = () => {}; // process tap events, handled by roon.mjs
let activeProcs = new Set(); // { sox, ff } pairs
let lastCaptureRate = null; // parsed from ffmpeg for bit-perfect verification

export function setCaptureDevice(name) {
  captureDeviceName = name;
}
export function setTapOptions({ allApps, onEvent }) {
  if (allApps !== undefined) tapAllApps = allApps;
  if (onEvent) onTapEvent = onEvent;
}
export function setControl(c) {
  control = c;
}
export function setStreamListener(fn) {
  onStream = fn;
}
export function getLastCaptureRate() {
  return lastCaptureRate;
}
export function setArtwork(buffer, contentType) {
  currentArt = buffer ? { buffer, contentType } : null;
}

// sox captures CoreAudio (gapless) -> WAV on stdout; ffmpeg encodes WAV ->
// FLAC (Ogg or raw) on stdout. We never resample, so the device's native rate
// flows straight through (bit-perfect). With TAP_DEVICE the process-tap helper
// takes sox's place and writes the same kind of WAV.
function spawnCapture(container) {
  if (!captureDeviceName) {
    throw new Error("capture device not configured");
  }
  const useTap = captureDeviceName === TAP_DEVICE;
  const sox = useTap
    ? spawnTap({ allApps: tapAllApps, onEvent: (e) => activeProcs.has(pair) && onTapEvent(e) })
    : spawn(
        cfg.sox,
        ["-q", "-t", "coreaudio", captureDeviceName, "-t", "wav", "-"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
  const ff = spawn(
    cfg.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "info", // parse "Audio: ... Hz" once for the bit-perfect rate log
      "-nostats", // no recurring progress lines (avoids stderr spam/jank)
      // Low-latency input: don't sit there probing/analyzing the WAV pipe before
      // emitting — start encoding ASAP to cut startup delay. (Not "-fflags
      // nobuffer": it throws the probed samples away, ~64 ms at every start.)
      "-probesize",
      "32768",
      "-analyzeduration",
      "0",
      "-i",
      "pipe:0",
      ...(container === "wav"
        ? ["-c:a", "pcm_s24le"]
        : ["-c:a", "flac", "-compression_level", "0", "-frame_size", "1024"]), // small frames: less delay, still lossless
      "-flush_packets",
      "1",
      "-f",
      container,
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  const gate = new Gate();
  const pair = { sox, ff, gate };
  activeProcs.add(pair);

  sox.stdout.pipe(gate).pipe(ff.stdin);
  // Swallow EPIPE when one side dies first.
  sox.stdout.on("error", () => {});
  ff.stdin.on("error", () => {});

  if (!useTap) {
    sox.stderr.on("data", (d) => {
      const s = d.toString().trim();
      if (s) log.debug("sox:", s);
    });
  }
  ff.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (!s) return;
    const m = s.match(/Audio:.*?(\d{4,6})\s*Hz/);
    if (m) {
      lastCaptureRate = Number(m[1]);
      log.info(`capture rate: ${lastCaptureRate} Hz (${captureDeviceName})`);
    }
    log.debug("ffmpeg:", s);
  });

  const killPair = () => {
    activeProcs.delete(pair);
    for (const p of [sox, ff]) {
      if (p && !p.killed) {
        try {
          p.kill("SIGKILL");
        } catch {}
      }
    }
  };
  sox.on("close", (code, sig) => {
    log.debug(`${useTap ? "tap" : "sox"} exited code=${code} sig=${sig}`);
    killPair();
  });
  ff.on("close", (code, sig) => {
    log.debug(`ffmpeg exited code=${code} sig=${sig}`);
    killPair();
  });
  sox.on("error", (e) => log.error("capture spawn error:", e.message));
  ff.on("error", (e) => log.error("ffmpeg spawn error:", e.message));

  return pair;
}

function handleStream(req, res, container) {
  const headers = {
    "Content-Type": CONTENT_TYPES[container],
    "Cache-Control": "no-cache, no-store",
    Connection: "close",
    // WAV readers expect a length, so claim the most the format allows (hours).
    // Otherwise none: a chunked, endless stream.
    ...(container === "wav" && { "Content-Length": 0xffffffff }),
  };
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  let pair;
  try {
    pair = spawnCapture(container);
  } catch (e) {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end(`capture not ready: ${e.message}`);
    return;
  }
  res.writeHead(200, headers);
  log.info(`stream opened by ${req.socket.remoteAddress} (${captureDeviceName}, ${container})`);

  onStream(pair.gate);
  pair.ff.stdout.pipe(res);
  pair.ff.stdout.on("error", () => {});

  const cleanup = (why) => {
    activeProcs.delete(pair);
    for (const p of [pair.sox, pair.ff]) {
      if (p && !p.killed) {
        try {
          p.kill("SIGKILL");
        } catch {}
      }
    }
    log.info(`stream closed (${why})`);
  };
  res.on("close", () => cleanup("client closed"));
}

function handleArt(req, res) {
  log.debug(`/art requested by ${req.socket.remoteAddress} (have art: ${!!currentArt})`);
  if (!currentArt) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("no artwork");
    return;
  }
  res.writeHead(200, {
    "Content-Type": currentArt.contentType,
    "Cache-Control": "no-cache",
  });
  res.end(currentArt.buffer);
}

export function startAudioServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const container = url.pathname.match(/\/stream\.(\w+)$/)?.[1];
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    } else if (url.pathname === "/control") {
      handleControl(req, res, url, control).catch((e) => {
        log.error("control:", e.message);
        res.destroy();
      });
    } else if (!url.pathname.startsWith(`/${accessKey}/`)) {
      log.warn(`refused ${req.method} from ${req.socket.remoteAddress}: missing or old access key`);
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
    } else if (container in CONTENT_TYPES) {
      handleStream(req, res, container);
    } else if (url.pathname === `/${accessKey}/art`) {
      handleArt(req, res);
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });

  server.on("connection", (c) => log.debug(`connection from ${c.remoteAddress}`));

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(cfg.port, cfg.bindHost, () => {
      log.info(`HTTP server on ${cfg.bindHost}:${cfg.port}`);
      resolve(server);
    });
  });
}

export function killAllCaptures() {
  for (const pair of activeProcs) {
    for (const p of [pair.sox, pair.ff]) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
  }
  activeProcs.clear();
}

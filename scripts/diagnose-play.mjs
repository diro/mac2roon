#!/usr/bin/env node
// Which streams will this Roon Core play? Hands it one source at a time through
// the audio-input API and reports whether the Core connected and what it said.
// No capture is involved: local sources are a quiet test tone.
import { spawn } from "node:child_process";
import http from "node:http";
import RoonApi from "node-roon-api";
import RoonApiAudioInput from "node-roon-api-audioinput";
import RoonApiTransport from "node-roon-api-transport";
import { cfg, CONTENT_TYPES } from "../src/config.mjs";
import { sleep } from "../src/util.mjs";

const RADIO = "http://ice1.somafm.com/groovesalad-128-mp3";
const SECONDS = 8;
const TESTS = [
  { name: "public internet radio", url: RADIO, length: false },
  { name: "Mac: live Ogg FLAC (as mac2roon 2.0 sent it)", path: "live.ogg" },
  { name: "Mac: live Ogg FLAC, no track length", path: "live.ogg", length: false },
  { name: "Mac: live Ogg FLAC, no transport controls", path: "live.ogg", length: false, controls: false },
  { name: "Mac: live FLAC", path: "live.flac", length: false },
  { name: "Mac: 20 s WAV file", path: "file.wav", type: "track" },
  { name: "Mac: live FLAC as a track", path: "live.flac", type: "track", length: false },
  { name: "Mac: live WAV as a track", path: "live.wav", type: "track", length: false },
  { name: "Mac: live Ogg FLAC as a track", path: "live.ogg", type: "track", length: false },
];

let requests = [];
const TONE = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100,volume=0.03", "-ac", "2"];
const server = http.createServer((req, res) => {
  const file = req.url.slice(1);
  requests.push(`${req.method} ${req.url} from ${req.socket.remoteAddress} (${req.headers["user-agent"] || "no user agent"})`);
  if (file === "file.wav") {
    const size = 44 + 44100 * 4 * 20;
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": size });
    const b = Buffer.alloc(size);
    b.write("RIFF", 0); b.writeUInt32LE(size - 8, 4); b.write("WAVEfmt ", 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(44100, 24);
    b.writeUInt32LE(176400, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write("data", 36);
    b.writeUInt32LE(size - 44, 40);
    for (let i = 0; i < (size - 44) / 4; i++) {
      const v = Math.round(900 * Math.sin((i * 2 * Math.PI * 440) / 44100));
      b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v, 46 + i * 4);
    }
    return res.end(req.method === "HEAD" ? undefined : b);
  }
  const format = file.split(".").pop();
  if (!(format in CONTENT_TYPES)) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": CONTENT_TYPES[format], ...(format === "wav" && { "Content-Length": 0xffffffff }) });
  if (req.method === "HEAD") return res.end();
  const ff = spawn(cfg.ffmpeg, ["-v", "error", "-re", ...TONE, "-c:a", format === "wav" ? "pcm_s16le" : "flac", "-flush_packets", "1", "-f", format, "pipe:1"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  ff.on("error", () => res.end());
  ff.stdout.pipe(res);
  res.on("close", () => ff.kill("SIGKILL"));
});
server.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${cfg.port} is in use: stop mac2roon first (Ctrl+C).` : e.message);
  process.exit(1);
});
await new Promise((r) => server.listen(cfg.port, "0.0.0.0", r));

async function run(core, zone_id, t) {
  const input = core.services.RoonApiAudioInput;
  const url = t.url || `http://${cfg.advertiseHost}:${cfg.port}/${t.path}`;
  const said = [];
  const t0 = Date.now();
  const note = (who, m, b) => {
    const name = m?.name ?? m ?? "(connection lost)";
    if (name === "Time" && said.some((s) => s.includes("Time"))) return;
    said.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${who}:${name}${b && name !== "Time" && name !== "SessionBegan" ? " " + JSON.stringify(b) : ""}`);
  };
  requests = [];
  const session = input.begin_session({ zone_id, display_name: "mac2roon test", icon_url: cfg.brandIcon }, (name, body) => {
    note("session", name, body);
    if (name !== "SessionBegan") return;
    const { session_id } = body;
    if (t.controls !== false)
      input.update_transport_controls({ session_id, controls: { is_previous_allowed: true, is_next_allowed: true } }, () => {});
    const line = { line1: "mac2roon test", line2: t.name };
    const info = { is_seek_allowed: false, is_pause_allowed: true, one_line: line, two_line: line, three_line: { ...line, line3: "" } };
    if (t.length !== false) info.length = 20;
    input.play(
      { session_id, type: t.type || "channel", slot: "play", media_url: url, track_id: `test-${session_id}`, info },
      (m, b) => note("play", m, b)
    );
  });
  await sleep(SECONDS * 1000);
  session.end_session(() => {});
  await sleep(1500);
  const played = said.some((s) => s.includes("Time") || s.includes("play:Playing"));
  console.log(`\n${played ? "PLAYED" : "FAILED"}  ${t.name}\n   ${url}`);
  if (!t.url) console.log(`   Core connected: ${requests.length ? requests.join(" | ") : "NO"}`);
  console.log(`   Roon said: ${said.join(", ")}`);
  return { ...t, played, connected: requests.length > 0 };
}

let started = false;
const roon = new RoonApi({
  ...cfg.extension,
  log_level: "none",
  force_server: true,
  core_paired: (core) => {
    if (started) return;
    started = true;
    console.log(`Roon Core: ${core.display_name} ${core.display_version} at ${core.moo?.transport?.host ?? "?"}; this Mac: ${cfg.advertiseHost}`);
    const output = roon.load_config("settings")?.output?.output_id;
    core.services.RoonApiTransport.get_zones(async (err, body) => {
      const zone = body?.zones?.find((z) => z.outputs.some((o) => o.output_id === output));
      if (!zone) {
        console.log("No zone chosen. Pick one in Roon → Settings → Extensions first.");
        process.exit(1);
      }
      console.log(`Zone: ${zone.display_name}. About a minute; you may hear radio and a quiet tone.`);
      const results = [];
      for (const t of TESTS) results.push(await run(core, zone.zone_id, t));
      const [radio, ...local] = results;
      console.log("\n=> " + (
        local.some((r) => r.played) ? `Works: ${local.filter((r) => r.played).map((r) => r.name).join("; ")}`
        : local.some((r) => r.connected) ? "The Core reaches this Mac but rejects the streams."
        : radio.played ? "Roon plays the radio but never connects to this Mac: the NAS cannot reach it."
        : "Roon plays nothing sent through the audio-input API, not even the radio."));
      process.exit(0);
    });
  },
  core_unpaired: () => {},
});
roon.init_services({ required_services: [RoonApiAudioInput, RoonApiTransport] });
roon.start_discovery();
setTimeout(() => {
  if (!started) {
    console.log("No paired Roon Core found in 20 s.");
    process.exit(1);
  }
}, 20000);

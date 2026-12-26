import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FRAMES, sample } from "./signal.mjs";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
process.env.TAP_HELPER = here("./fake-tap.mjs");
process.env.PORT = "47471";
process.env.LOG_LEVEL = "error";

const { TAP_DEVICE } = await import("../src/tap.mjs");
const { parseDevices, pickDefault } = await import("../src/devices.mjs");
const server = await import("../src/audio-server.mjs");
const { streamUrl } = await import("../src/config.mjs");
const has = (cmd) => !spawnSync(cmd, ["-version"]).error;

test("native core: conversion, grid detection, ring buffer", { skip: !has("cc") && "no C compiler" }, () => {
  const bin = path.join(mkdtempSync(path.join(os.tmpdir(), "m2r-")), "tapcore");
  execFileSync("cc", ["-O2", "-Wall", "-o", bin, here("./tapcore.test.c"), "-lm", "-lpthread"]);
  assert.equal(execFileSync(bin, { encoding: "utf8" }).trim(), "ok");
});

test("device names, with and without ffmpeg's uid suffix", () => {
  const list = (names) =>
    ["AVFoundation video devices:", "[0] FaceTime HD Camera", "AVFoundation audio devices:", ...names]
      .map((l) => `[AVFoundation indev @ 0x1] ${l}`)
      .join("\n");
  const want = [{ index: 1, name: "BlackHole 2ch" }];
  assert.deepEqual(parseDevices(list(["[1] BlackHole 2ch"])), want);
  assert.deepEqual(parseDevices(list(["[1] BlackHole 2ch  [uid:BlackHole2ch_UID]"])), want);
});

test("default device is never a microphone", () => {
  const mic = { name: "MacBook Pro Microphone" };
  assert.equal(pickDefault([mic]), undefined);
  assert.equal(pickDefault([mic, { name: TAP_DEVICE }]), TAP_DEVICE);
  assert.equal(pickDefault([mic, { name: TAP_DEVICE }, { name: "BlackHole 2ch" }]), "BlackHole 2ch");
});

for (const container of ["flac", "wav", "ogg"])
test(`tap -> ${container} -> HTTP is bit-exact at 24/96`, { skip: !has("ffmpeg") && "no ffmpeg" }, async () => {
  const events = [];
  server.setTapOptions({ allApps: true, onEvent: (e) => events.push(e) });
  server.setCaptureDevice(TAP_DEVICE);
  const http = await server.startAudioServer();
  try {
    assert.equal((await fetch("http://127.0.0.1:47471/stream.ogg", { headers: { connection: "close" } })).status, 403); // no key, no audio
    const res = await fetch(streamUrl(container).replace(/\/\/[^:]+/, "//127.0.0.1"));
    const chunks = [];
    try {
      for await (const c of res.body) chunks.push(c);
    } catch {} // the WAV promises more bytes than the fake helper ever sends
    const flac = Buffer.concat(chunks);
    const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "s24le", "-c:a", "pcm_s24le", "pipe:1"], {
      input: flac,
      maxBuffer: 1 << 26,
    });
    assert.ok(pcm.length >= FRAMES * 6);
    for (let i = 0; i < FRAMES * 2; i++)
      if (pcm.readIntLE(i * 3, 3) !== sample(i)) assert.fail(`sample ${i} differs`);
    assert.deepEqual(events.map((e) => e.event), ["started", "audio"]);
    assert.deepEqual(events[0].args, ["--all"]);
  } finally {
    http.close();
    http.closeAllConnections(); // the next test reuses the port
  }
});

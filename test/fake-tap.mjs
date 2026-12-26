#!/usr/bin/env node
// Stand-in for mac2roon-tap: same events and WAV format, deterministic samples.
import { FRAMES, sample } from "./signal.mjs";
const ev = (o) => process.stderr.write(JSON.stringify(o) + "\n");
const h = Buffer.alloc(44);
h.write("RIFF", 0); h.writeUInt32LE(0xffffffff, 4); h.write("WAVEfmt ", 8);
h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
h.writeUInt32LE(96000, 24); h.writeUInt32LE(96000 * 6, 28); h.writeUInt16LE(6, 32);
h.writeUInt16LE(24, 34); h.write("data", 36); h.writeUInt32LE(0xffffffff, 40);
ev({ event: "started", rate: 96000, channels: 2, args: process.argv.slice(2) });
process.stdout.write(h);
const pcm = Buffer.alloc(FRAMES * 6);
for (let i = 0; i < FRAMES * 2; i++) pcm.writeIntLE(sample(i), i * 3, 3);
ev({ event: "audio" });
process.stdout.write(pcm);
// Like the real helper, keep the stream open: silence, long enough that the encoder has flushed every page of the signal.
process.stdout.write(Buffer.alloc(FRAMES * 6 * 3));
setTimeout(() => {}, 2000);

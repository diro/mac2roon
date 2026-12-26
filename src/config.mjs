// Static (env-driven) configuration. Runtime/user-facing settings (zone,
// capture device, stream mode, artwork) live in Roon's Settings UI and are
// persisted by node-roon-api into ./config.json — see roon.mjs.
import { randomBytes } from "node:crypto";
import { lanAddress } from "./util.mjs";

// Random per run and only told to Roon, so others on the LAN can't listen in.
// It is part of the path because Roon may not send a query string back.
export const accessKey = randomBytes(12).toString("hex");

function int(name, def) {
  const v = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) ? v : def;
}

export const cfg = {
  // HTTP server that exposes the live FLAC stream + per-track artwork to Roon.
  port: int("PORT", 4747),
  bindHost: process.env.BIND_HOST || "0.0.0.0",
  // What we put in the URL we hand to Roon. Looked up each time: at login the
  // network may not be up yet, and a laptop changes networks.
  get advertiseHost() {
    return lanAddress();
  },

  // Capture / encode. Capture uses sox (CoreAudio) because ffmpeg's
  // avfoundation audio input drops ~10-13% of samples (constant crackle).
  // sox captures gaplessly; ffmpeg only encodes.
  sox: process.env.SOX || "sox",
  ffmpeg: process.env.FFMPEG || "ffmpeg",
  // How the stream is offered to Roon, best first; roon.mjs moves on when the Core
  // doesn't play one. All are lossless. Roon 2.76 ends a "channel" (radio) on a LAN
  // address at once without connecting, but plays the same address as a "track".
  // CONTAINER=flac|wav|ogg restricts the list.
  formats: [
    { type: "track", container: "wav" }, // Roon buffers 2-3 s of this, but 6 s of FLAC
    { type: "track", container: "flac" },
    { type: "track", container: "ogg" },
    { type: "channel", container: "ogg" },
    { type: "channel", container: "flac" },
  ].filter((f) => !process.env.CONTAINER || f.container === process.env.CONTAINER.toLowerCase()),
  // NOTE on sample rate / bit-perfect: avfoundation captures at the device's
  // *native* rate and we deliberately do NOT resample. So bit-perfect is
  // controlled at the DEVICE: set BlackHole's rate in Audio MIDI Setup (or
  // drive it per-track with LosslessSwitcher) to match the Apple Music track.
  // The live capture rate is logged whenever Roon opens the stream.
  //
  // Channels: native by default (a 2ch loopback device streams stereo). Set
  // FORCE_CHANNELS=2 only if your device presents an odd channel layout.
  forceChannels: process.env.FORCE_CHANNELS ? int("FORCE_CHANNELS", 2) : null,

  // Metadata poll interval against Music.app (ms). Lower = faster start when you
  // press play (Follow mode) and faster now-playing updates, at a little more
  // osascript overhead.
  // Experimental: how many seconds behind Apple Music Roon may play. 0 leaves it to
  // Roon, which is stable (2-3 s with WAV). At 0.7 a Roon 2.76 Core ended the
  // stream after about 30 s, twice.
  latency: Number(process.env.LATENCY) || 0,

  pollMs: int("POLL_MS", 700),

  // iTunes Search API storefront for the artwork fallback. Match your Apple
  // Music region so localized artist/album names resolve (e.g. TW, US, JP).
  itunesCountry: process.env.ITUNES_COUNTRY || "US",

  // Branding shown in Roon's now-playing bottom bar for this source.
  brandName: process.env.BRAND_NAME || "Mac · Apple Music",
  brandIcon:
    process.env.BRAND_ICON || "https://help.roonlabs.com/favicon.ico",

  // Roon extension identity.
  extension: {
    extension_id: process.env.EXTENSION_ID || "com.diro.mac2roon",
    display_name: process.env.DISPLAY_NAME || "Mac → Roon (Apple Music Bridge)",
    display_version: "2.1.0",
    publisher: process.env.PUBLISHER || "diro",
    email: process.env.EMAIL || "diro@users.noreply.github.com",
    website:
      process.env.WEBSITE || "https://github.com/diro/mac2roon",
  },
};

export function streamUrl(container) {
  return `http://${cfg.advertiseHost}:${cfg.port}/${accessKey}/stream.${container}`;
}

export function artUrl(token) {
  return `http://${cfg.advertiseHost}:${cfg.port}/${accessKey}/art?v=${token}`;
}

export const CONTENT_TYPES = { flac: "audio/flac", ogg: "application/ogg", wav: "audio/wav" };

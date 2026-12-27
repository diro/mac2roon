// Roon extension wiring: discovery/pairing, Settings UI (zone + capture device +
// stream mode + artwork), status, the audioinput session, the Music.app metadata
// poller, and inbound transport-button mapping.
import RoonApi from "node-roon-api";
import RoonApiSettings from "node-roon-api-settings";
import RoonApiStatus from "node-roon-api-status";
import RoonApiTransport from "node-roon-api-transport";
import RoonApiAudioInput from "node-roon-api-audioinput";

import { cfg, streamUrl, artUrl } from "./config.mjs";
import { makeLogger, sleep } from "./util.mjs";
import { listAudioDevices, pickDefault, getDeviceRate } from "./devices.mjs";
import {
  setCaptureDevice,
  setTapOptions,
  setStreamListener,
  setArtwork,
  killAllCaptures,
} from "./audio-server.mjs";
import { TAP_DEVICE } from "./tap.mjs";
import { Latency } from "./latency.mjs";
import {
  getNowPlaying,
  getArtwork,
  contentTypeFor,
  lookupArtworkUrl,
  music,
} from "./music.mjs";

const log = makeLogger("roon");

const V = {
  roon: null,
  core: null,
  zones: null,
  currentZone: null, // resolved zone object
  session: null, // { session_id, end_session() }
  sessionId: null,
  streaming: false,
  resyncing: null, // identity of the resync under way
  onPlaying: null, // called once when Roon plays the new stream
  enabled: true, // the switch in the Mac's menu bar
  statusText: "",
  statusError: false,
  starting: false, // re-entrancy guard: begin_session is async; poll fires every pollMs
  playGen: 0, // generation counter so a superseded play()'s callbacks go stale
  streamRate: null, // device rate the current stream opened at (for bit-perfect rate-follow)
  checkingRate: false, // guard against overlapping system_profiler calls
  roonPaused: false, // we paused Music because Roon paused; resume on Playing
  lastTrackId: null,
  lastMusicState: null, // 'playing' | 'paused' | 'stopped' | null(not running)
  restartCount: 0,
  restartTimer: null,
  stableTimer: null, // clears restartCount once a stream has lasted
  format: 0, // index into cfg.formats
  formatProven: false, // that format has played for a while on this Core
  playTimer: null, // no "Playing" from Roon in time
  position: undefined, // from the last Time message; null if it had none
  lastSkip: 0, // when next/previous was last handled
  buttons: "", // last logged state of Roon's buttons
  tapWaiting: false, // the tap is waiting for the user to allow recording
  gaveUpOn: undefined, // track id playing when restarts ran out
  sessionGen: 0, // like playGen, for begin_session callbacks
  userStopped: false, // Stop pressed in Roon: stay off until Music is played again
  idleSinceStop: false, // Music has been seen not playing since that Stop
  readFails: 0, // consecutive failures reading Music.app
  devices: [],
};

const READ_FAILS_MAX = 5;
const PLAY_TIMEOUT = 15000;
const EXCESS_ON_SKIP = 1.5; // s of built-up delay worth a new stream when a song is skipped
const EXCESS_ON_CHANGE = 4; // … and when one song simply follows another

let settings = {};
let svcStatus;
let svcAudioInput; // core.services.RoonApiAudioInput
let svcTransport; // core.services.RoonApiTransport

function status(text, isError = false) {
  V.statusText = text;
  V.statusError = isError;
  if (svcStatus) svcStatus.set_status(text, isError);
}

// The on/off switch (see control.mjs). Off, Apple Music plays on the Mac and the
// zone is left alone; Music itself keeps playing either way.
export const control = {
  state: () => ({
    enabled: V.enabled,
    streaming: V.streaming,
    paired: !!V.core,
    zone: V.currentZone?.display_name ?? null,
    status: V.statusText,
    behind: V.streaming ? latency.current() : null,
    error: V.statusError,
  }),
  async setEnabled(on) {
    if (on === V.enabled) return;
    V.enabled = on;
    V.roon.save_config("enabled", on);
    log.info(on ? "switched on" : "switched off: Apple Music plays on this Mac");
    clearTimeout(V.restartTimer);
    V.restartTimer = null;
    V.restartCount = 0;
    V.gaveUpOn = undefined;
    V.userStopped = false;
    if (!on && (V.streaming || V.starting)) await stopStreaming();
    evaluate().catch((e) => log.error("evaluate:", e.message)); // don't keep the menu waiting
  },
};

// ---- settings / zone -------------------------------------------------------

function makeLayout(s) {
  const deviceValues = V.devices.map((d) => ({
    title: d.name,
    value: d.name,
  }));
  if (!deviceValues.length)
    deviceValues.push({ title: "(no devices found — see README)", value: "" });

  return {
    values: s,
    layout: [
      { type: "zone", title: "Roon zone", setting: "output" },
      {
        type: "dropdown",
        title: "Capture device",
        subtitle:
          `"${TAP_DEVICE}" needs no extra driver. Otherwise pick BlackHole (or your loopback/aggregate device).`,
        setting: "device_name",
        values: deviceValues,
      },
      {
        type: "dropdown",
        title: "Stream mode",
        subtitle:
          "Follow = appear in Roon only while Apple Music plays. Always-on = stream all Mac audio continuously.",
        setting: "stream_mode",
        values: [
          { title: "Follow Apple Music", value: "follow" },
          { title: "Always on (all Mac audio)", value: "always" },
        ],
      },
      {
        type: "dropdown",
        title: "Per-track artwork",
        subtitle: "Roon does not currently show artwork for this kind of source. On also looks covers up in the iTunes Store.",
        setting: "artwork",
        values: [
          { title: "On", value: "on" },
          { title: "Off", value: "off" },
        ],
      },
    ],
    has_error: false,
  };
}

function applySettings(next) {
  const prevDevice = settings.device_name;
  const prevZone = settings.output?.output_id;
  const prevMode = settings.stream_mode;
  settings = next;

  if (settings.device_name) setCaptureDevice(settings.device_name);
  setTapOptions({ allApps: settings.stream_mode === "always" });

  // Saving settings is a request to try again.
  V.userStopped = false;
  V.gaveUpOn = undefined;
  V.restartCount = 0;

  resolveZone();

  const deviceChanged = prevDevice !== settings.device_name;
  const zoneChanged = prevZone !== settings.output?.output_id;
  const modeChanged = prevMode !== settings.stream_mode;

  // The tap captures different apps in each mode, so it has to be reopened.
  const tapModeChanged = modeChanged && settings.device_name === TAP_DEVICE;

  if ((deviceChanged || zoneChanged || tapModeChanged) && V.streaming) {
    log.info("Device/zone/mode changed — restarting stream");
    stopStreaming().then(() => evaluate());
  } else if (modeChanged) {
    evaluate();
  } else {
    evaluate();
  }
}

// Map the chosen output_id to a zone object (audioinput needs a zone_id).
function resolveZone() {
  const outId = settings.output?.output_id;
  V.currentZone = null;
  if (!V.zones || !outId) return;
  for (const zid of Object.keys(V.zones)) {
    const z = V.zones[zid];
    if (z.outputs?.some((o) => o.output_id === outId)) {
      V.currentZone = z;
      return;
    }
  }
}

// ---- audioinput session ----------------------------------------------------

function buildInfo(np) {
  const title = np?.title || cfg.brandName;
  const artist = np?.artist || "";
  const album = np?.album || "";
  const info = {
    is_seek_allowed: false, // live capture — seeking is meaningless
    is_pause_allowed: false, // a paused live stream can only fall behind
    one_line: { line1: artist ? `${title} — ${artist}` : title },
    two_line: { line1: title, line2: artist || album },
    three_line: { line1: title, line2: artist, line3: album },
  };
  // No length: this is one endless stream, and Roon could stop when it is up.
  return info;
}

// Attach artwork (image_url) to an info object. Two sources, in order:
//  1) Music.app's embedded artwork bytes, served via our /art proxy (exact;
//     available for downloaded/local tracks). cacheToken = song id busts cache.
//  2) iTunes Search API cover URL (public https; works for streaming tracks
//     where Music.app exposes no bytes). Roon fetches it directly.
async function withArtwork(info, np) {
  if (settings.artwork !== "on") return info;
  const cacheToken = np?.trackId || String(Date.now());
  try {
    const art = await getArtwork();
    if (art) {
      setArtwork(art.buffer, contentTypeFor(art.ext));
      info.image_url = artUrl(cacheToken);
      return info;
    }
  } catch (e) {
    log.debug("artwork (local) error:", e.message);
  }
  try {
    const url = await lookupArtworkUrl(np, cfg.itunesCountry);
    if (url) {
      info.image_url = url;
      return info;
    }
  } catch (e) {
    log.debug("artwork (itunes) error:", e.message);
  }
  setArtwork(null);
  return info;
}

// Start playback ONCE per session with a CONSTANT track_id. The
// media_url is a single continuous capture, so we never re-play on track change
// (that tears the stream down and crackles). Metadata changes go through
// update_track_info() against this same track_id.
async function startPlay(np) {
  if (!V.sessionId) return;
  V.channelTrackId = `m2r-${V.sessionId}`; // stable for the whole session
  const info = buildInfo(np); // no artwork yet: looking it up would delay the audio
  V.lastTrackId = np?.trackId || null;
  const gen = ++V.playGen;
  const format = cfg.formats[V.format];
  log.info(`offering Roon a ${format.type}: ${streamUrl(format.container)}`);
  const checkPlaying = () => {
    if (gen !== V.playGen) return;
    if (V.tapWaiting) V.playTimer = setTimeout(checkPlaying, PLAY_TIMEOUT);
    else streamFailed("no playback");
  };
  clearTimeout(V.playTimer);
  V.playTimer = setTimeout(checkPlaying, PLAY_TIMEOUT);
  svcAudioInput.play(
    {
      session_id: V.sessionId,
      type: format.type,
      slot: "play",
      media_url: streamUrl(format.container),
      track_id: V.channelTrackId,
      info,
    },
    (m, b) => onPlayMessage(m, b, gen)
  );
  if (settings.artwork === "on") await updateNowPlaying(np);
}

// Update now-playing metadata mid-stream WITHOUT touching the audio, using the
// SAME constant track_id play() established (a new id returns TrackNotFound).
async function updateNowPlaying(np) {
  if (!V.sessionId || !V.channelTrackId) return;
  const info = await withArtwork(buildInfo(np), np);
  svcAudioInput.update_track_info(
    { session_id: V.sessionId, track_id: V.channelTrackId, info },
    (m, b) => {
      const name = m?.name ?? m;
      if (name === "TrackNotFound" || name === "InvalidRequest" || name === "Error")
        log.warn(`update_track_info ${name}:`, JSON.stringify(b || ""));
      else log.debug("update_track_info reply:", name);
    }
  );
}

async function startStreaming() {
  // Guard re-entrancy: V.streaming only flips true inside the async
  // SessionBegan callback, so without V.starting a poll tick could fire a
  // second begin_session in the gap.
  if (!V.enabled || V.streaming || V.starting) return; // may have changed while Music was read
  if (V.restartTimer) return; // a retry is scheduled; a poll already under way must not jump it
  if (!V.core || !V.currentZone) {
    status("Please configure zone & device", true);
    return;
  }
  if (!settings.device_name) {
    status("No capture device selected", true);
    return;
  }
  status("Preparing…");
  V.starting = true;
  const attempt = V.sessionGen;
  // Safety: if the Core never calls back, don't wedge the guard forever.
  const startGuard = setTimeout(() => {
    if (V.starting) {
      log.warn("begin_session timed out without reply — clearing start guard");
      V.starting = false;
    }
  }, 10000);
  const np = await getNowPlaying().catch(() => null);
  // Record the device rate this stream opens at, so the rate-watcher can detect
  // a LosslessSwitcher rate change and restart for bit-perfect.
  V.streamRate = await getDeviceRate(settings.device_name).catch(() => null);

  if (attempt !== V.sessionGen) return clearTimeout(startGuard); // stopped meanwhile
  const sessionGen = ++V.sessionGen;
  V.session = svcAudioInput.begin_session(
    {
      zone_id: V.currentZone.zone_id,
      display_name: cfg.brandName,
      icon_url: cfg.brandIcon,
    },
    (msg, body) => {
      if (sessionGen !== V.sessionGen) return; // about a session we already replaced
      clearTimeout(startGuard);
      V.starting = false;
      if (msg === "SessionBegan") {
        V.sessionId = body.session_id;
        V.streaming = true;
        enableSkipButtons();

        // Start the continuous stream once; track changes use update_track_info.
        startPlay(np);
      } else if (msg === "ZoneNotFound" || msg === "ZoneLost") {
        status("Zone unavailable", true);
        V.streaming = false;
      } else if (msg === "SessionEnded") {
        V.streaming = false;
        V.sessionId = null;
        status("Ready");
      } else {
        onButton("session", msg, body);
      }
    }
  );
}

function enableSkipButtons() {
  svcAudioInput.update_transport_controls(
    {
      session_id: V.sessionId,
      controls: { is_previous_allowed: true, is_next_allowed: true },
    },
    (m, b) => {
      const name = m?.name ?? m;
      if (name !== "Success") log.warn(`Roon refused the skip buttons: ${name}`, JSON.stringify(b ?? ""));
    }
  );
}

// Seconds, from a message whose field name Roon doesn't document
// (seek_position, position, position_ms, …).
function positionOf(body) {
  for (const [key, value] of Object.entries(body ?? {})) {
    if (/pos|seek|time/i.test(key) && Number.isFinite(value)) return /ms$/i.test(key) ? value / 1000 : value;
  }
  return null;
}

const latency = new Latency({
  target: cfg.latency,
  music,
  // Only Apple Music can be held back, and only if it is what's playing.
  enabled: () => settings.stream_mode !== "always" && V.lastMusicState === "playing",
  mayPlay: () => !V.userStopped && !V.roonPaused,
  onTarget: (seconds) => V.roon.save_config("latency", seconds),
});
setStreamListener((gate) => {
  latency.reset(gate);
  latency.prepare().catch((e) => log.error("latency setup:", e.message));
});

// Next/previous pressed in Roon or on the player. Roon doesn't document the
// message, nor whether it belongs to the session or to play(), so accept both and
// log what we don't recognise.
async function onButton(from, message, body) {
  const name = message?.name ?? message;
  const text = `${name} ${JSON.stringify(body ?? "")}`;
  const button = /next|forward/i.test(text) ? "next" : /prev|back/i.test(text) ? "previous" : null;
  if (!button) {
    log.warn(`unknown ${from} message from Roon: ${text}`);
    return;
  }
  if (Date.now() - V.lastSkip < 300) return; // the same press, reported twice
  V.lastSkip = Date.now();
  log.info(`${button} pressed (${from} message: ${text})`);
  await music[button]();
  if (latency.excess() > EXCESS_ON_SKIP && canResync()) return resync("skipped", false);
  await evaluate(); // show the new title without waiting for the next poll
}

const canResync = () =>
  !V.resyncing && V.streaming && !V.roonPaused && V.enabled && settings.stream_mode !== "always";

// Get rid of built-up delay with a new stream. Music waits meanwhile, so nothing of
// the song is lost. With playOut, Roon first finishes the previous song.
async function resync(why, playOut) {
  const token = (V.resyncing = {});
  const session = V.sessionGen;
  const behind = latency.current();
  log.info(`${why}: starting a new stream, because Roon has fallen ${behind.toFixed(1)} s behind`);
  try {
    if (!(await music.pause())) return;
    if (playOut) {
      const wait = behind - (await music.position());
      const until = Date.now() + Math.min(Math.max(wait, 0), 120) * 1000;
      while (Date.now() < until && V.sessionGen === session && V.enabled && !V.roonPaused) await sleep(50);
    }
    if (V.sessionGen === session && V.enabled && !V.roonPaused) {
      await stopStreaming();
      const playing = new Promise((resolve) => (V.onPlaying = resolve));
      await startStreaming();
      await Promise.race([playing, sleep(8000)]);
    }
  } finally {
    V.onPlaying = null;
    if (V.resyncing === token) V.resyncing = null;
    if (!V.userStopped && !V.roonPaused) await music.resume();
  }
}

// Say so when Roon changes which buttons it offers while we play.
function logButtons() {
  const z = V.currentZone && V.zones?.[V.currentZone.zone_id];
  if (!z || !V.streaming) return;
  const now = `next=${z.is_next_allowed} previous=${z.is_previous_allowed} pause=${z.is_pause_allowed}`;
  if (now === V.buttons) return;
  V.buttons = now;
  log.info(`buttons Roon offers: ${now}`);
}

function onPlayMessage(m, b, gen) {
  const name = m?.name ?? m; // be tolerant of shape
  // Ignore terminal/transport actions from a superseded play() (a previous
  // track on the same continuous stream). Stale Time/Ended must not act.
  const stale = gen != null && gen !== V.playGen;
  switch (name) {
    case "Unpaused": // how Roon reports a resume; "Playing" is not always sent
    case "Playing":
      if (stale) break;
      clearTimeout(V.playTimer);
      clearTimeout(V.stableTimer);
      V.stableTimer = setTimeout(streamStable, 30000);
      enableSkipButtons(); // again: starting a track may have reset them
      status("Playing…");
      log.debug("Roon: Playing");
      latency.started();
      V.onPlaying?.();
      if (V.roonPaused) {
        V.roonPaused = false;
        latency.paused(false);
        music.play();
      }
      break;
    case "Time":
      if (stale) break;
      V.position = positionOf(b);
      if (V.position !== null) latency.position(V.position);
      else log.debug("Time without a position, using the zone's:", JSON.stringify(b));
      break;
    case "Paused":
      if (stale) break;
      // Roon paused our source. Pause Music.app too so they stay in sync.
      V.roonPaused = true;
      latency.paused(true);
      status("Paused");
      music.pause();
      break;
    case "StoppedUser":
      if (stale) break;
      V.userStopped = true;
      V.idleSinceStop = false;
      music.pause();
      stopStreaming();
      break;
    case "EndedNaturally":
    case "MediaError":
      if (stale) break; // a replaced track ending is expected, not an error
      streamFailed(name, b);
      break;
    case "ZoneNotFound":
    case "ZoneLost":
      status("Zone unavailable", true);
      V.streaming = false;
      break;
    case "Cleared":
      break; // track/queue cleared — informational
    default:
      if (name && !stale) onButton("play", name, b);
      break;
  }
}

function streamStable() {
  V.restartCount = 0;
  if (V.formatProven) return;
  V.formatProven = true;
  const { type, container } = cfg.formats[V.format];
  log.info(`this Roon Core plays ${container} as a ${type}; remembering that`);
  V.roon.save_config("stream_format", { type, container, v: 2 });
}

// The stream ended by itself or never began. Until some format has proven itself,
// try the next one straight away; after that it is an ordinary error.
function streamFailed(why, body) {
  log.warn(`Stream ended (${why}).`, body ? JSON.stringify(body) : "");
  if (!V.formatProven) {
    V.format = (V.format + 1) % cfg.formats.length;
    if (V.format !== 0) {
      stopStreaming();
      evaluate(true);
      return;
    }
  }
  scheduleRestart();
}

function scheduleRestart() {
  stopStreaming(); // the media ended but the session may still be open
  if (V.restartTimer) return;
  if (V.restartCount >= 5) {
    log.error("Too many stream restarts — giving up until next track/playback.");
    status("Stream error — check logs", true);
    V.gaveUpOn = V.lastTrackId ?? "";
    V.formatProven = false; // e.g. after a Roon update: look for one that works
    return;
  }
  const delay = Math.min(1000 * 2 ** V.restartCount, 15000);
  V.restartCount++;
  log.info(`Restarting stream in ${delay}ms (attempt ${V.restartCount})`);
  V.restartTimer = setTimeout(() => {
    V.restartTimer = null;
    evaluate(true);
  }, delay);
}

async function stopStreaming() {
  latency.reset(null);
  V.roonPaused = false;
  V.playGen++; // late messages about this session must not trigger a restart
  V.sessionGen++;
  V.starting = false;
  clearTimeout(V.playTimer);
  clearTimeout(V.stableTimer);
  if (V.session) {
    try {
      V.session.end_session(() => {});
    } catch (e) {
      log.debug("end_session error:", e.message);
    }
  }
  V.session = null;
  V.sessionId = null;
  V.streaming = false;
  V.roonPaused = false;
  V.streamRate = null;
  killAllCaptures();
  status("Ready");
}

// Bit-perfect rate-follow: if LosslessSwitcher changed BlackHole's rate (a
// CD↔hi-res boundary), the continuous FLAC stream — fixed at the old rate —
// must be restarted so sox re-opens at the new native rate. Same-rate track
// changes never hit this (they stay gapless via update_track_info).
async function checkRate() {
  if (!V.streaming || V.starting || V.checkingRate || !settings.device_name) return;
  if (V.streamRate == null) return;
  V.checkingRate = true;
  try {
    const r = await getDeviceRate(settings.device_name);
    if (r && r !== V.streamRate) {
      log.info(`device rate ${V.streamRate} -> ${r} Hz; restarting stream (bit-perfect)`);
      await stopStreaming();
      await evaluate(true); // re-open sox at the new rate
    }
  } catch (e) {
    log.debug("checkRate error:", e.message);
  } finally {
    V.checkingRate = false;
  }
}

// Events from the process-tap helper (see native/mac2roon-tap.m).
async function handleTapEvent(e) {
  V.tapWaiting = e.event === "authorizing";
  switch (e.event) {
    case "restart": // output device, sample rate or Music.app changed
      if (!V.streaming) return;
      log.info(`tap: ${e.reason} changed; restarting stream`);
      await stopStreaming();
      await evaluate(true);
      break;
    case "authorizing": // blocks here until a first-time prompt is answered
      status("Preparing… (if the Mac asks to record system audio, allow it)");
      break;
    case "no-audio":
      // A denied tap is indistinguishable from silence, so only complain when
      // Music says it is playing.
      if (V.streaming && V.lastMusicState === "playing") {
        log.warn("tap: only silence while Music is playing — System Audio Recording permission?");
        status("No sound captured. Allow mac2roon under System Audio Recording (Privacy & Security)", true);
      }
      break;
    case "audio":
      if (V.streaming) status("Playing…");
      break;
    case "error":
      status(`Capture error: ${e.message}`, true);
      break;
  }
}

// ---- main evaluation loop --------------------------------------------------
// Decides whether we should be streaming based on mode + Music.app state, and
// keeps now-playing fresh.
async function evaluate(force = false) {
  if (!V.core) {
    status("Ready to pair", true);
    return;
  }
  if (!V.currentZone) {
    status("Please configure zone", true);
    return;
  }
  if (!settings.device_name) {
    status("Select a capture device in Settings", true);
    return;
  }

  if (!V.enabled) {
    if (V.streaming) await stopStreaming();
    status("Off (switched off on the Mac)");
    return;
  }

  // Waiting to retry after a stream error: let the timer (force) do it.
  if (V.restartTimer && !force) return;

  const mode = settings.stream_mode || "follow";

  let np = null;
  try {
    np = await getNowPlaying();
    if (V.readFails >= READ_FAILS_MAX && !V.streaming) status("Ready");
    V.readFails = 0;
  } catch (e) {
    // One slow or failed read must not cut the music off.
    if (++V.readFails === READ_FAILS_MAX) {
      const why = e.denied
        ? "Allow mac2roon to control Music (Privacy & Security > Automation)"
        : "Cannot read Apple Music — check logs";
      log.warn(`${why}:`, String(e.stderr || e.message).trim());
      status(why, true);
    }
    if (V.streaming || mode !== "always") return;
  }
  const state = np?.state ?? null; // null => Music not running
  V.lastMusicState = state;

  if (V.userStopped) {
    if (state !== "playing") V.idleSinceStop = true;
    else if (V.idleSinceStop) V.userStopped = false;
    if (V.userStopped) return;
  }
  if (V.gaveUpOn !== undefined) {
    if (state === "playing" && np.trackId === V.gaveUpOn) return;
    V.gaveUpOn = undefined;
    V.restartCount = 0;
  }

  if (mode === "always") {
    if (!V.streaming) await startStreaming();
  } else {
    // follow Apple Music
    if (state === "playing") {
      if (!V.streaming) await startStreaming();
    } else if (state === "paused") {
      // keep the session (so resume is instant) but do nothing
    } else {
      // stopped or not running -> release the zone back to Roon
      if (V.streaming) await stopStreaming();
    }
  }

  // Track-change detection -> update metadata only (audio stream untouched).
  if (V.streaming && np && np.trackId && np.trackId !== V.lastTrackId) {
    V.lastTrackId = np.trackId; // set first to avoid a double-trigger next tick
    log.info(`track change -> ${np.title} — ${np.artist}`);
    await updateNowPlaying(np);
    if (state === "playing" && latency.excess() > EXCESS_ON_CHANGE && canResync()) {
      resync("next song", true).catch((e) => log.error("resync:", e.message));
      return;
    }
    // LosslessSwitcher switches BlackHole's rate shortly after a track starts;
    // check a beat later so a hi-res/CD boundary triggers a bit-perfect restart.
    setTimeout(() => checkRate(), 1300);
  }

  if (force && !V.streaming && (mode === "always" || state === "playing")) {
    await startStreaming();
  }
}

let pollTimer = null;
let tickCount = 0;
function startPolling() {
  if (pollTimer) return;
  const tick = async () => {
    try {
      await evaluate();
      // Backstop rate-watch (~every 3s) in case a rate change isn't tied to a
      // track-change event we saw.
      if (++tickCount % 4 === 0) await checkRate();
    } catch (e) {
      log.error("poll error:", e.message);
    }
    pollTimer = setTimeout(tick, cfg.pollMs);
  };
  tick();
}

// ---- init ------------------------------------------------------------------

export async function initRoon() {
  V.devices = await listAudioDevices();
  const defaultDevice = pickDefault(V.devices);

  V.roon = new RoonApi({
    ...cfg.extension,
    log_level: process.env.LOG_LEVEL === "debug" ? "all" : "none",
    force_server: true,

    core_paired: (core) => {
      log.info("Paired with Roon Core:", core.display_name || core.core_id);
      V.core = core;
      svcAudioInput = core.services.RoonApiAudioInput;
      svcTransport = core.services.RoonApiTransport;

      svcTransport.subscribe_zones((response, msg) => {
        if (response === "Subscribed") {
          V.zones = {};
          (msg.zones || []).forEach((z) => (V.zones[z.zone_id] = z));
        } else if (response === "Changed") {
          const seek = msg.zones_seek_changed?.find((z) => z.zone_id === V.currentZone?.zone_id);
          if (seek && V.streaming && V.position === null && Number.isFinite(seek.seek_position))
            latency.position(seek.seek_position);
          if (msg.zones_removed) msg.zones_removed.forEach((z) => delete V.zones[z.zone_id]);
          if (msg.zones_added) msg.zones_added.forEach((z) => (V.zones[z.zone_id] = z));
          if (msg.zones_changed) msg.zones_changed.forEach((z) => (V.zones[z.zone_id] = z));
        }
        resolveZone();
        logButtons();
      });

      resolveZone();
      startPolling();
      status("Ready");
    },

    core_unpaired: () => {
      log.warn("Unpaired from Roon Core");
      stopStreaming();
      V.core = null;
      V.zones = null;
      V.currentZone = null;
    },
  });

  // Load persisted settings (node-roon-api stores these in ./config.json).
  settings =
    V.roon.load_config("settings") || {
      output: undefined,
      device_name: defaultDevice || "",
      stream_mode: "follow",
      artwork: "off",
    };
  V.enabled = V.roon.load_config("enabled") !== false;
  const known = V.roon.load_config("stream_format");
  // FLAC may have been remembered when it was still tried first; give WAV a chance.
  const index = cfg.formats.findIndex((f) => f.type === known?.type && f.container === known?.container && known?.v === 2);
  if (index >= 0) {
    V.format = index;
    V.formatProven = true;
  }
  // A higher value learned earlier.
  const learned = V.roon.load_config("latency");
  if (cfg.latency && learned > cfg.latency) latency.target = learned;
  // Default/migrate the capture device to a detected one (e.g. BlackHole).
  if (!settings.device_name && defaultDevice) settings.device_name = defaultDevice;
  if (settings.device_name) setCaptureDevice(settings.device_name);
  setTapOptions({ allApps: settings.stream_mode === "always", onEvent: handleTapEvent });

  const svcSettings = new RoonApiSettings(V.roon, {
    get_settings: async (cb) => {
      V.devices = await listAudioDevices(); // may have changed since launch
      cb(makeLayout(settings));
    },
    save_settings: (req, isdryrun, s) => {
      const l = makeLayout(s.values);
      req.send_complete(l.has_error ? "NotValid" : "Success", { settings: l });
      if (!isdryrun && !l.has_error) {
        applySettings(l.values);
        V.roon.save_config("settings", settings);
      }
    },
  });

  svcStatus = new RoonApiStatus(V.roon);

  V.roon.init_services({
    provided_services: [svcSettings, svcStatus],
    required_services: [RoonApiAudioInput, RoonApiTransport],
  });

  status("Ready to pair", true);
  V.roon.start_discovery();
  log.info("Discovery started. Enable the extension in Roon → Settings → Extensions.");

  return V;
}

// Graceful shutdown.
export async function shutdownRoon() {
  if (pollTimer) clearTimeout(pollTimer);
  clearTimeout(V.restartTimer);
  await stopStreaming();
}

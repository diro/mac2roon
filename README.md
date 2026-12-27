# mac2roon

Play **Apple Music** from your Mac in a **Roon zone**, **losslessly**, with
now-playing details, next/previous from Roon, and Roon's own zone picker.

**No virtual audio driver needed.** On macOS 14.2 or later mac2roon captures Apple
Music directly with a Core Audio process tap. You keep your normal sound output,
notification sounds stay out of the stream, and the Mac mutes Music locally only
while Roon is playing it. (BlackHole is no longer required; it remains an option for
[older macOS versions](#older-macos-blackhole).)

Step-by-step guide: [English](INSTALL.md) · [繁體中文](INSTALL.zh-TW.md)

```
 Apple Music ──► process tap (native/mac2roon-tap) ──► ffmpeg (lossless WAV or FLAC, no resampling)
                                                              │
                                                HTTP  http://<mac-lan-ip>:4747/…/stream.wav
                                                              │  Roon pulls this
                                                              ▼
 Apple Music ──AppleScript──► mac2roon ──audio-input API──► Roon zone
 (title, artist, album,           ▲                             │
  play state, next/previous) ─────┴──────── buttons ────────────┘
```

mac2roon uses Roon's official **audio-input** extension API
(`com.roonlabs.audioinput:1`).

## Quick start

Needs macOS 14.2+, Node 20+, the Xcode Command Line Tools (`xcode-select --install`),
and a Roon Core on the same network.

```sh
brew install ffmpeg node
git clone https://github.com/diro/mac2roon.git && cd mac2roon
npm install
npm run build:tap      # builds the capture helper
npm run probe:tap      # play a song first; brings up the permission prompt: Allow
npm start              # allow it to control Music
```

Then in Roon → Settings → Extensions, enable **Mac → Roon (Apple Music Bridge)**,
open its **Settings**, pick your **zone** and set **Capture device** to **Apple Music
(direct tap)**. Play something in Apple Music.

### Run as a background service

```sh
ITUNES_COUNTRY=TW ./scripts/install-service.sh   # starts at login
tail -f /tmp/mac2roon.out /tmp/mac2roon.err
./scripts/uninstall-service.sh
```

The service runs from this folder, so don't move or delete it. After updating with
`git pull`, restart it: `launchctl kickstart -k gui/$(id -u)/com.diro.mac2roon`.
macOS may ask for the permissions again for the service.

### Switch between Roon and the Mac

```sh
npm run menu:install      # menu bar icon, also at login
npm run menu:uninstall
```

Click the icon to send Apple Music to Roon (speaker) or keep it on this Mac (laptop).
Music plays on either way, and the choice is remembered. Right-click for the state.

## What to expect

- **Lossless and gapless.** The stream runs on across songs; only the title changes.
- **Next and previous** work from Roon and from the player's own buttons (tested with
  a WiiM Ultra). Seeking does not: it is one endless live stream.
- **About 2–3 s behind Apple Music.** That is Roon's buffer. If hiccups make it grow,
  mac2roon starts a fresh stream when you skip a song, or between two songs; you then
  hear a short pause but miss nothing. The menu bar icon shows the current delay. Skipping songs also takes
  as long as Apple Music needs to load the next one.
- **Stop** in Roon ends the stream, and Roon goes back to its own queue. Press play in
  Apple Music to return.
- **Album art** is off by default. A user [reported](https://github.com/diro/mac2roon/issues/1)
  that Roon shows it for tracks; turn on *Per-track artwork* in the settings to try it.
- In *Follow Apple Music* mode only Music is captured. In *Always on* mode every app is.

Tested with Roon 2.76. That version refused a LAN stream offered as a radio channel,
so mac2roon offers it as a track, tries several formats and remembers one that plays.

## Permissions

| Permission (Privacy & Security) | Why |
|---|---|
| **Screen & System Audio Recording** → *System Audio Recording Only* | capture Apple Music |
| **Automation** → Music | read the song, and pause or skip |

If no prompt appears and you get only silence, add `native/build/mac2roon-tap` to
*System Audio Recording Only* by hand. Rebuilding the helper may require allowing it
again.

## Bit-perfect

**The capture itself is bit-perfect** with a stereo output device. `npm run
verify:tap` plays a known 24-bit signal and compares every sample: 100% identical at
44.1 kHz on MacBook Pro speakers. (Other than stereo, it falls back to a 48 kHz
mixdown, which is resampled.)

What Apple Music sends is up to your settings. macOS resamples when a song's rate
differs from that of the output device, and Music does not switch it for you:

- Set the output device to the song's rate in **Audio MIDI Setup**, or let
  **LosslessSwitcher** do it. The stream restarts by itself when the rate changes.
- Music's volume at 100%; Sound Check, Sound Enhancer, EQ and Dolby Atmos off.
- MacBook speakers go up to 96 kHz, so 192 kHz songs are always resampled there.

Check with `npm run probe:tap` while a song plays:

- `audioSeconds` should match `wallSeconds`, with `droppedFrames` 0: nothing lost.
- `grid` should say `16-bit` or `24-bit`. `off-grid` means something changed the
  samples (see the list above, or a lossy song). `silent` means no permission, or
  nothing playing.

## Configuration

User settings (Zone / Capture device / Stream mode / Artwork) live in Roon's
extension Settings and persist to `./config.json`. Env vars:

| Env | Default | Purpose |
|-----|---------|---------|
| `PORT` | `4747` | HTTP stream port |
| `ADVERTISE_HOST` | auto LAN IP | host in the URL handed to Roon (override if autodetect is wrong) |
| `LATENCY` | `0` (off) | Experimental: seconds Roon may stay behind Apple Music. Off, Roon decides: about 2–3 s. Values under 1 made Roon drop the stream. When on, mac2roon sets this up in silence before the music starts, which takes several seconds, and raises it by itself if Roon runs out of audio. *Follow Apple Music* mode only |
| `CONTAINER` | auto | Only offer Roon `flac`, `wav` or `ogg`. By default mac2roon tries each until one plays and remembers it |
| `ITUNES_COUNTRY` | `US` | iTunes storefront for the artwork fallback (e.g. `TW`) |
| `POLL_MS` | `700` | Music.app metadata poll interval |
| `SOX` / `FFMPEG` | `sox`/`ffmpeg` | binary paths |
| `LOG_LEVEL` | `info` | `debug` shows the Roon protocol trace + all messages |

## Troubleshooting

- **No sound in the zone:** check that Capture device is **Apple Music (direct tap)**
  and that both [permissions](#permissions) are granted. `npm run probe:tap` tells
  capture problems (`silent`) from Roon problems.
- **“Please configure zone / device”:** set both in the extension's Settings.
- **“Stream ended” without “stream opened by”:** Roon could not or would not fetch the
  stream. `npm run diagnose:play` tries several sources and says which ones your Core
  plays; `npm run diagnose` also checks the network.
- **No song title:** allow Music under Automation.
- **“Port … is in use”:** the background service is running. Stop it with
  `launchctl bootout gui/$(id -u)/com.diro.mac2roon`.
- **Always-on mode stays off after Stop:** intended. Pause and play Apple Music, or
  save the extension's settings, to start it again.

## Older macOS: BlackHole

Before macOS 14.2 there is no process tap. mac2roon can capture the
[BlackHole](https://github.com/ExistentialAudio/BlackHole) virtual device instead:

```sh
brew install sox blackhole-2ch    # then reboot
```

Set the Mac's sound output to **BlackHole 2ch** (the Mac itself goes silent) and pick
**BlackHole 2ch** as the capture device in Roon. Everything the Mac plays is then
captured, notifications included. macOS treats this as microphone use, so allow it
under Privacy & Security → Microphone; as a background service it can be silent
without that. For bit-perfect playback it is BlackHole's sample rate that has to match
the song.

`npm run test:audio "BlackHole 2ch" 15` checks this path without Roon. Capture uses
sox, because ffmpeg's own `avfoundation` input lost 10–13% of the samples.

## If the trade-offs don’t suit you

For true Roon-native transport + per-track art + hi-res, run **Qobuz/TIDAL inside
Roon** (different catalog). For the easiest “keep Apple Music” path with native
phone/Mac transport, use **AirPlay 2** directly (≈CD quality, Roon not the
controller). This project exists for when **Apple Music specifically, inside a Roon
zone, losslessly** is the goal.

## License

MIT — free to use and modify; just keep the copyright and license notice. See [LICENSE](LICENSE).

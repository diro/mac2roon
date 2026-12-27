# mac2roon — Installation Guide

Play Apple Music from your Mac in a **Roon zone**, **losslessly**. **BlackHole is not
needed**, and neither is changing the Mac's sound output.

---

## 0. Prerequisites

- A Mac with **macOS 14.2 or later** (for older versions, see
  [BlackHole](#older-macos-use-blackhole) at the end)
- A **Roon Core** on the same network with at least one zone
- **Homebrew** (https://brew.sh)

---

## 1. Install the tools

```sh
xcode-select --install      # builds the capture helper; ignore the message if you have it
brew install ffmpeg node    # Node 20 or later
```

---

## 2. Download and build

```sh
git clone https://github.com/diro/mac2roon.git
cd mac2roon
npm install
npm run build:tap
```

> The background service runs from this folder, so keep it somewhere permanent.

---

## 3. Allow audio capture

**Play a song** in Apple Music, then:

```sh
npm run probe:tap
```

Click **Allow** when macOS asks to record system audio. After about 15 seconds:

- `"event":"audio"` appears and `droppedFrames` is `0` → it works.
- `grid` is `silent` → no permission. Add `native/build/mac2roon-tap` by hand under
  System Settings → Privacy & Security → Screen & System Audio Recording → *System
  Audio Recording Only*.

`off-grid` is fine for listening. It means playback isn't bit-perfect yet; see step 7.

---

## 4. Start it

```sh
npm start
```

Click **Allow** when macOS asks to control Music (needed for titles and skipping).
Once the log says `Discovery started`, go to Roon.

---

## 5. Enable it in Roon

1. Roon → **Settings → Extensions**
2. Find **Mac → Roon (Apple Music Bridge)** and click **Enable**
3. Open its **Settings**:
   - **Roon zone**: where to play
   - **Capture device**: **Apple Music (direct tap)**
   - **Stream mode**: **Follow Apple Music**
4. Play something in Apple Music. A few seconds later it plays in the zone, and the
   Mac goes quiet by itself.

Day to day:

- **Next and previous** work from Roon and from the player (a WiiM, for example).
- Sound is about **2–3 s behind** Apple Music. That is Roon's buffer.
- After **Stop** in Roon, Roon returns to its own queue. Press play in Apple Music to
  come back.

---

## 6. Start at login (optional)

Stop the running program with Ctrl+C, then:

```sh
ITUNES_COUNTRY=US ./scripts/install-service.sh
```

Play a song to check. macOS may ask for the permissions again for the service.

```sh
tail -f /tmp/mac2roon.out /tmp/mac2roon.err   # logs
./scripts/uninstall-service.sh                # remove
```

To update:

```sh
git pull && npm install
npm run build:tap                             # only if native/ changed
launchctl kickstart -k gui/$(id -u)/com.diro.mac2roon
```

### Menu bar switch (optional)

mac2roon sends Apple Music to Roon whenever it plays. To choose, add a menu bar icon:

```sh
npm run menu:install
```

- **Click** the icon to switch: a speaker means Roon, a laptop means this Mac.
- **Right-click** it for the state and other commands.
- The choice is remembered after a restart. Remove the icon with `npm run menu:uninstall`.

---

## 7. Bit-perfect (optional)

The capture doesn't alter samples. What matters is whether Apple Music's output was
altered before it:

1. **Matching sample rate:** set the output device to the song's rate in Audio MIDI
   Setup, or let LosslessSwitcher do it. Otherwise macOS resamples.
2. **Music → Settings → Playback:** Lossless on; Sound Check, Sound Enhancer and Dolby
   Atmos off. Turn the equalizer off too.
3. **Music's volume** at maximum.
4. In the Roon zone, DSP and volume leveling off.

Run `npm run probe:tap` while a song plays: `grid` = `16-bit` or `24-bit` means the
samples are untouched.

> MacBook speakers go up to 96 kHz, so 192 kHz songs are always resampled there.

---

## Troubleshooting

- **No sound in the zone**: check that Capture device is **Apple Music (direct tap)**,
  then run `npm run probe:tap`. `silent` is a permission problem; otherwise look at Roon.
- **`Stream ended` in the log without `stream opened by`**: Roon isn't fetching the
  stream. `npm run diagnose:play` shows which sources your Core plays.
- **No song title**: allow Music under Privacy & Security → Automation.
- **"Please configure zone / device"**: set both in the extension's Settings.
- **`Port … is in use`**: the background service is running. Stop it with
  `launchctl bootout gui/$(id -u)/com.diro.mac2roon`.
- **No artwork**: it is off by default. Turn on *Per-track artwork* in the extension's
  Settings to try it; not every setup may show it.

---

## Environment variables (advanced)

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `4747` | HTTP stream port |
| `ADVERTISE_HOST` | auto LAN IP | host in the URL handed to Roon (override if autodetect is wrong) |
| `LATENCY` | `0` (off) | Experimental: seconds Roon may stay behind Apple Music (*Follow* mode); under 1 has made Roon drop the stream |
| `CONTAINER` | auto | Only offer Roon `wav`, `flac` or `ogg`; by default the first one that plays is remembered |
| `ITUNES_COUNTRY` | `US` | iTunes storefront for the artwork fallback (e.g. `TW`, `JP`) |
| `POLL_MS` | `700` | How often to read Apple Music's state (ms) |
| `LOG_LEVEL` | `info` | `debug` prints the Roon protocol trace |

---

## Older macOS: use BlackHole

Before macOS 14.2, direct capture isn't available, so a virtual audio device is needed:

```sh
brew install sox blackhole-2ch    # then reboot
```

1. Skip `build:tap` and step 3.
2. In System Settings → Sound → Output, choose **BlackHole 2ch**. The Mac going silent
   is expected.
3. In Roon, choose **BlackHole 2ch** as the capture device.
4. Allow it under Privacy & Security → Microphone, or it may record only silence.

This captures everything the Mac plays, notifications included. Check it with
`npm run test:audio "BlackHole 2ch" 15`.

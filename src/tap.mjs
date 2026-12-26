// Process-tap capture backend: runs native/mac2roon-tap, which captures Apple
// Music directly (macOS 14.2+), so BlackHole and output switching aren't needed.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { makeLogger } from "./util.mjs";

const log = makeLogger("tap");

// Shown in Roon's "Capture device" list and saved in config.json.
export const TAP_DEVICE = "Apple Music (direct tap)";

const helper =
  process.env.TAP_HELPER ||
  fileURLToPath(new URL("../native/build/mac2roon-tap", import.meta.url));

export function tapAvailable() {
  if (process.env.TAP_HELPER) return existsSync(helper);
  const [major, minor] = os.release().split(".").map(Number); // macOS 14.2 = Darwin 23.2
  return (
    process.platform === "darwin" &&
    (major > 23 || (major === 23 && minor >= 2)) &&
    existsSync(helper)
  );
}

// Returns a child whose stdout is an endless WAV. Its stderr carries one JSON
// event per line, passed to onEvent.
export function spawnTap({ allApps = false, onEvent = () => {} } = {}) {
  const child = spawn(helper, allApps ? ["--all"] : [], { stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        if (line.trim()) log.debug(line);
        continue;
      }
      const bad = ["error", "warning", "dropped"].includes(event.event);
      log[bad ? "warn" : "info"](line);
      onEvent(event);
    }
  });
  return child;
}

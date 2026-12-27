// The real control endpoint in front of a stand-in service: node fake-control.mjs PORT
import http from "node:http";
import { handleControl } from "../src/control.mjs";

export function fakeControl() {
  const s = { enabled: true, streaming: true, paired: true, zone: "Living Room", status: "Playing…", error: false, behind: 2.3 };
  return { state: () => s, setEnabled: async (on) => void (s.enabled = s.streaming = on) };
}
export function serve(port, control = fakeControl()) {
  const server = http.createServer((q, r) => handleControl(q, r, new URL(q.url, "http://x"), control));
  return new Promise((ok) => server.listen(port, "0.0.0.0", () => ok(server)));
}
if (process.argv[1]?.endsWith("fake-control.mjs")) await serve(Number(process.argv[2]));

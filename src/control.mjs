// Local on/off switch, used by the menu bar app (native/mac2roon-menu.m).
//   GET  /control            -> state as JSON
//   POST /control?on=1 or 0  -> switch, then state as JSON
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// This Mac only. The custom header can't be sent by a web page without asking us
// first (we never agree), and the Host check stops DNS rebinding.
export function isLocalControl(req) {
  return (
    LOOPBACK.has(req.socket.remoteAddress) &&
    /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "") &&
    req.headers["x-mac2roon"] === "1"
  );
}

export async function handleControl(req, res, url, control) {
  const send = (code, body) => {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (!isLocalControl(req)) return send(403, { error: "forbidden" });
  if (!control) return send(503, { error: "starting" });
  if (req.method === "POST") {
    const on = url.searchParams.get("on");
    if (on !== "0" && on !== "1") return send(400, { error: "on must be 0 or 1" });
    await control.setEnabled(on === "1");
  } else if (req.method !== "GET") return send(405, { error: "GET or POST" });
  send(200, control.state());
}

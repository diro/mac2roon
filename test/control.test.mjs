import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import { serve } from "./fake-control.mjs";

const call = (port, { method = "GET", path = "/control", host = "127.0.0.1", headers = { "x-mac2roon": "1" } } = {}) =>
  new Promise((ok, bad) => {
    http.request({ host, port, method, path, headers }, (r) => {
      let b = "";
      r.on("data", (d) => (b += d)).on("end", () => ok({ code: r.statusCode, body: JSON.parse(b), headers: r.headers }));
    }).on("error", bad).end();
  });

test("the switch works from this Mac and from nowhere else", async () => {
  const server = await serve(0);
  const { port } = server.address();
  try {
    assert.equal((await call(port)).body.enabled, true);
    assert.equal((await call(port, { method: "POST", path: "/control?on=0" })).body.enabled, false);
    assert.equal((await call(port, { method: "POST", path: "/control?on=1" })).body.enabled, true);
    assert.equal((await call(port, { method: "POST", path: "/control?on=x" })).code, 400);
    // a web page: no custom header, and its preflight gets no permission
    assert.equal((await call(port, { method: "POST", path: "/control?on=0", headers: {} })).code, 403);
    const preflight = await call(port, { method: "OPTIONS", headers: { origin: "http://evil.example" } });
    assert.equal(preflight.code, 403);
    assert.equal(preflight.headers["access-control-allow-origin"], undefined);
    // DNS rebinding
    assert.equal((await call(port, { headers: { "x-mac2roon": "1", host: `evil.example:${port}` } })).code, 403);
    // another address than loopback
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal);
    if (lan) assert.equal((await call(port, { host: lan.address, headers: { "x-mac2roon": "1", host: "localhost" } })).code, 403);
    assert.equal((await call(port)).body.enabled, true);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

// A stand-in for the Telix bridge (the Cloudflare Worker), for local tests of native
// nodes: same WebSocket contract as client/telix.js SignalServer, one network per path.
//
//   node tests/fake-bridge.mjs [port=8787]
//   TELIX_TEST_NO_RELAY=1   don't pass WebRTC signals between peers (proves a LAN path)
//
// Needs the "ws" package (a dev dependency in node/).

import { createServer } from "node:http";
import { createRequire } from "node:module";
import { webcrypto as crypto } from "node:crypto";

const require = createRequire(new URL("../node/package.json", import.meta.url));
const { WebSocketServer } = require("ws");

const PORT = Number(process.argv[2] ?? 8787);
const NO_RELAY = process.env.TELIX_TEST_NO_RELAY === "1";
const fromB64u = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const nets = new Map();   // network -> Map(id -> { ws, role, watch:Set })
const net = (n) => nets.get(n) ?? nets.set(n, new Map()).get(n);

const http = createServer((req, res) => {
  if (req.url.startsWith("/ice")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ iceServers: [], time: Date.now() }));
  }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ noServer: true });

http.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/net\/([\w-]+)\/ws$/);
  if (!m) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => onPeer(ws, m[1], url.searchParams));
});

async function onPeer(ws, network, q) {
  const id = q.get("peer"), pub = q.get("pub"), role = q.get("role") ?? "peer";
  const peers = net(network);
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
  let me = null;
  const send = (w, msg) => w.readyState === 1 && w.send(JSON.stringify(msg));
  const presence = (who, online) => {
    for (const [, p] of peers) if (p.watch.has(who)) send(p.ws, { type: "presence", id: who, online });
  };
  send(ws, { type: "challenge", nonce });
  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!me) {
      if (msg.type !== "auth") return;
      const spki = fromB64u(pub);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", spki)).slice(0, 16);
      if (b64u(hash) !== id) return ws.close(4001, "id");
      const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64u(msg.sig),
        new TextEncoder().encode(`telix-auth:${nonce}`));
      if (!ok) return ws.close(4001, "auth");
      peers.get(id)?.ws.close(4000, "replaced");
      me = { ws, role, watch: new Set() };
      peers.set(id, me);
      send(ws, { type: "welcome", peers: [...peers].filter(([p]) => p !== id).map(([p, x]) => ({ id: p, role: x.role })) });
      presence(id, true);
      return;
    }
    if (msg.type === "signal" && typeof msg.to === "string") {
      if (NO_RELAY) return;
      const to = peers.get(msg.to);
      if (to) send(to.ws, { type: "signal", from: id, data: msg.data });
    } else if (msg.type === "watch" && Array.isArray(msg.ids)) {
      me.watch = new Set(msg.ids);
      send(ws, { type: "presence", online: msg.ids.filter((x) => peers.has(x)) });
    } else if (msg.type === "sample") {
      send(ws, { type: "sample", peers: [...peers].filter(([p]) => p !== id).map(([p, x]) => ({ id: p, role: x.role })) });
    }
  });
  ws.on("close", () => {
    if (me && peers.get(id) === me) { peers.delete(id); presence(id, false); }
  });
}

http.listen(PORT, "127.0.0.1", () => console.log(`fake bridge on http://127.0.0.1:${PORT}${NO_RELAY ? " (no signal relay)" : ""}`));

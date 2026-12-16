#!/usr/bin/env node
// Telix native node: an always-on mesh member for servers, Mac minis,
// Raspberry Pis and home boxes. Same Mesh as the browser, with WebRTC from
// node-datachannel, a key kept on disk, and a small status endpoint.
//
// Roles:
//   peer   – works anywhere, including behind home routers / CGNAT
//   anchor – publicly reachable and always on: keeps more links so browser
//            tabs and home peers can lean on it
//
// Configuration (environment variables):
//   TELIX_URL          signaling Worker URL            (required)
//   TELIX_NETWORK      network name                    (default "main")
//   TELIX_ROLE         auto | anchor | peer            (default "auto")
//   TELIX_DATA_DIR     where the node key lives        (default ~/.telix)
//   TELIX_HTTP_HOST    status endpoint bind address    (default 127.0.0.1)
//   TELIX_HTTP_PORT    status endpoint port, 0 = off   (default 7070)
//   TELIX_UDP_PORTS    WebRTC UDP range, e.g. 40000-40100 (default: any)
//   TELIX_NAME         this device's name              (default: the hostname)
//   TELIX_DROP_DIR     where files dropped to it go    (default ~/Telix Drops)
//   TELIX_AI           auto | on | off: offer local AI  (default auto: on if Ollama answers)
//   TELIX_OLLAMA_URL   Ollama address                  (default http://127.0.0.1:11434)
//   TELIX_AI_CONTACTS  1 to let contacts use it too    (default: your devices only)
//   TELIX_DOH          DNS over HTTPS: "on" (Cloudflare 1.1.1.1), "off", or your
//                      own endpoints, comma-separated     (default on)
//   TELIX_DOH_STRICT   1 to never fall back to system DNS (default: fall back, with a log line)
//   TELIX_EXPOSE       ports your other devices may reach here, e.g. "8000,22"
//   TELIX_PUBLIC_URL   site address used in invite links (default: TELIX_URL)
//   TELIX_FORWARD      reach ports on your other devices from here, e.g.
//                      "18000=Mac mini:8000" (localhost:18000 → Mac mini's 8000).
//                      Put an address first to listen on more than localhost:
//                      "0.0.0.0:8443=Mac mini:8443" (see docs/run-a-node.md, Tunnels)
//   TELIX_BONJOUR      on | off: find and be found by nodes on this network (default on)
//   TELIX_LAN_PORT     TCP port for nearby pairing and LAN signalling (default 7071)
//
// MCP (AI apps on this computer using your devices): off until ~/.telix/mcp-policy.json
// turns it on ("telix node mcp on"). Served at http://127.0.0.1:<TELIX_HTTP_PORT>/mcp.
//
// On the local network (Bonjour, see bonjour.mjs):
//   telix node nearby             Telix nodes on this network
//   telix node pair <name>        ask a nearby node to add this one to its devices
//   telix node pair --accept CODE on that node: accept, with the code this one shows
//
// Pair another native node (or any device) with this one:
//   node telix-node.mjs --invite      prints a one-time "add a device" link
//
// Join your devices (so they can drop files to it and use its AI):
//   1. On telix.tech: My devices → Add a device → copy the link
//   2. node telix-node.mjs --join "https://telix.tech/#join=…"

import { RTCPeerConnection } from "node-datachannel/polyfill";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { join, basename, extname } from "node:path";
import { Telix, parseInvite } from "../client/sdk.js";
import { serveAI, ollama } from "../client/ai.js";
import { exposePorts, forwardPort } from "../client/tunnel.js";
import { describeClockOffset } from "../client/telix.js";
import { installDoH, resolveIceServers, DEFAULT_ENDPOINTS } from "./doh.mjs";
import { startBonjour } from "./bonjour.mjs";
import { createMcp } from "./mcp.mjs";

const env = process.env;

/** TELIX_FORWARD: "[address:]localPort=device:remotePort", comma-separated. The address
 *  defaults to 127.0.0.1; "0.0.0.0" or "::" lets other machines connect too. */
function parseForwards(value) {
  return (value ?? "").split(",").map((r) => r.trim()).filter(Boolean).map((r) => {
    const m = r.match(/^(?:(\[[0-9a-fA-F:.]+\]|[^=\[\]]+):)?(\d+)=(.+):(\d+)$/);
    const localPort = Number(m?.[2]), remotePort = Number(m?.[4]);
    if (!m || !(localPort > 0 && localPort < 65536) || !(remotePort > 0 && remotePort < 65536)) {
      throw new Error(`TELIX_FORWARD entry "${r}" should look like 18000=Mac mini:8000 or 0.0.0.0:8443=Mac mini:8443`);
    }
    const host = m[1] ? m[1].replace(/^\[|\]$/g, "") : "127.0.0.1";
    return { host, localPort, device: m[3].trim(), remotePort };
  });
}
const config = {
  url: env.TELIX_URL,
  network: env.TELIX_NETWORK ?? "main",
  role: (env.TELIX_ROLE ?? "auto").toLowerCase(),
  dataDir: env.TELIX_DATA_DIR ?? join(homedir(), ".telix"),
  httpHost: env.TELIX_HTTP_HOST ?? "127.0.0.1",
  httpPort: Number(env.TELIX_HTTP_PORT ?? 7070),
  udpPorts: env.TELIX_UDP_PORTS,
  doh: (env.TELIX_DOH ?? "on").trim(),
  dohStrict: env.TELIX_DOH_STRICT === "1",
  name: env.TELIX_NAME ?? hostname().replace(/\.local$/, ""),
  dropDir: env.TELIX_DROP_DIR ?? join(homedir(), "Telix Drops"),
  ai: (env.TELIX_AI ?? "auto").toLowerCase(),
  ollamaUrl: env.TELIX_OLLAMA_URL ?? "http://127.0.0.1:11434",
  aiContacts: env.TELIX_AI_CONTACTS === "1" || env.TELIX_AI_FRIENDS === "1",   // TELIX_AI_FRIENDS: the name before Dec 2026
  join: (() => { const i = process.argv.indexOf("--join"); return i > 0 ? process.argv[i + 1] : null; })(),
  invites: (() => {
    const i = process.argv.indexOf("--invite");
    if (i < 0) return 0;
    const n = Number(process.argv[i + 1]);
    return Number.isInteger(n) && n > 0 ? Math.min(n, 20) : 1;
  })(),
  expose: (env.TELIX_EXPOSE ?? "").split(",").map((p) => Number(p.trim())).filter((p) => p > 0 && p < 65536),
  bonjour: (env.TELIX_BONJOUR ?? "on").toLowerCase() !== "off",
  lanPort: Number(env.TELIX_LAN_PORT ?? 7071),
  version: env.TELIX_VERSION ?? "dev",
  forward: parseForwards(env.TELIX_FORWARD),
};

/** JSON file store for the SDK's state (the key stays in node-key.json). */
function fileStore(dir) {
  const file = join(dir, "state.json");
  return {
    async get(k) {
      if (k !== "state") return undefined;
      try { return JSON.parse(await readFile(file, "utf8")); } catch { return undefined; }
    },
    async set(k, v) {
      if (k !== "state") return;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(v), { mode: 0o600 });
    },
  };
}

/** Save a dropped file without overwriting anything. */
async function saveDrop(dir, name, blob) {
  await mkdir(dir, { recursive: true });
  const ext = extname(name);
  const stem = basename(name, ext).replace(/[^\w .()-]/g, "_").slice(0, 120) || "file";
  for (let n = 0; ; n++) {
    const path = join(dir, n ? `${stem} (${n})${ext}` : `${stem}${ext}`);
    try {
      await writeFile(path, Buffer.from(await blob.arrayBuffer()), { flag: "wx" });
      return path;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
}


const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- key on disk ----------

async function loadKeys(dir) {
  const file = join(dir, "node-key.json");
  const alg = { name: "ECDSA", namedCurve: "P-256" };
  let jwk;
  try {
    jwk = JSON.parse(await readFile(file, "utf8"));
  } catch {
    const kp = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
    jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(jwk), { mode: 0o600 });
    await chmod(file, 0o600);
    log(`created new node key in ${file}`);
  }
  const { d, ...pub } = jwk;
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwk, alg, false, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", { ...pub, key_ops: ["verify"] }, alg, true, ["verify"]),
  };
}

// ---------- reachability: can others dial us directly? ----------

const PRIVATE_V4 = [
  [10, 0, 8], [172, 16, 12], [192, 168, 16], [127, 0, 8], [169, 254, 16], [100, 64, 10],
];
function isPublic(ip) {
  if (ip.includes(":")) {
    const l = ip.toLowerCase();
    return !(l === "::1" || l.startsWith("fe80") || l.startsWith("fc") || l.startsWith("fd"));
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(Number.isNaN)) return false;
  const n = ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  return !PRIVATE_V4.some(([a, b, bits]) => {
    const net = ((a << 24) | (b << 16)) >>> 0;
    const mask = (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (net & mask);
  });
}

/** Gather ICE candidates. A host candidate on a public address means other
 *  peers can reach us without NAT traversal — anchor material. */
async function detectReachability(iceServers, rtcConfig) {
  const pc = new RTCPeerConnection({ ...rtcConfig, iceServers });
  try {
    pc.createDataChannel("probe");
    await pc.setLocalDescription(await pc.createOffer());
    // Gathering can finish during setLocalDescription (it does under Deno), before a
    // listener added now would hear about it, so check the state first.
    if (pc.iceGatheringState !== "complete") {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 5_000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
        };
      });
    }
    const hosts = [];
    const reflexive = [];
    for (const line of (pc.localDescription?.sdp ?? "").split(/\r?\n/)) {
      const m = line.match(/^a=candidate:\S+ \d+ udp \d+ (\S+) \d+ typ (\w+)/i);
      if (m) (m[2] === "host" ? hosts : reflexive).push(m[1]);
    }
    const publicHosts = hosts.filter(isPublic);
    return { reachable: publicHosts.length > 0, publicAddresses: publicHosts, seenAs: [...new Set(reflexive)] };
  } finally {
    pc.close();
  }
}

// ---------- main ----------

async function main() {
  if (!config.url) {
    console.error("Set TELIX_URL to your signaling Worker, e.g. https://telix-signal.<you>.workers.dev");
    process.exit(2);
  }
  if (!["auto", "anchor", "peer"].includes(config.role)) {
    console.error("TELIX_ROLE must be auto, anchor or peer");
    process.exit(2);
  }

  const rtcConfig = {};
  if (config.udpPorts) {
    const [a, b] = config.udpPorts.split("-").map(Number);
    rtcConfig.portRangeBegin = a;
    rtcConfig.portRangeEnd = b ?? a;
  }

  // Every name this node looks up goes over DNS over HTTPS (browsers are unaffected).
  let doh = null;
  if (config.doh.toLowerCase() !== "off") {
    const endpoints = config.doh.toLowerCase() === "on"
      ? DEFAULT_ENDPOINTS
      : config.doh.split(",").map((e) => e.trim()).filter(Boolean);
    doh = installDoH({ endpoints, strict: config.dohStrict, log });
    log(`dns: over HTTPS via ${endpoints.map((e) => new URL(e).host).join(", ")}${config.dohStrict ? " (strict)" : ""}`);
  } else {
    log("dns: system resolver (TELIX_DOH=off)");
  }
  const mapIceServers = doh ? (list) => resolveIceServers(list, doh) : null;

  const keys = await loadKeys(config.dataDir);
  let { iceServers } = await fetch(new URL("/ice", config.url)).then((r) => r.json());
  if (mapIceServers) iceServers = await mapIceServers(iceServers);

  const reach = await detectReachability(iceServers, rtcConfig);
  const role = config.role === "auto" ? (reach.reachable ? "anchor" : "peer") : config.role;
  log(`reachability: ${reach.reachable ? "public" : "behind NAT"}`
    + (reach.publicAddresses.length ? ` (${reach.publicAddresses.join(", ")})` : "")
    + (reach.seenAs.length ? `, seen as ${reach.seenAs.join(", ")}` : "")
    + ` → role ${role}`);
  if (role === "anchor" && !reach.reachable) {
    log("warning: role forced to anchor but no public address found; peers may not reach this node");
  }

  const telix = await Telix.start({
    url: config.url,
    network: config.network,
    keys,
    device: config.name,
    store: fileStore(config.dataDir),
    // readyAfterLinks: report joined once the first links are up; lookups finish in the background.
    meshOptions: { RTCPeerConnection, rtcConfig, mapIceServers, role, readyAfterLinks: true },  // k, link caps etc. come from ROLE_DEFAULTS in mesh-core
  });
  const mesh = telix.mesh;

  // Built-in ping service: lets anyone check a node is alive over the mesh.
  mesh.addEventListener("message", (e) => {
    const { from, data, hops } = e.detail;
    if (data?.type === "ping") {
      mesh.send(from, { type: "pong", nonce: data.nonce, role, hops });
    }
  });
  // A wrong clock makes other devices reject this node's messages, silently. Say so.
  const clockWarning = () => mesh.clockSkewed
    ? `WARNING: this machine's clock is ${describeClockOffset(mesh.clockOffsetMs)}; ` +
      "other devices will reject its messages past 5 minutes. Turn on time sync (timedatectl set-ntp true)."
    : null;
  if (clockWarning()) log(clockWarning());
  let wasSkewed = mesh.clockSkewed;
  mesh.addEventListener("clock", () => {
    if (mesh.clockSkewed) log(clockWarning());
    else if (wasSkewed) log("clock: back in sync");
    wasSkewed = mesh.clockSkewed;
  });

  mesh.addEventListener("peer", (e) => log(`+ link ${e.detail.peerId} (${mesh.neighbours().length} total)`));
  mesh.addEventListener("peer-left", (e) => log(`- link ${e.detail.peerId} (${mesh.neighbours().length} total)`));
  // The bridge allows one connection per identity. If another copy with this key connected,
  // stop here rather than take turns knocking each other off.
  mesh.addEventListener("replaced", () => {
    log("another copy of this node (same key) connected to the bridge; stopping this one");
    mesh.stop();
    process.exit(3);
  });

  const startedAt = Date.now();
  log(`node ${mesh.peerId} ("${telix.me.name}") joined network "${config.network}" with ${mesh.neighbours().length} links`);

  // Files your devices drop here land in a folder.
  telix.addEventListener("file", async (e) => {
    const x = e.detail;
    try {
      const path = await saveDrop(config.dropDir, x.name, x.blob);
      log(`drop: saved ${x.name} (${x.size} bytes) from ${x.label} → ${path}`);
    } catch (err) {
      log(`drop: couldn't save ${x.name}: ${err.message}`);
    }
  });
  // Text from your own devices (shared clipboard) lands in the same folder.
  telix.addEventListener("text", async (e) => {
    const { name, text, kind } = e.detail;
    if (kind !== "device") return log(`text: ${text.length} chars from contact ${name} (not saved)`);
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
    try {
      const path = await saveDrop(config.dropDir, `Text from ${name} ${stamp}.txt`, new Blob([text]));
      log(`text: ${text.length} chars from ${name} → ${path}`);
    } catch (err) {
      log(`text: couldn't save: ${err.message}`);
    }
  });
  telix.addEventListener("paired", (e) => log(`paired: ${e.detail.kind} ${e.detail.name}`));

  // Local AI for your devices.
  let ai = "off";
  if (config.ai !== "off") {
    const backend = ollama(config.ollamaUrl);
    const models = await backend.models().catch(() => null);
    if (models || config.ai === "on") {
      await serveAI(telix, { backend, allowContacts: config.aiContacts, log });
      ai = models ? `on (${models.length} model${models.length === 1 ? "" : "s"}: ${models.slice(0, 4).join(", ")})` : "on (Ollama not answering yet)";
    }
  }
  const caps = new Set(telix.devices().find((d) => d.me)?.caps ?? []);
  caps.add("drop-folder");
  await telix.setCaps([...caps]);
  log(`ai: ${ai} · drops go to ${config.dropDir}`);

  if (config.join) {
    const invite = parseInvite(config.join);
    try {
      const r = await telix.acceptInvite(invite, { device: config.name });
      log(r.kind === "device" ? `joined your devices (with ${r.name})` : `connected with ${r.name}`);
    } catch (err) {
      log(`couldn't join: ${err.message}`);
    }
  }
  // Tunnels: reach ports on your other devices, or let them reach ports here.
  if (config.expose.length) {
    exposePorts(telix, { ports: config.expose, log });
    log(`sharing port${config.expose.length === 1 ? "" : "s"} ${config.expose.join(", ")} with your devices`);
  }
  for (const f of config.forward) await forwardPort(telix, { ...f, log });

  for (let i = 0; i < config.invites; i++) {
    log(`invite: ${telix.createInvite("device", new URL("/", env.TELIX_PUBLIC_URL ?? config.url).href).url}`);
  }
  if (config.invites) log(`invite${config.invites === 1 ? "" : "s"} work once, for 15 minutes, while this node runs`);

  // Bonjour: nearby nodes, pairing without a link, direct LAN threads to your devices.
  let lan = null;
  if (config.bonjour) {
    try {
      lan = await startBonjour({
        telix, name: telix.me.name, version: config.version, role, network: config.network,
        port: config.lanPort, log,
      });
      if (lan.lanUp) log(`bonjour: advertising _telix._tcp on this network · LAN port ${config.lanPort}`);
    } catch (err) {
      log(`bonjour: off (${err.message})`);
    }
  }
  // Local commands (telix node nearby / pair) prove they run as this user with a token
  // that only this user can read.
  const controlToken = randomBytes(24).toString("hex");
  const tokenFile = join(config.dataDir, "control-token");
  await writeFile(tokenFile, controlToken + "\n", { mode: 0o600 });
  await chmod(tokenFile, 0o600).catch(() => {});
  const authorised = (req) => {
    if (req.headers.origin) return false;   // never from a web page
    const got = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    const want = Buffer.from(controlToken);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const mine = telix.devices().length - 1;
  log(mine ? `part of ${telix.state.owner ? `${telix.state.owner}'s` : "your"} devices (${mine} other${mine === 1 ? "" : "s"})` : "not paired with any devices yet (use --join)");

  const healthInfo = () => {
    const links = mesh.neighbours().length;
    return {
      peerId: mesh.peerId,
      network: config.network,
      role,
      reachable: reach.reachable,
      links,
      tableSize: mesh.table.size,
      linksViaMesh: mesh.stats.linksViaMesh,
      linksViaLan: mesh.stats.linksViaLan,
      bonjour: lan ? { lan: lan.lanUp, port: config.lanPort, nearby: lan.nearby().length } : null,
      linksViaServer: mesh.stats.linksViaServer,
      name: telix.me.name,
      devices: telix.devices().length,
      ai,
      mcp: mcp.enabled() ? "on" : "off",
      tunnels: { expose: config.expose, forward: config.forward.map((f) => `${f.localPort}=${f.device}:${f.remotePort}`) },
      dns: doh ? { overHttps: true, ...doh.stats } : { overHttps: false },
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      clock: { offsetMs: mesh.clockOffsetMs, ok: !mesh.clockSkewed },
    };
  };

  // MCP for AI apps on this computer: off until "telix node mcp on" (see mcp.mjs, docs/mcp.md).
  const mcp = createMcp({
    telix, dataDir: config.dataDir, dropDir: config.dropDir, ollamaUrl: config.ollamaUrl,
    aiOnHere: () => ai.startsWith("on"), status: healthInfo, log,
  });
  if (mcp.enabled()) log(`mcp: on at http://${config.httpHost}:${config.httpPort}/mcp (see ~/.telix/mcp-policy.json)`);

  let server;
  if (config.httpPort) {
    server = createServer(async (req, res) => {
      const path = new URL(req.url, "http://local").pathname;
      if (path === "/mcp") return mcp.handleHttp(req, res, config.httpPort).catch((err) => {
        log(`mcp: ${err.message}`);
        if (!res.headersSent) res.writeHead(500).end();
      });
      if (path !== "/health") {
        if (!lan || !authorised(req) || !(await lan.control(req, res, path))) {
          if (!res.headersSent) res.writeHead(404).end();
        }
        return;
      }
      const h = healthInfo();
      res.writeHead(h.links > 0 ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(h));
    }).listen(config.httpPort, config.httpHost, () =>
      log(`status on http://${config.httpHost}:${config.httpPort}/health`));
  }

  const shutdown = (sig) => {
    log(`${sig}: leaving the mesh`);
    server?.close();
    lan?.stop();
    mesh.stop();
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Bonjour (node/bonjour.mjs) end to end, in one process: two native nodes on this
// machine find each other over mDNS, pair with a code (no link), then, with the bridge
// refusing to pass WebRTC signals, still open a direct LAN thread and exchange text and
// a file. Also checks that forged LAN signals, wrong codes and a stolen invite fail.
//
//   cd node && npm install && cd .. && node tests/bonjour.mjs
//   (also under Deno:  node/node_modules/.bin/deno run -A tests/bonjour.mjs)
//
// Needs multicast on loopback or a LAN interface (normal on Macs and Linux).

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "../node/package.json"));
const { RTCPeerConnection } = require("node-datachannel/polyfill");
const { Telix, memoryStore } = await import("../client/sdk.js");
const { startBonjour, pairCode } = await import("../node/bonjour.mjs");
const { b64u } = await import("../client/kademlia.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (ok, what) => { ok ? passed++ : failed++; console.log(`${ok ? "ok  " : "FAIL"}  ${what}`); };
const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(200); }
  return false;
};

const bridges = [];
process.on("exit", () => bridges.forEach((b) => b.kill()));
async function bridge(port, noRelay) {
  const p = spawn(process.execPath, [...(globalThis.Deno ? ["run", "-A"] : []), join(HERE, "fake-bridge.mjs"), String(port)],
    { env: { ...process.env, TELIX_TEST_NO_RELAY: noRelay ? "1" : "" }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => p.stdout.once("data", r));
  bridges.push(p);
  return p;
}

const keys = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
const quiet = () => {};

async function node(name, url, k, store, lanPort, log = quiet) {
  const telix = await Telix.start({
    url, network: "test-bonjour", keys: k, device: name, store,
    meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 },
  });
  const lan = await startBonjour({ telix, name, version: "test", role: "peer", network: "test-bonjour", port: lanPort, log });
  return { telix, lan, stop() { lan.stop(); telix.mesh.stop(); } };
}

/** Call a node's control API the way the CLI does (without HTTP). */
async function control(n, method, path, body) {
  let status = 0, out = null;
  const res = {
    headersSent: false,
    writeHead(s) { status = s; this.headersSent = true; return this; },
    end(t) { out = t ? JSON.parse(t) : null; },
  };
  const req = (async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })();
  req.method = method;
  await n.lan.control(req, res, path);
  return { status, ...out };
}

const tmp = await mkdtemp(join(tmpdir(), "telix-bonjour-"));
const kA = await keys(), kB = await keys(), kM = await keys();
const sA = memoryStore(), sB = memoryStore();

// ---------- 1. find each other, pair with a code ----------
let br = await bridge(18787, false);
let A = await node("alpha", "http://127.0.0.1:18787", kA, sA, 17171);
let B = await node("beta", "http://127.0.0.1:18787", kB, sB, 17271);

check(await until(() => A.lan.nearby().some((p) => p.name === "beta") && B.lan.nearby().some((p) => p.name === "alpha")),
  "alpha and beta find each other over mDNS");

const req = await control(A, "POST", "/pair", { to: "beta" });
check(/^\d{6}$/.test(req.code ?? ""), `alpha asks beta to pair and shows a code (${req.code})`);
check((await control(B, "GET", "/pair/pending")).pending?.length === 1, "beta lists one request waiting, without its code");
const wrong = req.code === "000000" ? "111111" : "000000";
check((await control(B, "POST", "/pair/accept", { code: wrong })).status === 404, "beta refuses a wrong code");
check((await control(B, "POST", "/pair/accept", { code: req.code })).status === 200, "beta accepts the right code");
check(await until(async () => (await control(A, "GET", "/pair/outgoing")).status === "paired"), "alpha joins beta's devices");
check(A.telix.relation(B.telix.me.id)?.kind === "device" && B.telix.relation(A.telix.me.id)?.kind === "device",
  "each now lists the other as one of its devices");
check((await control(A, "POST", "/pair", { to: "beta" })).status === 409, "pairing again with your own device is refused");

// ---------- 2. an invite released over the LAN works only for the node that asked ----------
const inv = B.telix.createInvite("device", "https://telix.tech/", { onlyFrom: "x".repeat(22) });
const M = await Telix.start({ url: "http://127.0.0.1:18787", network: "test-bonjour", keys: kM, device: "mallory", store: memoryStore(),
  meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 } });
let stolen = null;
try {
  await M.acceptInvite({ kind: "device", wireKind: "device", inviter: B.telix.me.id, token: inv.token, name: "beta" });
  stolen = true;
} catch { stolen = false; }
check(stolen === false && !B.telix.relation(M.me.id), "an invite bound to one node ID is refused for any other");
check(B.telix.invites.has(inv.token), "…and the refused attempt doesn't use the invite up");
M.mesh.stop();

// ---------- 3. a forged LAN signal is dropped ----------
const before = B.telix.mesh.stats.rejected;
const linkBefore = B.telix.mesh.links.get(A.telix.me.id);
const mSpki = new Uint8Array(await crypto.subtle.exportKey("spki", kM.publicKey));
await fetch("http://127.0.0.1:17271/telix/v1/signal", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ from: A.telix.me.id, body: { kind: "signal", env: { init: true, data: { type: "offer", sdp: "x" } }, ts: Date.now(), spki: b64u(mSpki), sig: "AAAA" } }),
});
await sleep(300);
check(B.telix.mesh.stats.rejected > before && B.telix.mesh.links.get(A.telix.me.id) === linkBefore,
  "a LAN signal claiming to be alpha but signed by another key is rejected (and changes nothing)");
check((await fetch("http://127.0.0.1:17271/telix/v1/pair", { method: "POST", body: JSON.stringify({ id: A.telix.me.id, spki: b64u(mSpki), nonce: "n" }) })).status === 400,
  "a pairing request whose key doesn't match its node ID is refused");

A.stop(); B.stop(); br.kill();
await sleep(500);

// ---------- 4. LAN path only: the bridge passes no signals ----------
br = await bridge(18788, true);
A = await node("alpha", "http://127.0.0.1:18788", kA, sA, 17171, process.env.DEBUG ? (...a) => console.log("A", ...a) : quiet);
B = await node("beta", "http://127.0.0.1:18788", kB, sB, 17271, process.env.DEBUG ? (...a) => console.log("B", ...a) : quiet);
const aId = A.telix.me.id, bId = B.telix.me.id;
check(await until(() => A.telix.mesh.links.get(bId)?.open, 30_000), "with no bridge signalling, alpha and beta open a direct thread over the LAN");
check(A.telix.mesh.stats.linksViaLan + B.telix.mesh.stats.linksViaLan >= 1 && A.telix.mesh.stats.linksViaServer === 0,
  "the thread was set up by LAN signalling, not the bridge");

const gotText = new Promise((r) => B.telix.addEventListener("text", (e) => r(e.detail.text), { once: true }));
A.telix.sendText(bId, "hello over the LAN");
check(await Promise.race([gotText, sleep(10_000).then(() => null)]) === "hello over the LAN", "text from alpha reaches beta");

const bytes = new Uint8Array(300_000);
for (let i = 0; i < bytes.length; i += 65_536) crypto.getRandomValues(bytes.subarray(i, i + 65_536));
const gotFile = new Promise((r) => B.telix.addEventListener("file", (e) => r(e.detail), { once: true }));
A.telix.sendFile(bId, new File([bytes], "photo.bin"));
const f = await Promise.race([gotFile, sleep(20_000).then(() => null)]);
const same = f && Buffer.compare(Buffer.from(await f.blob.arrayBuffer()), Buffer.from(bytes)) === 0;
check(same, "a 300 KB file from alpha reaches beta intact");

A.stop(); B.stop(); br.kill();
await rm(tmp, { recursive: true, force: true });
check((await pairCode("a", "b", "1", "2")) !== (await pairCode("m", "b", "1", "2")), "the code depends on who asks");

console.log(`\n${passed} passed, ${failed} failed`);
setTimeout(() => process.exit(failed ? 1 : 0), 300);

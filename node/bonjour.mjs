// Bonjour (mDNS) for native nodes: find Telix nodes on the same network,
// pair with one without a link, and keep your own nearby devices on a direct
// LAN thread.
//
// What a node does on the local network:
//   • advertises itself as _telix._tcp (name, node ID, version, role, network),
//     so `dns-sd -B _telix._tcp` on a Mac, or `telix node nearby`, lists it
//   • browses for other nodes and keeps a "nearby" list
//   • serves a small HTTP endpoint on the LAN (TELIX_LAN_PORT, default 7071):
//       POST /telix/v1/signal       WebRTC offers/answers, signed by the sender's node key
//       POST /telix/v1/pair         a nearby node asks to join this node's devices
//       GET  /telix/v1/pair/<rid>   it waits for the answer
//
// Nothing on the LAN endpoint is trusted for who it says it is:
//   • signals carry the sender's signature and public key, checked against its node ID
//     exactly like signals routed through the mesh (mesh-core _onSignedSignal)
//   • pairing shows a 6-digit code on the device asking; a person types that code on this
//     one ("telix node pair --accept <code>"). The code is a hash of both node IDs and a
//     random value from each side, so a request from any other device gives a different
//     code. The invite it releases works only for the node ID that asked, and the pairing
//     itself then runs over the mesh, end to end encrypted, as with a link.
//
// Browsers can't use Bonjour; this is for native nodes (Mac, Linux, Windows).

import mdns from "multicast-dns";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { idFromSpki } from "../client/e2e.js";
import { b64u, fromB64u } from "../client/kademlia.js";

const SERVICE = "_telix._tcp.local";
const SERVICES_META = "_services._dns-sd._udp.local";
const TTL = 120;                       // seconds, for our records
const BROWSE_EVERY_MS = 60_000;
const FORGET_AFTER_MS = 3.5 * 60_000;  // a node we haven't heard from is gone
const MAX_BODY = 64 * 1024;
const PAIR_TTL_MS = 2 * 60_000;
const MAX_PENDING = 3;                 // pairing requests waiting for a person at once
const MAX_REQUESTS_PER_MIN = 10;
const NO_LAN_RETRY_MS = 10 * 60_000;   // after a LAN signal fails, use the mesh for a while
const ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const enc = new TextEncoder();

/** The 6-digit code both sides show for a nearby pairing. */
export async function pairCode(requester, target, nonceR, nonceT) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256",
    enc.encode(`telix-nearby-pair|${requester}|${target}|${nonceR}|${nonceT}`)));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, "0");
}

const nonce = () => b64u(crypto.getRandomValues(new Uint8Array(16)));
const label = (s) => s.replace(/[^\w -]/g, "").trim().slice(0, 40) || "Telix node";
const txtOf = (data) => Object.fromEntries((Array.isArray(data) ? data : [data]).map((b) => {
  const s = Buffer.isBuffer(b) || b instanceof Uint8Array ? Buffer.from(b).toString("utf8") : String(b);
  const i = s.indexOf("=");
  return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)];
}));

function ipv4s() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if ((a.family === "IPv4" || a.family === 4) && !a.internal) out.push(a.address);
    }
  }
  return out;
}

async function readBody(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {
    throw Object.assign(new Error("bad JSON"), { status: 400 });
  }
}

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

/**
 * Start Bonjour for a running node.
 * @returns {{ nearby(), control(req, res, path): boolean, stop() }}
 */
export async function startBonjour({ telix, name, version, role, network, port = 7071, host = "0.0.0.0", log }) {
  const mesh = telix.mesh;
  const { id: myId, spki: spkiBytes } = await mesh.identity();
  const mySpki = b64u(spkiBytes);
  const instance = `${label(name)} ${myId.slice(0, 6)}.${SERVICE}`;
  const hostName = `telix-${myId.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, "x")}.local`;

  const nearby = new Map();    // node ID -> { id, name, address, port, role, version, seen, noLanUntil }
  const replyTo = new Map();   // node ID -> { address, port, seen }: who sent us verified LAN signals
  const pending = new Map();   // rid -> incoming pairing request
  let outgoing = null;         // our own request to a nearby node
  let requestTimes = [];

  // ---------- the LAN endpoint ----------

  const post = async (peer, path, body, timeoutMs = 5_000) => {
    const r = await fetch(`http://${peer.address}:${peer.port}${path}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j;
  };

  const lan = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://lan");
      if (req.method === "POST" && url.pathname === "/telix/v1/signal") {
        const { from, body, port: theirPort } = await readBody(req);
        if (typeof from !== "string" || !ID_RE.test(from) || body?.kind !== "signal") return reply(res, 400, { error: "bad signal" });
        // Checked against from's key inside. Only once it checks out do we answer them the
        // same way, at the address it came from (they may not have shown up in mDNS yet).
        const address = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
        mesh.receiveLocalSignal(from, body, () => {
          if (Number.isInteger(theirPort) && theirPort > 0 && theirPort < 65536 && address) {
            replyTo.set(from, { address, port: theirPort, seen: Date.now() });
          }
        });
        return reply(res, 204);
      }
      if (req.method === "POST" && url.pathname === "/telix/v1/pair") return await onPairRequest(await readBody(req), res);
      const m = url.pathname.match(/^\/telix\/v1\/pair\/([A-Za-z0-9_-]{16,32})$/);
      if (req.method === "GET" && m) {
        const p = pending.get(m[1]);
        if (!p || p.from !== url.searchParams.get("id")) return reply(res, 404, { error: "no such request" });
        if (p.status === "accepted") {
          pending.delete(m[1]);
          return reply(res, 200, { status: "accepted", invite: p.invite });
        }
        return reply(res, 200, { status: p.status });
      }
      reply(res, 404, { error: "not found" });
    } catch (err) {
      reply(res, err.status ?? 500, { error: err.message });
    }
  });

  async function onPairRequest(b, res) {
    const now = Date.now();
    requestTimes = requestTimes.filter((t) => t > now - 60_000);
    if (requestTimes.length >= MAX_REQUESTS_PER_MIN) return reply(res, 429, { error: "too many pairing requests; try again in a minute" });
    requestTimes.push(now);
    for (const [rid, p] of pending) if (p.expires < now) pending.delete(rid);
    if (pending.size >= MAX_PENDING) return reply(res, 429, { error: "too many pairing requests waiting" });

    const { id, spki, nonce: nonceR } = b;
    if (typeof id !== "string" || !ID_RE.test(id) || typeof spki !== "string" || typeof nonceR !== "string" || nonceR.length > 64) {
      return reply(res, 400, { error: "bad request" });
    }
    let ok = false;
    try { ok = (await idFromSpki(fromB64u(spki))) === id; } catch { /* bad key */ }
    if (!ok) return reply(res, 400, { error: "key doesn't match node ID" });
    if (id === myId) return reply(res, 400, { error: "that's this node" });
    if (telix.relation(id)?.kind === "device") return reply(res, 409, { error: `already one of ${telix.state.owner || "your"} devices` });

    const who = label(typeof b.name === "string" ? b.name : "") || "a device";
    const nonceT = nonce();
    const rid = nonce();
    pending.set(rid, {
      rid, from: id, name: who, code: await pairCode(id, myId, nonceR, nonceT),
      expires: now + PAIR_TTL_MS, status: "pending", at: now,
    });
    log(`pair: "${who}" (${id.slice(0, 6)}) asks to join your devices. ` +
      `If that's yours, run here: telix node pair --accept <the code ${who} shows>`);
    reply(res, 200, { rid, id: myId, spki: mySpki, nonce: nonceT, name: telix.me.name });
  }

  const lanUp = await new Promise((resolve) => {
    lan.once("error", (err) => {
      log(`lan: can't listen on ${host}:${port} (${err.code ?? err.message}); nearby pairing and LAN signalling are off`);
      resolve(false);
    });
    lan.listen(port, host, () => resolve(true));
  });

  // ---------- mDNS: advertise and browse ----------

  const records = (ttl = TTL) => {
    const answers = [
      { name: SERVICE, type: "PTR", ttl, data: instance },
      { name: instance, type: "SRV", ttl, data: { port, target: hostName, priority: 0, weight: 0 } },
      { name: instance, type: "TXT", ttl, data: [`id=${myId}`, `v=${version}`, `role=${role}`, `net=${network}`] },
      ...ipv4s().map((ip) => ({ name: hostName, type: "A", ttl, data: ip })),
    ];
    return answers;
  };

  let md = null;
  if (lanUp) {
    try {
      md = mdns();
      md.on("error", (err) => log(`bonjour: ${err.message}`));
      md.on("query", (q) => {
        const asks = (n, ...types) => q.questions.some((x) => x.name.toLowerCase() === n.toLowerCase() && (types.includes(x.type) || x.type === "ANY"));
        if (asks(SERVICE, "PTR") || asks(instance, "SRV", "TXT") || asks(hostName, "A")) {
          md.respond({ answers: records() });
        } else if (asks(SERVICES_META, "PTR")) {
          md.respond({ answers: [{ name: SERVICES_META, type: "PTR", ttl: TTL, data: SERVICE }] });
        }
      });
      md.on("response", (r, rinfo) => onResponse(r, rinfo));
    } catch (err) {
      log(`bonjour: off (${err.message})`);
      md = null;
    }
  }

  function onResponse(r, rinfo) {
    const all = [...(r.answers ?? []), ...(r.additionals ?? [])];
    const instances = new Set(all.filter((a) => a.type === "PTR" && a.name === SERVICE).map((a) => a.data));
    for (const a of all) if ((a.type === "SRV" || a.type === "TXT") && a.name.endsWith(`.${SERVICE}`)) instances.add(a.name);
    for (const inst of instances) {
      const ptr = all.find((a) => a.type === "PTR" && a.name === SERVICE && a.data === inst);
      const txtRec = all.find((a) => a.type === "TXT" && a.name === inst);
      const srv = all.find((a) => a.type === "SRV" && a.name === inst);
      if (!txtRec) continue;
      const txt = txtOf(txtRec.data);
      if (!ID_RE.test(txt.id ?? "") || txt.id === myId) continue;
      if ((txt.net ?? "main") !== network) continue;
      const full = inst.slice(0, -(SERVICE.length + 1));
      const tail = ` ${txt.id.slice(0, 6)}`;
      const shown = full.endsWith(tail) ? full.slice(0, -tail.length) : full;
      if ((ptr?.ttl ?? txtRec.ttl) === 0) {       // goodbye
        if (nearby.delete(txt.id)) log(`nearby: ${shown} left`);
        continue;
      }
      const a = srv && all.find((x) => x.type === "A" && x.name === srv.data.target);
      const peer = {
        id: txt.id,
        name: shown,
        address: a?.data ?? rinfo.address,
        port: Number(srv?.data?.port) || 7071,
        role: txt.role ?? "peer",
        version: txt.v ?? "",
        seen: Date.now(),
      };
      const before = nearby.get(peer.id);
      nearby.set(peer.id, { ...before, ...peer });
      if (!before || before.address !== peer.address) {
        log(`nearby: ${peer.name} (${peer.id.slice(0, 6)}) at ${peer.address}${isMine(peer.id) ? " · one of your devices" : ""}`);
        preferLan(peer.id);
      }
    }
  }

  const browse = () => {
    const cutoff = Date.now() - FORGET_AFTER_MS;
    for (const [id, p] of nearby) if (p.seen < cutoff) nearby.delete(id);
    for (const [id, r] of replyTo) if (r.seen < cutoff) replyTo.delete(id);
    md?.query({ questions: [{ name: SERVICE, type: "PTR" }] });
    for (const p of nearby.values()) preferLan(p.id);
  };
  if (md) {
    md.respond({ answers: records() });                         // announce
    setTimeout(() => md?.respond({ answers: records() }), 1_000);
    setTimeout(browse, 500);
  }
  const timer = md ? setInterval(browse, BROWSE_EVERY_MS) : null;

  // ---------- LAN path ----------

  const isMine = (id) => telix.relation(id)?.kind === "device";

  // Signals to nearby nodes go straight to them over the LAN, not through the mesh or bridge.
  if (lanUp) {
    mesh.localSignal = (id, body) => {
      const r = replyTo.get(id);
      const p = nearby.get(id) ?? (r && r.seen > Date.now() - 60_000 ? { ...r, name: id.slice(0, 6) } : null);
      if (!p || (p.noLanUntil ?? 0) > Date.now()) return false;
      post(p, "/telix/v1/signal", { from: myId, body, port }).catch((err) => {
        const known = nearby.get(id);
        if (known) known.noLanUntil = Date.now() + NO_LAN_RETRY_MS;
        log(`lan: couldn't reach ${p.name} at ${p.address}:${p.port} (${err.message}); using the mesh for now`);
      });
      return true;
    };
  }

  /** Keep a direct thread to each of your own devices on this network. */
  function preferLan(id) {
    if (!lanUp || !isMine(id) || mesh.stopped) return;
    const e = mesh.links.get(id);
    if (e?.open) { e.keep = true; return; }
    if (e) return;  // already connecting
    const p = nearby.get(id);
    mesh.connect(id).then((ok) => {
      const link = mesh.links.get(id);
      if (ok && link) {
        link.keep = true;
        log(`lan: direct thread to ${telix.nameOf(id)} at ${p?.address ?? "?"}`);
      }
    });
  }
  telix.addEventListener("paired", () => { for (const id of nearby.keys()) preferLan(id); });

  // ---------- local control (telix node nearby / pair), on the status server ----------

  async function startOutgoing(to) {
    const q = String(to ?? "").trim().toLowerCase();
    if (!q) throw Object.assign(new Error("say which nearby node, e.g. telix node pair mymac"), { status: 400 });
    const matches = [...nearby.values()].filter((p) => p.name.toLowerCase() === q || p.id.toLowerCase().startsWith(q));
    if (!matches.length) throw Object.assign(new Error(`no nearby node called "${to}" (see telix node nearby)`), { status: 404 });
    if (matches.length > 1) throw Object.assign(new Error(`"${to}" matches ${matches.length} nodes; use the ID shown by telix node nearby`), { status: 409 });
    const peer = matches[0];
    if (isMine(peer.id)) throw Object.assign(new Error(`${peer.name} is already one of your devices`), { status: 409 });

    const nonceR = nonce();
    const r = await post(peer, "/telix/v1/pair", { id: myId, spki: mySpki, nonce: nonceR, name: telix.me.name });
    let ok = false;
    try { ok = r.id === peer.id && (await idFromSpki(fromB64u(r.spki))) === r.id; } catch { /* bad key */ }
    if (!ok || typeof r.nonce !== "string" || typeof r.rid !== "string") {
      throw Object.assign(new Error(`${peer.name} answered with a key that doesn't match its node ID; not pairing`), { status: 502 });
    }
    const code = await pairCode(myId, peer.id, nonceR, r.nonce);
    const out = { to: peer.name, id: peer.id, code, status: "waiting", expires: Date.now() + PAIR_TTL_MS };
    outgoing = out;
    log(`pair: asked ${peer.name} (${peer.id.slice(0, 6)}) to add this device; code ${code.slice(0, 3)} ${code.slice(3)}`);

    (async () => {
      while (outgoing === out && Date.now() < out.expires) {
        await new Promise((res) => setTimeout(res, 2_000));
        let s;
        try {
          const resp = await fetch(`http://${peer.address}:${peer.port}/telix/v1/pair/${r.rid}?id=${encodeURIComponent(myId)}`,
            { signal: AbortSignal.timeout(5_000) });
          s = await resp.json();
        } catch { continue; }
        if (s.status === "pending") continue;
        if (s.status !== "accepted" || s.invite?.inviter !== peer.id || typeof s.invite?.token !== "string") {
          out.status = "failed"; out.error = `${peer.name} didn't accept`; break;
        }
        out.status = "joining";
        try {
          const res = await telix.acceptInvite({ kind: "device", wireKind: "device", inviter: peer.id, token: s.invite.token, name: s.invite.name ?? peer.name });
          out.status = "paired";
          out.name = res.name;
          log(`joined your devices (with ${res.name}) over the local network`);
        } catch (err) {
          out.status = "failed"; out.error = err.message;
        }
        break;
      }
      if (out.status === "waiting") { out.status = "failed"; out.error = "nobody accepted within 2 minutes"; }
    })();
    return { to: peer.name, id: peer.id, code };
  }

  async function accept(codeIn) {
    const code = String(codeIn ?? "").replace(/\D/g, "");
    if (code.length !== 6) throw Object.assign(new Error("the code is 6 digits"), { status: 400 });
    const now = Date.now();
    const p = [...pending.values()].find((x) => x.code === code && x.expires > now && x.status === "pending");
    if (!p) throw Object.assign(new Error("no pairing request with that code (requests last 2 minutes)"), { status: 404 });
    const inv = telix.createInvite("device", "https://telix.tech/", { onlyFrom: p.from });
    p.invite = { inviter: myId, token: inv.token, name: telix.state.owner || telix.me.name };
    p.status = "accepted";
    log(`pair: accepted "${p.name}" (${p.from.slice(0, 6)})`);
    return { name: p.name, id: p.from };
  }

  return {
    port, lanUp,
    nearby: () => [...nearby.values()].map((p) => ({
      id: p.id, name: p.name, address: p.address, role: p.role, version: p.version,
      mine: isMine(p.id), linked: !!mesh.links.get(p.id)?.open, seenSecAgo: Math.round((Date.now() - p.seen) / 1000),
    })),
    /** Handles /nearby and /pair… on the status server. Returns false if it isn't ours. */
    async control(req, res, path) {
      try {
        if (req.method === "GET" && path === "/nearby") return reply(res, 200, { nearby: this.nearby(), lan: lanUp, port }), true;
        if (req.method === "POST" && path === "/pair") return reply(res, 200, await startOutgoing((await readBody(req)).to)), true;
        if (req.method === "GET" && path === "/pair/outgoing") return reply(res, 200, outgoing ?? { status: "none" }), true;
        if (req.method === "POST" && path === "/pair/accept") return reply(res, 200, await accept((await readBody(req)).code)), true;
        if (req.method === "GET" && path === "/pair/pending") {
          const now = Date.now();
          return reply(res, 200, { pending: [...pending.values()].filter((p) => p.expires > now && p.status === "pending")
            .map((p) => ({ name: p.name, id: p.from, secAgo: Math.round((now - p.at) / 1000) })) }), true;
        }
      } catch (err) {
        reply(res, err.status ?? 500, { error: err.message });
        return true;
      }
      return false;
    },
    stop() {
      clearInterval(timer);
      if (md) {
        md.respond({ answers: records(0) });   // goodbye
        setTimeout(() => md?.destroy(), 100);
      }
      lan.close();
      mesh.localSignal = null;
    },
  };
}

// Simulates a Telix network in memory: N peers join through a fake signaling
// server, build Kademlia tables over fake links, then route messages.
// Usage: node tests/sim.mjs [peers=200]
import { MeshCore } from "../client/mesh-core.js";
import { idFromSpki } from "../client/e2e.js";

const N = Number(process.argv[2] ?? 200);
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fake signaling server (same contract as the Worker) ----------
// Hands out a small sample (anchors first) instead of every peer, and tells
// watchers when the peers they watch come and go.
const SAMPLE = 24;
class FakeServer {
  constructor() { this.nodes = new Map(); this.signals = 0; }
  sample(id) {
    const all = [...this.nodes].filter(([p]) => p !== id).map(([p, n]) => ({ id: p, role: n.role }));
    const anchors = all.filter((p) => p.role === "anchor").sort(() => Math.random() - 0.5);
    const rest = all.filter((p) => p.role !== "anchor").sort(() => Math.random() - 0.5);
    return [...anchors.slice(0, 16), ...rest].slice(0, SAMPLE);
  }
  notify(id, online) {
    for (const [, n] of this.nodes) if (n.watch.has(id)) setImmediate(() => n.onPresence({ id, online }));
  }
  clientFor(id, role = "peer") {
    const srv = this;
    return {
      connect({ onSignal, onSample = () => {}, onPresence = () => {} }) {
        const n = { role, onSignal, onSample, onPresence, watch: new Set() };
        srv.nodes.set(id, n);
        srv.notify(id, true);
        return Promise.resolve({ peers: srv.sample(id) });
      },
      watch(ids) {
        const n = srv.nodes.get(id);
        if (!n) return;
        n.watch = new Set(ids);
        setImmediate(() => n.onPresence({ online: ids.filter((x) => srv.nodes.has(x)) }));
      },
      requestSample() {
        const n = srv.nodes.get(id);
        if (n) setImmediate(() => n.onSample(srv.sample(id)));
      },
      signal(to, env) {
        srv.signals++;
        const h = srv.nodes.get(to)?.onSignal;
        if (h) setImmediate(() => h(id, env));
      },
      close() { if (srv.nodes.delete(id)) srv.notify(id, false); },
    };
  }
}

// ---------- fake direct links (stand-in for WebRTC) ----------
class FakeNet {
  constructor() { this.responders = new Map(); }
  transportFor(self) {
    return { create: (peer, o) => new FakeLink(this, self, peer, o.initiator, o.sendSignal) };
  }
}
class FakeLink {
  constructor(net, self, peer, initiator, sendSignal) {
    Object.assign(this, { net, self, peer, initiator, sendSignal, remote: null, closed: false });
    if (initiator) setImmediate(() => !this.closed && sendSignal({ offer: true }));
  }
  async handleSignal(data) {
    if (this.closed) return;
    if (data?.offer && !this.initiator) {
      this.net.responders.set(`${this.peer}>${this.self}`, this);
      this.sendSignal({ answer: true });
    } else if (data?.answer && this.initiator && !this.remote) {
      const key = `${this.self}>${this.peer}`;
      const r = this.net.responders.get(key);
      if (!r || r.closed) return;
      this.net.responders.delete(key);
      this.remote = r; r.remote = this;
      setImmediate(() => { if (!this.closed && !r.closed) { r.onopen?.(); this.onopen?.(); } });
    }
  }
  send(s) {
    if (this.net.tap) this.net.tap(s);
    if (this.net.mutate) s = this.net.mutate(s, this.self);
    const r = this.remote;
    if (r && !this.closed) setImmediate(() => { if (!r.closed) r.onmessage?.(s); });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
    const r = this.remote;
    if (r) setImmediate(() => r.close());
  }
}

// ---------- helpers ----------
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => (c ? console.log("ok -", m) : fail(m));

function linkStats(nodes) {
  const counts = nodes.map((n) => n.neighbours().length);
  const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
  return { avg, min: Math.min(...counts), max: Math.max(...counts) };
}

async function routingTest(nodes, pairs, prefix = "m") {
  const inbox = new Map();
  const handlers = nodes.map((n) => {
    const h = (e) => inbox.set(e.detail.data, e.detail);
    n.addEventListener("message", h);
    return [n, h];
  });
  const sent = [];
  for (let i = 0; i < pairs; i++) {
    const a = nodes[Math.floor(Math.random() * nodes.length)];
    let b;
    do b = nodes[Math.floor(Math.random() * nodes.length)]; while (b === a);
    const token = `${prefix}${i}`;
    sent.push({ token, from: a.id, to: b.id });
    a.send(b.id, token);
  }
  const undeliv = [];
  const uh = nodes.map((n) => { const h = (e) => undeliv.push(e.detail.reason); n.addEventListener("undeliverable", h); return [n, h]; });
  for (let i = 0; i < 1000 && inbox.size < sent.length; i++) await sleep(10);
  uh.forEach(([n, h]) => n.removeEventListener("undeliverable", h));
  if (undeliv.length) console.log("  undeliverable:", undeliv.length, [...new Set(undeliv)]);
  const rej = nodes.reduce((a, n) => a + n.stats.rejected, 0);
  if (rej) console.log("  rejected by recipients:", rej);
  handlers.forEach(([n, h]) => n.removeEventListener("message", h));
  const got = sent.filter((s) => inbox.get(s.token)?.from === s.from);
  const hops = got.map((s) => inbox.get(s.token).hops);
  return {
    rate: got.length / sent.length,
    avgHops: hops.reduce((a, b) => a + b, 0) / hops.length,
    maxHops: Math.max(...hops),
    delivered: got.length,
  };
}

// ---------- run ----------
const opts = { k: 4, rpcTimeoutMs: 300, connectTimeoutMs: 800, extraIdleMs: Number(process.env.EXTRA_IDLE_MS ?? 120_000) };
const server = new FakeServer();
const net = new FakeNet();
const nodes = [];

async function join(srv, nt, o) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const id = await idFromSpki(spki);
  const m = new MeshCore(o);
  await m._boot({ id, server: srv.clientFor(id, m.role), transport: nt.transportFor(id),
                  identity: { privateKey: keys.privateKey, spki } });
  return m;
}

console.log(`Joining ${N} peers...`);
const t0 = Date.now();
for (let i = 0; i < N; i++) nodes.push(await join(server, net, opts));
for (const n of nodes) await n.maintain();
await tick();
console.log(`  joined in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const ls = linkStats(nodes);
console.log(`  links per peer: avg ${ls.avg.toFixed(1)}, min ${ls.min}, max ${ls.max} (full mesh would be ${N - 1})`);
const viaMesh = nodes.reduce((a, n) => a + n.stats.linksViaMesh, 0);
const viaServer = nodes.reduce((a, n) => a + n.stats.linksViaServer, 0);
console.log(`  links introduced via mesh: ${viaMesh}, via server: ${viaServer} (${((100 * viaMesh) / (viaMesh + viaServer)).toFixed(0)}% mesh)`);

ok(ls.min >= 1, "every peer has at least one link");
if (N >= 100) ok(ls.avg < N / 3, "peers keep far fewer links than a full mesh");
ok(viaMesh > viaServer, "most links are introduced through the mesh, not the server");

const r1 = await routingTest(nodes, 2000);
console.log(`  delivery ${(r1.rate * 100).toFixed(2)}%, avg hops ${r1.avgHops.toFixed(2)}, max ${r1.maxHops} (log2 N = ${Math.log2(N).toFixed(1)})`);
ok(r1.rate >= 0.99, "≥99% of 2000 random messages delivered");

// Churn: 20% of peers vanish, survivors repair their tables.
const gone = new Set();
while (gone.size < Math.floor(N * 0.2)) gone.add(nodes[Math.floor(Math.random() * N)]);
for (const n of gone) n.stop();
await sleep(50);
const alive = nodes.filter((n) => !gone.has(n));
for (const n of alive) await n.maintain();
await tick();

const ls2 = linkStats(alive);
console.log(`After 20% churn (${gone.size} peers left): links avg ${ls2.avg.toFixed(1)}, min ${ls2.min}`);
const r2 = await routingTest(alive, 2000);
console.log(`  delivery ${(r2.rate * 100).toFixed(2)}%, avg hops ${r2.avgHops.toFixed(2)}, max ${r2.maxHops}`);
ok(r2.rate >= 0.99, "≥99% delivered after churn + repair");

// ---------- attacks by relaying nodes ----------
console.log("Attacks by nodes that relay messages:");
// The first node to relay a sealed message (exactly one tamper per message).
const relayed = (raw, self) => {
  const m = JSON.parse(raw);
  return m.t === "route" && m.body?.kind === "sealed" && m.trace.length === 2 && m.trace[1] === self ? m : null;
};

// 1. Eavesdropping: no message content ever appears on any thread.
const wire = [];
net.tap = (raw) => wire.push(raw);
const r3 = await routingTest(alive, 500, "telix-secret-");
net.tap = null;
const leaked = wire.filter((w) => w.includes("telix-secret-")).length;
console.log(`  eavesdrop: ${wire.length} wire messages inspected, ${leaked} contained a message's text`);
ok(r3.rate >= 0.99 && leaked === 0, "message contents never visible on the wire");

// 2. Tampering: relays flip a byte of every ciphertext they forward.
const rej0 = alive.reduce((a, n) => a + n.stats.rejected, 0);
net.mutate = (raw, self) => {
  const m = relayed(raw, self);
  if (!m) return raw;
  m.body.ct = (m.body.ct[0] === "A" ? "B" : "A") + m.body.ct.slice(1);
  return JSON.stringify(m);
};
const r4 = await routingTest(alive, 500, "tamper-");
const rej1 = alive.reduce((a, n) => a + n.stats.rejected, 0);
console.log(`  tamper: ${r4.delivered}/500 delivered (all direct: max hops ${r4.maxHops}), ${rej1 - rej0} rejected`);
ok(r4.maxHops <= 1 && rej1 > rej0, "altered messages are rejected, never delivered");

// 3. Forgery: relays rewrite the sender to themselves.
net.mutate = (raw, self) => {
  const m = relayed(raw, self);
  if (!m) return raw;
  m.from = self;
  return JSON.stringify(m);
};
const r5 = await routingTest(alive, 500, "forge-");
console.log(`  forge sender: ${r5.delivered}/500 delivered (all direct: max hops ${r5.maxHops})`);
ok(r5.maxHops <= 1, "messages with a forged sender are rejected");
net.mutate = null;

// ---------- watched presence ----------
console.log("Presence (watch only your own devices):");
{
  const [a, b] = alive;
  const events = [];
  a.addEventListener("presence", (e) => events.push(e.detail));
  a.watch([b.id]);
  await sleep(20);
  ok(a.isOnline(b.id) && a.presence.has(b.id), "a watched peer shows as online");
  b.stop();
  await sleep(20);
  ok(!a.presence.has(b.id) && events.some((e) => e.id === b.id && e.online === false),
     "the watcher hears when it goes offline");
  const others = alive.slice(2, 12);
  ok(others.every((n) => !n.presence.size), "peers that don't watch it hear nothing");
  for (const n of alive.slice(2)) n.stop();
}

// ---------- anchors carry the load ----------
const A = Math.max(4, Math.round(N / 10));
const T = N - A;
console.log(`Anchors + tabs: ${A} anchors, ${T} browser tabs (role defaults)...`);
{
  const srv = new FakeServer();
  const nt = new FakeNet();
  const fast = { rpcTimeoutMs: 300, connectTimeoutMs: 800 };
  const anchors = [];
  for (let i = 0; i < A; i++) anchors.push(await join(srv, nt, { ...fast, role: "anchor" }));
  for (const n of anchors) await n.maintain();
  const tabs = [];
  for (let i = 0; i < T; i++) tabs.push(await join(srv, nt, { ...fast, role: "tab" }));
  const all = [...anchors, ...tabs];
  for (const n of all) await n.maintain();
  await tick();

  const ta = linkStats(tabs), an = linkStats(anchors);
  const tabAnchor = tabs.map((t) => t.neighbours().filter((p) => t.roles.get(p) === "anchor").length);
  console.log(`  links: tabs avg ${ta.avg.toFixed(1)} (max ${ta.max}), anchors avg ${an.avg.toFixed(1)}`);
  console.log(`  anchor threads per tab: min ${Math.min(...tabAnchor)}, avg ${(tabAnchor.reduce((a, b) => a + b, 0) / T).toFixed(1)}`);
  ok(ta.max <= 24, "no tab holds more than 24 threads");
  ok(Math.min(...tabAnchor) >= 1, "every tab keeps a thread to an anchor");

  for (const n of all) n.stats.relayed = 0;
  const r = await routingTest(all, 2000, "load-");
  const byA = anchors.reduce((a, n) => a + n.stats.relayed, 0);
  const byT = tabs.reduce((a, n) => a + n.stats.relayed, 0);
  const share = byA / Math.max(1, byA + byT);
  console.log(`  delivery ${(r.rate * 100).toFixed(2)}%, avg hops ${r.avgHops.toFixed(2)}; relays by anchors ${byA}, by tabs ${byT} (${(share * 100).toFixed(0)}% on anchors, ${((100 * A) / N).toFixed(0)}% of nodes)`);
  ok(r.rate >= 0.99, "≥99% delivered with anchors + tabs");
  ok(share > 0.5, "anchors relay most of the traffic");

  // A tab that loses every thread finds its way back through a fresh sample.
  const lonely = tabs[0];
  for (const e of [...lonely.links.values()]) lonely._drop(e);
  await lonely.maintain();
  ok(lonely.neighbours().length >= 1, "a cut-off tab rejoins via a fresh sample");
  for (const n of all) n.stop();
}

console.log("ALL PASSED");
process.exit(0);

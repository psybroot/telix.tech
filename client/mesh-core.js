// Telix mesh core: Kademlia-style routing over direct peer links.
//
// Environment-neutral. It needs two plug-ins:
//   server    – bootstrap + fallback signaling (the Cloudflare Worker in production)
//   transport – creates direct links to peers (WebRTC in the browser)
//
// Each peer keeps a bounded set of links (k per k-bucket) instead of linking
// to everyone. Messages hop greedily toward the target ID (XOR distance), so
// any peer can reach any other in ~log2(N) hops. Peers introduce each other
// through the mesh (signaling is routed over existing links), so the server
// is only needed to find the first few peers.
//
// End to end: app data is encrypted for the recipient and mesh-routed WebRTC
// signaling is signed (see e2e.js), so nodes that relay a message can't read,
// change or forge it.

import {
  RoutingTable, distance, bucketIndex, sortByDistance, randomIdInBucket,
} from "./kademlia.js";
import { E2E, MAX_AGE_MS } from "./e2e.js";

const DEFAULTS = {
  k: 4,                    // links per k-bucket
  alpha: 3,                // parallel queries per lookup round
  maxLinks: 48,            // hard cap on links (table + extras)
  maxHops: 24,             // drop messages that wander further than this
  bootstrapPeers: 3,       // peers to reach via the server on join
  lookupRounds: 8,
  rpcTimeoutMs: 4_000,
  keyTimeoutMs: 10_000,    // waiting for a peer's encryption card
  connectTimeoutMs: 12_000,
  bootstrapTimeoutMs: 5_000, // first links on join: give up on a silent peer sooner
  readyEarly: false,       // ready once the bridge answers; build threads in the background
  readyAfterLinks: false,  // ready once the first links are up; lookups finish in the background
  extraIdleMs: 120_000,    // close idle links that don't fit the table
  role: "peer",            // "anchor" (always-on node), "peer" (device) or "tab" (browser tab)
  anchorLinks: 2,          // threads to anchors we keep open even when idle
  sampleTimeoutMs: 3_000,  // waiting for a fresh sample from the bridge
};

// Sensible defaults per role. Anchors carry the load; tabs stay light and lean on them.
export const ROLE_DEFAULTS = {
  anchor: { k: 8, maxLinks: 256, bootstrapPeers: 6, anchorLinks: 4 },
  peer:   { k: 4, maxLinks: 64,  bootstrapPeers: 3, anchorLinks: 2 },
  tab:    { k: 2, maxLinks: 24,  bootstrapPeers: 3, anchorLinks: 3, readyEarly: true },
};
const ROLES = new Set(Object.keys(ROLE_DEFAULTS));
const asPeer = (p) => (typeof p === "string" ? { id: p, role: "peer" } : p);

const shuffle = (a) => {
  const r = [...a];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
};

export class MeshCore extends EventTarget {
  constructor(opts = {}) {
    super();
    const role = ROLES.has(opts.role) ? opts.role : DEFAULTS.role;
    this.opts = { ...DEFAULTS, ...ROLE_DEFAULTS[role], ...opts, role };
    this.role = role;
    this.roles = new Map();       // peerId -> role, as far as we've heard
    this.presence = new Set();    // watched peers the bridge says are online
    this._watching = [];
    this.id = null;
    this.links = new Map(); // peerId -> entry
    this.rpcs = new Map();  // rid -> resolve
    this.stats = { linksViaServer: 0, linksViaMesh: 0, linksViaLan: 0, relayed: 0, rejected: 0 };
    // Native nodes with Bonjour set this: localSignal(peerId, signedSignal) sends a
    // WebRTC offer/answer straight to a peer on the same network and returns true,
    // or returns false (not nearby) so it goes through the mesh or bridge as usual.
    this.localSignal = null;
    this.stopped = false;
    this.cardWaiters = new Map(); // peerId -> [resolve]
    this.outbox = new Map();      // message id -> { to, data } (one retry on a stale key)
  }

  // ======================= public API =======================

  /** Send app data, encrypted end to end, to any peer in the network.
   *  Returns false if we have no threads at all; otherwise delivery is
   *  best-effort and failures fire an "undeliverable" event. */
  send(to, data) {
    if (this.stopped || !this.e2e || to === this.id) return false;
    if (!this.neighbours().length) return false;
    this._sendSealed(to, data, true).catch(() => {});
    return true;
  }

  /** Every peer we know is online: the bridge's sample, watched peers, our own threads. */
  knownPeers() {
    return [...new Set([...(this._serverPeers ?? []), ...this.presence, ...this.neighbours()])];
  }

  /** Is this peer online, as far as we can tell (watched or linked)? */
  isOnline(id) {
    return this.presence.has(id) || !!this._openLink(id);
  }

  /** Ask the bridge to tell us when these peers come and go (our devices, contacts). */
  watch(ids) {
    this._watching = [...new Set(ids)].filter((x) => typeof x === "string" && x !== this.id);
    for (const id of [...this.presence]) if (!this._watching.includes(id)) this.presence.delete(id);
    this.server?.watch?.(this._watching);
  }

  /** Anchors we know of. */
  anchors() {
    return [...this.roles].filter(([, r]) => r === "anchor").map(([id]) => id);
  }

  /** IDs of peers we have a direct link to. */
  neighbours() {
    return [...this.links.values()].filter((e) => e.open).map((e) => e.id);
  }

  /** Iterative Kademlia lookup: the k peers closest to `target`, with routes to them. */
  async lookup(target) {
    const { k, alpha, lookupRounds, maxHops } = this.opts;
    const seen = new Map(); // id -> source route
    for (const id of this.neighbours()) seen.set(id, [id]);
    const queried = new Set();

    for (let round = 0; round < lookupRounds; round++) {
      const ask = sortByDistance([...seen.keys()], target)
        .slice(0, k)
        .filter((id) => !queried.has(id))
        .slice(0, alpha);
      if (!ask.length) break;

      await Promise.all(ask.map(async (id) => {
        queried.add(id);
        const res = await this._findRpc(seen.get(id), target);
        if (!res) {
          if (!this._openLink(id)) seen.delete(id);
          return;
        }
        for (const p of res.peers) {
          if (p === this.id || typeof p !== "string") continue;
          const r = res.roles?.[p];
          if (ROLES.has(r) && !this.roles.has(p)) this.roles.set(p, r);
          const path = this._openLink(p) ? [p] : [...res.pathTo, p];
          const old = seen.get(p);
          if (path.length <= maxHops && (!old || path.length < old.length)) seen.set(p, path);
        }
      }));
    }
    return { closest: sortByDistance([...seen.keys()], target).slice(0, k), seen };
  }

  /** Fill gaps in the routing table and drop idle extra links. Call periodically. */
  async maintain() {
    await this._refresh(false);
  }

  /** Open a direct link to a peer (normally done automatically). */
  connect(id, { path = null, useServer = false, timeoutMs } = {}) {
    if (this.stopped || id === this.id) return Promise.resolve(false);
    const existing = this.links.get(id);
    if (existing) return existing.ready;
    return this._newEntry(id, { initiator: true, path, useServer, timeoutMs }).ready;
  }

  /** A signed signal that arrived over the local network (see localSignal). It's checked
   *  against the sender's key exactly like one routed through the mesh.
   *  onVerified() runs once the signature checks out, before the signal is acted on
   *  (so the sender's LAN address can be trusted for the reply). */
  receiveLocalSignal(from, body, onVerified = null) {
    if (this.stopped || typeof from !== "string" || body?.kind !== "signal") return;
    this._onSignedSignal({ from, body }, null, onVerified, true).catch(() => {});
  }

  stop() {
    this.stopped = true;
    for (const e of [...this.links.values()]) this._drop(e);
    this.server?.close();
  }

  // ======================= boot =======================

  /**
   * @param {{ id, server, transport, identity: { privateKey: CryptoKey, spki: Uint8Array },
   *   beforeLinks?: Promise }} o  beforeLinks: anything links need first (ICE servers), fetched
   *   in parallel with the bridge connection.
   */
  async _boot({ id, server, transport, identity, beforeLinks = null }) {
    this.id = id;
    this.e2e = await E2E.create({ id, ...identity });
    this.server = server;
    this.transport = transport;
    this.table = new RoutingTable(id, this.opts.k);

    this._progress("bridge");
    if (server) {
      const [welcome] = await Promise.all([
        server.connect({
          onSignal: (from, env) => this._onSignal(from, env, { viaServer: true, replyPath: null }),
          onSample: (peers) => this._onSample(peers),
          onPresence: (msg) => this._onPresence(msg),
          // Another tab or copy with this identity took over the bridge: stand down.
          onReplaced: () => this.dispatchEvent(new CustomEvent("replaced")),
        }),
        beforeLinks,
      ]);
      this._setSample(welcome.peers);
    } else {
      await beforeLinks;
    }
    const build = async () => {
      await this._bootstrap();
      await this._refresh(true);
      this._progress("linked");
    };
    if (this.opts.readyEarly && server) {
      // The bridge already gives presence for our devices and contacts, and threads for a
      // drop open on demand, so there's nothing to wait for: build the web in the background.
      this.built = build().catch(() => {});
    } else if (this.opts.readyAfterLinks && server) {
      // Native nodes: ready once the first links are up. The lookups that fill the routing
      // table follow in the background, so peers that left recently (each unanswered lookup
      // waits rpcTimeoutMs) can't hold up the start.
      await this._bootstrap();
      this.built = this._refresh(true).then(() => this._progress("linked")).catch(() => {});
    } else {
      await build();
      this.built = Promise.resolve();
    }
    this.dispatchEvent(new CustomEvent("ready", { detail: { peerId: id } }));
  }

  /** Start-up progress for a UI: "bridge", then "linking" ({ linked, want }), then "linked". */
  _progress(stage, extra = {}) {
    this.dispatchEvent(new CustomEvent("progress", { detail: { stage, ...extra } }));
  }

  _setSample(peers) {
    const list = (Array.isArray(peers) ? peers : []).map(asPeer)
      .filter((p) => p && typeof p.id === "string" && p.id !== this.id);
    for (const p of list) if (ROLES.has(p.role)) this.roles.set(p.id, p.role);
    this._serverPeers = list.map((p) => p.id);
  }

  _onSample(peers) {
    this._setSample(peers);
    const waiters = this._sampleWaiters ?? [];
    this._sampleWaiters = [];
    waiters.forEach((r) => r(true));
    this.dispatchEvent(new CustomEvent("peers", { detail: { peers: this.knownPeers() } }));
  }

  _onPresence(msg) {
    if (!msg) return;
    if (Array.isArray(msg.online)) {
      this.presence = new Set(msg.online.filter((x) => this._watching.includes(x)));
      this.dispatchEvent(new CustomEvent("presence", { detail: { online: [...this.presence] } }));
    } else if (typeof msg.id === "string") {
      if (msg.online) this.presence.add(msg.id);
      else this.presence.delete(msg.id);
      this.dispatchEvent(new CustomEvent("presence", { detail: { id: msg.id, online: !!msg.online } }));
    }
  }

  /** Ask the bridge for a fresh sample (we lost every thread) and wait briefly. */
  _freshSample() {
    if (!this.server?.requestSample) return Promise.resolve(false);
    return new Promise((resolve) => {
      (this._sampleWaiters ??= []).push(resolve);
      this.server.requestSample();
      setTimeout(() => resolve(false), this.opts.sampleTimeoutMs);
    });
  }

  /** Link to a few peers via the server, anchors first, trying others if some refuse. */
  async _bootstrap() {
    const want = this.opts.bootstrapPeers;
    const pool = this._serverPeers ?? [];
    const isAnchor = (p) => this.roles.get(p) === "anchor";
    const candidates = [...shuffle(pool.filter(isAnchor)), ...shuffle(pool.filter((p) => !isAnchor(p)))];
    let linked = this.neighbours().length;
    this._progress("linking", { linked, want });
    while (linked < want && candidates.length && !this.stopped) {
      const batch = candidates.splice(0, want - linked);
      await Promise.all(batch.map((p) =>
        this.connect(p, { useServer: true, timeoutMs: this.opts.bootstrapTimeoutMs }).then((ok) => {
          if (ok) this._progress("linking", { linked: Math.min(++linked, want), want });
        })));
    }
  }

  async _refresh(all) {
    if (this.stopped) return;
    if (!this.neighbours().length) { // cut off — start over with a fresh sample
      await this._freshSample();
      await this._bootstrap();
    }
    await this._lookupAndFill(this.id); // neighbourhood
    const deepest = this.table.deepest();
    for (let i = 0; i <= deepest; i++) {
      if (this.stopped) return;
      if (all || this.table.buckets[i].length < this.opts.k) {
        await this._lookupAndFill(randomIdInBucket(this.id, i));
      }
    }
    await this._keepAnchors();
    this._pruneExtras();
  }

  /** Keep a few threads to anchors open, so we always have a strong way in. */
  async _keepAnchors() {
    if (this.stopped) return;
    const want = this.opts.anchorLinks;
    const linked = [...this.links.values()].filter((e) => this.roles.get(e.id) === "anchor");
    for (const e of linked) if (e.open) e.pinned = true;
    let have = linked.length;
    if (have >= want) return;
    const pending = [];
    for (const id of shuffle(this.anchors())) {
      if (have >= want) break;
      if (this.links.has(id) || id === this.id) continue;
      have++;
      pending.push(this.connect(id).then((ok) => {
        const e = this._openLink(id);
        if (ok && e) e.pinned = true;
      }));
    }
    await Promise.all(pending);
  }

  async _lookupAndFill(target) {
    const { seen } = await this.lookup(target);
    const pending = [];
    for (const id of sortByDistance([...seen.keys()], target)) {
      if (this.links.size >= this.opts.maxLinks) break;
      if (!this.links.has(id) && this._wantsLink(id)) {
        pending.push(this.connect(id, { path: seen.get(id) }));
      }
    }
    await Promise.all(pending);
  }

  // ======================= routing =======================

  _route(to, body, src = null) {
    if (this.stopped || !this.id) return false;
    const msg = { t: "route", to, from: this.id, trace: [this.id], src: src ? [...src] : [], body };
    return this._forward(msg);
  }

  _forward(msg) {
    if (msg.trace.length > this.opts.maxHops) return false;
    let hop = null;
    while (msg.src.length && !hop) {
      const h = msg.src.shift();
      if (h !== this.id) hop = h;
    }
    let entry = hop ? this._openLink(hop) : null;
    if (!entry) {
      msg.src = [];
      entry = this._greedy(msg.to);
    }
    if (!entry) return false;
    this._sendLink(entry, msg);
    return true;
  }

  /** Direct link if we have one, else the neighbour strictly closer to the target. */
  _greedy(target) {
    const direct = this._openLink(target);
    if (direct) return direct;
    const own = distance(this.id, target);
    let best = null, bestD = own;
    let anchor = null, anchorD = own;
    for (const e of this.links.values()) {
      if (!e.open) continue;
      const d = distance(e.id, target);
      if (d < bestD) { best = e; bestD = d; }
      if (d < anchorD && this.roles.get(e.id) === "anchor") { anchor = e; anchorD = d; }
    }
    // Tabs hand traffic to anchors when an anchor still gets it closer.
    return (this.role === "tab" && anchor) || best;
  }

  _onRoute(msg) {
    if (!msg || typeof msg.to !== "string" || typeof msg.from !== "string"
        || !Array.isArray(msg.trace) || !Array.isArray(msg.src) || !msg.body) return;
    if (msg.to === this.id) return this._deliver(msg);
    msg.trace.push(this.id);
    if (this._forward(msg)) this.stats.relayed++;
  }

  _deliver(msg) {
    const { body, from } = msg;
    const replyPath = [...msg.trace].reverse(); // back the way it came
    switch (body.kind) {
      case "sealed":
        this._onSealed(msg, replyPath);
        break;
      case "card-req":
      case "card":
        this._onCard(msg, replyPath);
        break;
      case "find": {
        const peers = sortByDistance(this.neighbours().filter((p) => p !== from), body.target)
          .slice(0, this.opts.k);
        const roles = {};
        for (const p of peers) if (this.roles.has(p)) roles[p] = this.roles.get(p);
        this._route(from, { kind: "found", rid: body.rid, peers, roles }, replyPath);
        break;
      }
      case "found":
        this.rpcs.get(body.rid)?.({
          peers: Array.isArray(body.peers) ? body.peers : [],
          roles: body.roles && typeof body.roles === "object" ? body.roles : {},
          pathTo: replyPath,
        });
        break;
      case "signal":
        this._onSignedSignal(msg, replyPath);
        break;
    }
  }

  // ======================= end-to-end =======================

  async _sendSealed(to, data, retry) {
    const peer = await this._peerKey(to);
    if (!peer) {
      this.dispatchEvent(new CustomEvent("undeliverable", { detail: { to, reason: "no-key" } }));
      return;
    }
    const mid = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const { iv, ct } = await this.e2e.seal(peer, to, mid, data);
    if (retry) {
      this.outbox.set(mid, { to, data });
      setTimeout(() => this.outbox.delete(mid), 15_000);
    }
    const body = { kind: "sealed", mid, card: this.e2e.card, for: peer.dh.slice(0, 16), iv, ct };
    if (!this._route(to, body)) {
      this.dispatchEvent(new CustomEvent("undeliverable", { detail: { to, reason: "no-route" } }));
    }
  }

  /** The recipient's verified card, asking them for it over the mesh if needed. */
  _peerKey(to) {
    const known = this.e2e.peers.get(to);
    if (known) return Promise.resolve(known);
    return new Promise((resolve) => {
      const waiting = this.cardWaiters.get(to);
      if (waiting) return waiting.list.push(resolve);
      const w = { list: [resolve], timer: setTimeout(() => this._resolveCard(to, null), this.opts.keyTimeoutMs) };
      this.cardWaiters.set(to, w);
      if (!this._route(to, { kind: "card-req", card: this.e2e.card })) this._resolveCard(to, null);
    });
  }

  _resolveCard(id, peer) {
    const w = this.cardWaiters.get(id);
    if (!w) return;
    clearTimeout(w.timer);
    this.cardWaiters.delete(id);
    w.list.forEach((r) => r(peer));
  }

  async _onCard(msg, replyPath) {
    const { from, body } = msg;
    const peer = await this.e2e.acceptCard(from, body.card);
    if (!peer) { this.stats.rejected++; return; }
    if (body.kind === "card-req") {
      this._route(from, { kind: "card", card: this.e2e.card }, replyPath);
    }
    this._resolveCard(from, peer);
    // They told us our key for them was stale: resend once with the new one.
    const pending = typeof body.nack === "string" && this.outbox.get(body.nack);
    if (pending && pending.to === from) {
      this.outbox.delete(body.nack);
      this._sendSealed(from, pending.data, false).catch(() => {});
    }
  }

  async _onSealed(msg, replyPath) {
    const { from, body } = msg;
    if (typeof body.mid !== "string" || typeof body.iv !== "string" || typeof body.ct !== "string") return;
    // The card proves who `from` is; only they (or we) hold keys that decrypt.
    const peer = await this.e2e.acceptCard(from, body.card);
    if (!peer) { this.stats.rejected++; return; }
    if (body.for !== this.e2e.card.dh.slice(0, 16)) {
      // Encrypted to an older key of ours (we restarted): send our card back.
      this._route(from, { kind: "card", card: this.e2e.card, nack: body.mid }, replyPath);
      return;
    }
    const data = await this.e2e.open(peer, from, body.mid, body.iv, body.ct);
    if (data === undefined) { this.stats.rejected++; return; }
    this.dispatchEvent(new CustomEvent("message", {
      detail: { from, data, hops: msg.trace.length },
    }));
  }

  /** WebRTC offers/answers routed through other nodes are signed, so a relay
   *  can't swap in its own fingerprint and sit in the middle of the thread. */
  async _signedSignal(to, env) {
    const ts = Date.now();
    const sig = await this.e2e.sign(JSON.stringify(["telix-signal", this.id, to, ts, env]));
    return { kind: "signal", env, ts, spki: this.e2e.spki, sig };
  }

  async _onSignedSignal(msg, replyPath, onVerified = null, viaLan = false) {
    const { from, body } = msg;
    if (typeof body.ts !== "number" || Math.abs(Date.now() - body.ts) > MAX_AGE_MS) return;
    const text = JSON.stringify(["telix-signal", from, this.id, body.ts, body.env]);
    if (!(await this.e2e.verify(from, body.spki, text, body.sig))) { this.stats.rejected++; return; }
    onVerified?.();
    this._onSignal(from, body.env, { viaServer: false, replyPath, viaLan });
  }

  _findRpc(path, target) {
    const rid = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        this.rpcs.delete(rid);
        resolve(v);
      };
      const timer = setTimeout(() => done(null), this.opts.rpcTimeoutMs);
      this.rpcs.set(rid, done);
      if (!this._route(path.at(-1), { kind: "find", rid, target }, path)) done(null);
    });
  }

  // ======================= links =======================

  _openLink(id) {
    const e = this.links.get(id);
    return e && e.open ? e : null;
  }

  /** Would this peer fill a gap in our table (counting links still connecting)? */
  _wantsLink(id) {
    const i = bucketIndex(this.id, id);
    if (i < 0) return false;
    let n = this.table.buckets[i].length;
    for (const e of this.links.values()) {
      if (!e.open && bucketIndex(this.id, e.id) === i) n++;
    }
    return n < this.opts.k;
  }

  /** Accept if it fills a table gap or we're under the cap; else make room by
   *  closing the least-recently-used extra link (so newcomers are never stranded). */
  _canAccept(id) {
    if (this.links.size < this.opts.maxLinks) return true;
    let lru = null;
    for (const e of this.links.values()) {
      if (e.open && e.extra && !e.pinned && (!lru || e.lastUsed < lru.lastUsed)) lru = e;
    }
    if (!lru) return false;
    this._drop(lru);
    return true;
  }

  _newEntry(id, { initiator, path, useServer, timeoutMs }) {
    const entry = {
      id, initiator, path, useServer, triedServer: useServer,
      open: false, dead: false, extra: false, lastUsed: Date.now(),
    };
    entry.ready = new Promise((r) => { entry.resolve = r; });
    this.links.set(id, entry);
    entry.link = this.transport.create(id, {
      initiator,
      sendSignal: (data) => this._sendSignal(entry, { init: initiator, data }),
    });
    entry.link.onopen = () => this._onOpen(entry);
    entry.link.onclose = () => this._onClose(entry);
    entry.link.onmessage = (s) => this._onLinkMessage(entry, s);
    entry.timer = setTimeout(() => this._onConnectTimeout(entry), timeoutMs ?? this.opts.connectTimeoutMs);
    return entry;
  }

  _onConnectTimeout(entry) {
    if (entry.open || entry.dead) return;
    this._discard(entry);
    // Mesh introduction failed — retry once through the server.
    if (entry.initiator && !entry.triedServer && this.server && !this.stopped) {
      const retry = this._newEntry(entry.id, { initiator: true, path: null, useServer: true });
      retry.ready.then(entry.resolve);
    } else {
      entry.resolve(false);
    }
  }

  async _sendSignal(entry, env) {
    if (entry.dead || this.stopped) return;
    if (!entry.useServer) {
      const body = await this._signedSignal(entry.id, env);
      if (entry.dead || this.stopped) return;
      if (this.localSignal?.(entry.id, body)) { entry.viaLan = true; return; }
      if (this._route(entry.id, body, entry.path)) return;
      if (!this.server) return;
      entry.useServer = entry.triedServer = true;
    }
    this.server?.signal(entry.id, env); // the bridge authenticates both ends itself
  }

  _onSignal(from, env, { viaServer, replyPath, viaLan = false }) {
    if (this.stopped || from === this.id || !env) return;
    let entry = this.links.get(from);

    if (env.reject) {
      if (entry && entry.initiator && !entry.open) {
        this._discard(entry);
        entry.resolve(false);
      }
      return;
    }

    if (env.init) {
      if (entry && entry.initiator && entry.open) {
        this._drop(entry); // they lost the link and are reconnecting
        entry = null;
      }
      if (entry && entry.initiator) {
        // Both sides dialled at once. An offer over the local network beats one that
        // isn't (it works even when the internet doesn't); otherwise lower ID keeps its offer.
        // Both sides apply the same rule, so exactly one offer survives.
        const mineLan = !!entry.viaLan;
        if (mineLan !== viaLan ? mineLan : this.id < from) return;
        const mine = entry;
        this._discard(mine);
        entry = this._accept(from, viaServer, replyPath);
        if (entry) entry.ready.then(mine.resolve);
        else { mine.resolve(false); return; }
      } else if (!entry) {
        entry = this._accept(from, viaServer, replyPath);
        if (!entry) {
          const reject = { reject: true };
          if (viaServer) this.server?.signal(from, reject);
          else this._signedSignal(from, reject).then((b) => this._route(from, b, replyPath));
          return;
        }
      }
    } else if (!entry || !entry.initiator) {
      return; // stale answer for a link we no longer have
    }
    entry.link.handleSignal(env.data);
  }

  _accept(from, viaServer, replyPath) {
    if (!this._canAccept(from)) return null;
    return this._newEntry(from, {
      initiator: false,
      path: viaServer ? null : replyPath,
      useServer: viaServer,
    });
  }

  _onOpen(entry) {
    if (entry.dead || entry.open) return;
    clearTimeout(entry.timer);
    entry.open = true;
    entry.lastUsed = Date.now();
    entry.extra = !this.table.add(entry.id);
    if (entry.useServer) this.stats.linksViaServer++;
    else if (entry.viaLan) this.stats.linksViaLan++;
    else this.stats.linksViaMesh++;
    this._sendLink(entry, { t: "hello", role: this.role });
    this.dispatchEvent(new CustomEvent("peer", { detail: { peerId: entry.id } }));
    entry.resolve(true);
  }

  _onClose(entry) {
    if (entry.dead) return;
    entry.dead = true;
    clearTimeout(entry.timer);
    if (this.links.get(entry.id) === entry) this.links.delete(entry.id);
    if (!entry.open) return entry.resolve(false);
    this.table.remove(entry.id);
    this.dispatchEvent(new CustomEvent("peer-left", { detail: { peerId: entry.id } }));
    this._promoteExtras();
  }

  /** Close a link and run normal departure handling. */
  _drop(entry) {
    entry.link.close();
    this._onClose(entry);
  }

  /** Close a link silently (superseded or timed out). */
  _discard(entry) {
    entry.dead = true;
    clearTimeout(entry.timer);
    if (this.links.get(entry.id) === entry) this.links.delete(entry.id);
    if (entry.open) this.table.remove(entry.id);
    entry.link.close();
  }

  _promoteExtras() {
    for (const e of this.links.values()) {
      if (e.open && e.extra && this.table.add(e.id)) e.extra = false;
    }
  }

  /** Keep the thread to this peer from being closed as idle while something is under
   *  way that may be quiet for a while (an AI answer still being worked out). Works
   *  across reconnects. Returns release(); call it when done. */
  hold(id) {
    const touch = () => { const e = this.links.get(id); if (e) e.lastUsed = Date.now(); };
    touch();
    const timer = setInterval(touch, Math.max(1_000, Math.floor(this.opts.extraIdleMs / 4)));
    let released = false;
    return () => { if (!released) { released = true; clearInterval(timer); touch(); } };
  }

  _pruneExtras() {
    const cutoff = Date.now() - this.opts.extraIdleMs;
    for (const e of [...this.links.values()]) {
      if (e.open && e.extra && !e.pinned && !e.keep && e.lastUsed < cutoff) this._drop(e);
    }
  }

  _sendLink(entry, msg) {
    entry.lastUsed = Date.now();
    entry.link.send(JSON.stringify(msg));
  }

  _onLinkMessage(entry, raw) {
    if (this.stopped) return;
    entry.lastUsed = Date.now();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.t === "route") this._onRoute(msg);
    else if (msg?.t === "hello" && ROLES.has(msg.role)) {
      this.roles.set(entry.id, msg.role);
      if (msg.role === "anchor") {
        const pinned = [...this.links.values()].filter((e) => e.pinned).length;
        if (pinned < this.opts.anchorLinks) entry.pinned = true;
      }
    }
  }
}

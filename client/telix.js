// Telix browser client.
//
//   import { Mesh } from "./telix.js";
//   const keys = await Mesh.generateKeys();               // persist in IndexedDB
//   const mesh = new Mesh({ url: "https://telix-signal.<you>.workers.dev",
//                           network: "demo", keys });
//   mesh.addEventListener("message", (e) => console.log(e.detail.from, e.detail.data));
//   await mesh.start();
//   mesh.send(somePeerId, { hello: "world" });            // routed across the mesh
//
// Each tab links to a bounded set of peers (Kademlia k-buckets) and routes
// everything else in ~log2(N) hops. The Worker is only used to find the
// first few peers; later introductions happen over the mesh itself.

import { MeshCore } from "./mesh-core.js";
import { b64u } from "./kademlia.js";

/** Warn when this device's clock is further than this from Cloudflare's. Messages
 *  between devices are rejected once clocks differ by 5 minutes (MAX_AGE_MS in e2e.js). */
export const CLOCK_WARN_MS = 60_000;
const CLOCK_CHECK_EVERY_MS = 60 * 60_000;

/** "7 minutes ahead", "2 minutes behind", "45 seconds ahead". */
export function describeClockOffset(offsetMs) {
  const s = Math.round(Math.abs(offsetMs) / 1000);
  const amount = s >= 120 ? `${Math.round(s / 60)} minutes` : `${s} seconds`;
  return `${amount} ${offsetMs < 0 ? "ahead" : "behind"}`;
}

export class Mesh extends MeshCore {
  /** Non-extractable private key: can be stored in IndexedDB but never read out. */
  static generateKeys() {
    return crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
  }

  /**
   * @param {object} o
   * @param {string} o.url              signaling Worker URL
   * @param {string} o.network          network name
   * @param {CryptoKeyPair} o.keys      ECDSA P-256 key pair
   * @param {Function} [o.RTCPeerConnection]  override (e.g. node-datachannel in Node.js)
   * @param {object} [o.rtcConfig]      extra RTCPeerConnection config
   */
  constructor({
    url, network, keys, maintainEveryMs = 60_000,
    RTCPeerConnection = globalThis.RTCPeerConnection, rtcConfig = {}, mapIceServers = null, ...opts
  }) {
    // Browser tabs come and go, so by default they keep few threads and lean on anchors.
    super({ role: typeof document !== "undefined" ? "tab" : "peer", ...opts });
    this.url = url;
    this.network = network;
    this.keys = keys;
    this.maintainEveryMs = maintainEveryMs;
    this.RTCPeerConnection = RTCPeerConnection;
    this.rtcConfig = rtcConfig;
    this.mapIceServers = mapIceServers; // e.g. resolve STUN/TURN names over DoH (native nodes)
  }

  get peerId() {
    return this.id;
  }

  /** This node's ID (from its public key). Known before start(), with no network. */
  async identity() {
    if (!this._identity) {
      const spki = new Uint8Array(await crypto.subtle.exportKey("spki", this.keys.publicKey));
      const id = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", spki)).slice(0, 16));
      this._identity = { id, spki };
    }
    return this._identity;
  }

  async start() {
    const { id, spki } = await this.identity();
    this.id ??= id;
    // ICE servers (STUN/TURN) and the bridge connection are fetched in parallel;
    // links only need the ICE servers once the bridge has welcomed us.
    const transport = new WebRTCTransport([], this.RTCPeerConnection, this.rtcConfig);
    const ice = this.#fetchIce().then(async ({ iceServers }) => {
      if (this.mapIceServers) iceServers = await this.mapIceServers(iceServers);
      this.iceServers = iceServers;
      transport.config.iceServers = iceServers;
    });
    const server = new SignalServer({ url: this.url, network: this.network, keys: this.keys, id, spki, role: this.opts.role });
    await this._boot({ id, server, transport, identity: { privateKey: this.keys.privateKey, spki }, beforeLinks: ice });
    this.maintainTimer = setInterval(() => this.maintain().catch(() => {}), this.maintainEveryMs);
    this.clockTimer = setInterval(() => this.#fetchIce().catch(() => {}), CLOCK_CHECK_EVERY_MS);
  }

  stop() {
    clearInterval(this.maintainTimer);
    clearInterval(this.clockTimer);
    super.stop();
  }

  /**
   * How far this device's clock is from Cloudflare's, in ms: positive = this
   * clock is behind. null until the bridge has answered. A "clock" event
   * ({ offsetMs, skewed }) follows every check; skewed means the offset is over
   * CLOCK_WARN_MS and Drops, texts and AI between devices may fail.
   */
  clockOffsetMs = null;

  get clockSkewed() {
    return this.clockOffsetMs !== null && Math.abs(this.clockOffsetMs) > CLOCK_WARN_MS;
  }

  async #fetchIce() {
    const t0 = Date.now();
    const res = await fetch(new URL("/ice", this.url), { cache: "no-store" }).then((r) => r.json());
    const t1 = Date.now();
    if (typeof res.time === "number") {
      // The bridge read its clock roughly halfway through the round trip.
      this.clockOffsetMs = Math.round(res.time - (t0 + t1) / 2);
      this.dispatchEvent(new CustomEvent("clock", { detail: { offsetMs: this.clockOffsetMs, skewed: this.clockSkewed } }));
    }
    return res;
  }
}

// ---------- signaling server client (Cloudflare Worker) ----------

/** Close code the bridge uses when the same identity connects again elsewhere. */
export const REPLACED_CODE = 4000;

export class SignalServer {
  constructor({ url, network, keys, id, spki, role = "peer" }) {
    Object.assign(this, { url, network, keys, id, spki, role });
    this.closed = false;
    this.retryMs = 1_000;
    this.watching = [];
  }

  /** Resolves with the first welcome ({ peers: [{ id, role }] }). Reconnects with
   *  backoff if the socket drops. onSample: a fresh starting sample of peers.
   *  onPresence: { online: [...] } for a whole watch list, or { id, online }.
   *  onReplaced: the bridge dropped us because this same identity connected again
   *  (another tab or copy); we stop reconnecting, or the two would take turns forever. */
  connect({ onSignal, onSample = () => {}, onPresence = () => {}, onReplaced = () => {} }) {
    return new Promise((resolve, reject) => {
      let first = true;
      const open = () => {
        const wsUrl = new URL(`/net/${this.network}/ws`, this.url);
        wsUrl.protocol = wsUrl.protocol.replace("http", "ws");
        wsUrl.searchParams.set("peer", this.id);
        wsUrl.searchParams.set("pub", b64u(this.spki));
        wsUrl.searchParams.set("role", this.role);

        const ws = (this.ws = new WebSocket(wsUrl));
        ws.onmessage = async (e) => {
          const msg = JSON.parse(e.data);
          switch (msg.type) {
            case "challenge": {
              const sig = await crypto.subtle.sign(
                { name: "ECDSA", hash: "SHA-256" },
                this.keys.privateKey,
                new TextEncoder().encode(`telix-auth:${msg.nonce}`),
              );
              this.#send({ type: "auth", sig: b64u(sig) });
              break;
            }
            case "welcome": {
              this.retryMs = 1_000;
              const peers = Array.isArray(msg.peers) ? msg.peers : [];
              if (first) { first = false; resolve({ peers }); }
              else onSample(peers);
              if (this.watching.length) this.#send({ type: "watch", ids: this.watching }); // after a reconnect
              if (this.nearbyInfo) this.#send({ type: "nearby", info: this.nearbyInfo });
              break;
            }
            case "nearby":
              this.onNearby?.(Array.isArray(msg.peers) ? msg.peers : []);
              break;
            case "nearby-pair":
              this.onNearbyPair?.(msg.from, msg.data);
              break;
            case "pair-code":
            case "pair-code-join":
            case "pair-code-ok":
            case "pair-code-error":
              this.onPairCode?.(msg);
              break;
            case "sample":
              onSample(Array.isArray(msg.peers) ? msg.peers : []);
              break;
            case "presence":
              onPresence(msg);
              break;
            case "signal":
              onSignal(msg.from, msg.data);
              break;
          }
        };
        ws.onclose = (e) => {
          clearInterval(this.keepalive);
          if (this.closed) return;
          if (e.code === REPLACED_CODE) {
            this.closed = true;
            this.replaced = true;
            if (first) return reject(new Error("This device is already connected somewhere else"));
            return onReplaced();
          }
          if (first) return reject(new Error("Signaling connection failed"));
          setTimeout(open, this.retryMs);
          this.retryMs = Math.min(this.retryMs * 2, 60_000);
        };
        // Answered by the Durable Object runtime without waking it.
        clearInterval(this.keepalive);
        this.keepalive = setInterval(() => this.#send({ type: "ping" }), 30_000);
      };
      open();
    });
  }

  signal(to, env) {
    this.#send({ type: "signal", to, data: env });
  }

  /** Hear about only these peers coming and going (your devices, your contacts). */
  watch(ids) {
    this.watching = [...new Set(ids)].slice(0, 500);
    this.#send({ type: "watch", ids: this.watching });
  }

  /** Show this device to others on the same network ({ name, kind }), or stop (null).
   *  The bridge then sends the list of the others with onNearby. */
  setNearby(info) {
    this.nearbyInfo = info || null;
    this.#send({ type: "nearby", info: this.nearbyInfo });
  }

  /** A pairing message to a device in Nearby; the bridge passes it on only on the same network. */
  nearbyPair(to, data) {
    this.#send({ type: "nearby-pair", to, data });
  }

  /** Pairing by code: ask for a six-digit code that points at this device… */
  pairCodeOpen() {
    this.#send({ type: "pair-code-open" });
  }

  /** …or type one shown on another device. info: { name, kind }, shown to that device. */
  pairCodeJoin(code, info) {
    this.#send({ type: "pair-code-join", code, info });
  }

  /** Ask for a fresh starting sample (e.g. after losing every thread). */
  requestSample() {
    this.#send({ type: "sample" });
  }

  close() {
    this.closed = true;
    clearInterval(this.keepalive);
    this.ws?.close(1000, "bye");
  }

  #send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

// ---------- WebRTC links ----------

export class WebRTCTransport {
  constructor(iceServers, RTC = globalThis.RTCPeerConnection, extra = {}) {
    this.config = { ...extra, iceServers };
    this.RTC = RTC;
  }
  create(peerId, { initiator, sendSignal }) {
    return new WebRTCLink(new this.RTC(this.config), initiator, sendSignal);
  }
}

class WebRTCLink {
  constructor(pc, initiator, sendSignal) {
    this.sendSignal = sendSignal;
    this.pending = [];
    this.closed = false;
    this.pc = pc;
    this.pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal({ candidate: e.candidate.toJSON() });
    };
    this.pc.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(this.pc.connectionState)) this.close();
    };
    if (initiator) {
      this.#wire(this.pc.createDataChannel("telix"));
      this.#offer();
    } else {
      this.pc.ondatachannel = (e) => this.#wire(e.channel);
    }
  }

  async #offer() {
    try {
      await this.pc.setLocalDescription(await this.pc.createOffer());
      this.sendSignal({ description: this.pc.localDescription.toJSON() });
    } catch {
      this.close();
    }
  }

  #wire(channel) {
    this.channel = channel;
    channel.onopen = () => this.onopen?.();
    channel.onmessage = (e) => this.onmessage?.(e.data);
    channel.onclose = () => this.close();
  }

  async handleSignal(data) {
    if (this.closed || !data) return;
    try {
      if (data.description) {
        await this.pc.setRemoteDescription(data.description);
        for (const c of this.pending.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
        if (data.description.type === "offer") {
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this.sendSignal({ description: this.pc.localDescription.toJSON() });
        }
      } else if (data.candidate) {
        // Candidates can arrive before the offer/answer; hold them until then.
        // (Some RTCPeerConnections report { sdp: "" } rather than null before one is set.)
        if (this.pc.remoteDescription?.sdp) await this.pc.addIceCandidate(data.candidate).catch(() => {});
        else this.pending.push(data.candidate);
      }
    } catch {
      /* ignore malformed signals */
    }
  }

  send(s) {
    if (this.channel?.readyState === "open") this.channel.send(s);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.channel?.close(); } catch {}
    try { this.pc.close(); } catch {}
    this.onclose?.();
  }
}

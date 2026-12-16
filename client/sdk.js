// Telix platform SDK.
//
// Builds "your devices on one network, wherever they are" on top of the mesh:
//   • a personal web: your own devices, paired by QR code or link, kept in sync
//   • contacts: other people's webs you've connected with
//   • presence: which of them are online right now
//   • messaging and file streams between them, encrypted end to end
//
//   import { Telix } from "./sdk.js";
//   const telix = await Telix.start({ owner: "Ada", device: "Ada's iPad" });
//   const { url } = telix.createInvite("device");        // show as QR / link
//   telix.addEventListener("change", render);            // devices, contacts, presence
//   telix.addEventListener("file", (e) => save(e.detail.blob, e.detail.name));
//   telix.sendFile(deviceIdOrContactWebId, file);
//   telix.sendText(deviceIdOrContactWebId, "copied text");  // shared clipboard
//   telix.addEventListener("text", (e) => show(e.detail.text));
//
// No accounts: a device is its key pair, and trust comes from pairing.

import { Mesh } from "./telix.js";
import { b64u, fromB64u } from "./kademlia.js";
import { Transfers } from "./streams.js";
import { AIClient } from "./ai.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const randomToken = (n = 16) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const INVITE_TTL_MS = 15 * 60_000;
const PAIR_TIMEOUT_MS = 45_000;
const MAX_NAME = 40;
const ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const CAPS = ["ai", "drop-folder"]; // things a device can offer its owner
export const MAX_TEXT = 64 * 1024;  // shared clipboard: characters per item
const TEXT_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;   // ids a sender may attach to hear back
const DIAL_MS = 8_000;                          // how long a message waits for a direct thread
const PAIR_DIAL_MS = 20_000;                    // joining waits longer: a relayed thread can be slow

const cleanName = (s, fallback = "") =>
  (typeof s === "string" ? s.replace(/[\u0000-\u001f]/g, "").trim().slice(0, MAX_NAME) : "") || fallback;

function cleanDevices(list, limit = 50) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const d of list.slice(0, limit)) {
    if (!d || typeof d.id !== "string" || !ID_RE.test(d.id) || seen.has(d.id)) continue;
    seen.add(d.id);
    const caps = Array.isArray(d.caps) ? CAPS.filter((c) => d.caps.includes(c)) : [];
    out.push(caps.length ? { id: d.id, name: cleanName(d.name, "Device"), caps } : { id: d.id, name: cleanName(d.name, "Device") });
  }
  return out;
}

function cleanContacts(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 200).flatMap((f) => {
    if (!f || typeof f.webId !== "string" || !ID_RE.test(f.webId)) return [];
    const devices = cleanDevices(f.devices);
    return devices.length ? [{ webId: f.webId, name: cleanName(f.name, "Contact"), devices }] : [];
  });
}

// Contacts were called "friends" before Dec 2026. Devices still on the old code send
// "friend" and a "friends" list, so read both; and send "friends" alongside
// "contacts" until they've all updated.
const kindOf = (k) => (k === "friend" ? "contact" : k);
const contactsIn = (x) => cleanContacts(x?.contacts ?? x?.friends);
const withOldNames = (state) => ({ ...state, friends: state.contacts });

/** The 4-digit code both screens show when pairing nearby: from the invite's secret and
 *  both device IDs, so a substituted invite shows a different code. */
async function nearbyCode(token, inviter, invitee) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`telix-nearby:${token}:${inviter}:${invitee}`)));
  return String(((h[0] << 16) | (h[1] << 8) | h[2]) % 10000).padStart(4, "0");
}

// ---------- storage ----------

/** Key-value store in IndexedDB (the default in browsers). */
export function idbStore(dbName = "telix") {
  const run = (mode, op) => new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = op(open.result.transaction("kv", mode).objectStore("kv"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
  return {
    get: (k) => run("readonly", (s) => s.get(k)),
    set: (k, v) => run("readwrite", (s) => s.put(v, k)),
  };
}

export function memoryStore() {
  const m = new Map();
  return { get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); } };
}

/** A friendly default name for this device, e.g. "iPad" or "Mac". */
export function guessDeviceName() {
  const ua = globalThis.navigator?.userAgent ?? "";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && globalThis.navigator?.maxTouchPoints > 1)) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh|Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Linux/.test(ua)) return "Linux computer";
  return "This device";
}

// ---------- invites ----------

/** Read an invite from a URL or its #join=… fragment. Returns null if invalid. */
export function parseInvite(text) {
  try {
    const m = String(text).match(/#?join=([A-Za-z0-9_-]+)/);
    if (!m) return null;
    const p = JSON.parse(dec.decode(fromB64u(m[1])));
    if (!["device", "contact", "friend"].includes(p.k) || !ID_RE.test(p.i) || typeof p.t !== "string") return null;
    return { kind: kindOf(p.k), wireKind: p.k, inviter: p.i, token: p.t, name: cleanName(p.n, "Someone") };
  } catch {
    return null;
  }
}

// ---------- the platform ----------

export class Telix extends EventTarget {
  /**
   * Join the Telix web as this device.
   * @param {object} [o]
   * @param {string} [o.url]      bridge URL (default: this site)
   * @param {string} [o.owner]    your name, shown to contacts
   * @param {string} [o.device]   this device's name
   * @param {object} [o.store]    { get, set } persistence (default IndexedDB)
   */
  /**
   * onLoad(telix): called once your saved devices and contacts are loaded, before
   * any network: a UI can show them straight away (as offline) while Telix connects.
   * onProgress({ stage, linked, want }): start-up stages, see Mesh "progress" events.
   */
  static async start({
    url = globalThis.location?.origin, network = "main", owner, device, keys = null,
    store = typeof indexedDB !== "undefined" ? idbStore() : memoryStore(), meshOptions = {},
    onLoad = null, onProgress = null,
  } = {}) {
    keys ??= await store.get("keys").catch(() => null);
    if (!keys) {
      keys = await Mesh.generateKeys();
      await store.set("keys", keys).catch(() => {});
    }
    const mesh = new Mesh({ url, network, keys, ...meshOptions });
    const t = new Telix(mesh, store);
    t.state = await store.get("state").catch(() => null);
    if (t.state && !Array.isArray(t.state.contacts)) {   // saved before Dec 2026, as "friends"
      t.state.contacts = cleanContacts(t.state.friends);
      delete t.state.friends;
    }
    if (onProgress) mesh.addEventListener("progress", (e) => onProgress(e.detail));
    if (onLoad && Array.isArray(t.state?.devices)) {
      mesh.id = (await mesh.identity()).id;
      try { onLoad(t); } catch (err) { console.error(err); }
    }
    mesh.addEventListener("message", (e) => t._onMessage(e.detail));
    for (const ev of ["presence", "peer", "peer-left"]) mesh.addEventListener(ev, () => t._presence());
    await mesh.start();
    t._init({ owner, device });
    t._ready = true;
    await t._save(false);
    t._presence();
    return t;
  }

  constructor(mesh, store) {
    super();
    this.mesh = mesh;
    this.store = store;
    this.invites = new Map();  // token -> { kind, expires }
    this.pairing = new Map();  // token -> { inviter, resolve, reject }
    this.usedInvites = new Map(); // token -> { from, reply, expires }: to answer a retried join
    this.pairTimeoutMs = PAIR_TIMEOUT_MS;
    this._online = new Set();
    this._ops = new Map();     // op name -> handler(from, data, relation)
    this.transfers = new Transfers(this);
  }

  /** Extension point: handle a message type from your devices and contacts.
   *  Apps and services (like AI) register their own ops here. */
  onOp(op, handler) {
    this._ops.set(op, handler);
  }

  /** Announce what this device offers its owner, e.g. ["ai"]. */
  async setCaps(caps) {
    const me = this.state.devices.find((d) => d.id === this.mesh.id);
    const next = CAPS.filter((c) => caps.includes(c));
    if (JSON.stringify(me.caps ?? []) === JSON.stringify(next)) return;
    if (next.length) me.caps = next; else delete me.caps;
    await this._save(true);
  }

  /** Use AI running on one of your devices (one that offers "ai"). */
  ai(deviceId) {
    return new AIClient(this, deviceId);
  }

  // ---------- who's who ----------

  get me() {
    const d = this.state.devices.find((x) => x.id === this.mesh.id);
    return { id: this.mesh.id, name: d?.name ?? "", owner: this.state.owner, webId: this.state.webId };
  }

  isOnline(id) {
    return id === this.mesh.id || this._online.has(id);
  }

  /** Your devices, this one first. */
  devices() {
    return this.state.devices
      .map((d) => ({ ...d, me: d.id === this.mesh.id, online: this.isOnline(d.id) }))
      .sort((a, b) => Number(b.me) - Number(a.me) || Number(b.online) - Number(a.online));
  }

  contacts() {
    return this.state.contacts.map((f) => {
      const devices = f.devices.map((d) => ({ ...d, online: this.isOnline(d.id) }));
      return { webId: f.webId, name: f.name, devices, online: devices.some((d) => d.online) };
    });
  }

  /** Who a peer is to us: { kind: "device" } | { kind: "contact", contact } | null */
  relation(id) {
    if (this.state.devices.some((d) => d.id === id)) return { kind: "device" };
    const contact = this.state.contacts.find((f) => f.devices.some((d) => d.id === id));
    return contact ? { kind: "contact", contact } : null;
  }

  /** A display name for any device we know, e.g. "iPad" or "Ada's Mac". */
  nameOf(id) {
    const d = this.state.devices.find((x) => x.id === id);
    if (d) return d.name;
    for (const f of this.state.contacts) {
      const fd = f.devices.find((x) => x.id === id);
      if (fd) return fd.name.toLowerCase().startsWith(f.name.toLowerCase()) ? fd.name : `${f.name}'s ${fd.name}`;
    }
    return id.slice(0, 6);
  }

  async setNames({ owner, device } = {}) {
    if (owner !== undefined) this.state.owner = cleanName(owner, this.state.owner);
    if (device !== undefined) {
      const me = this.state.devices.find((d) => d.id === this.mesh.id);
      if (me) me.name = cleanName(device, me.name);
    }
    await this._save(true);
  }

  async forgetDevice(id) {
    if (id === this.mesh.id) return;
    this.state.devices = this.state.devices.filter((d) => d.id !== id);
    await this._save(true);
  }

  async removeContact(webId) {
    this.state.contacts = this.state.contacts.filter((f) => f.webId !== webId);
    await this._save(true);
  }

  // ---------- pairing ----------

  /** An invite link for a new device of yours ("device") or a contact ("contact").
   *  The secret lives in the #fragment, which browsers never send to servers.
   *  Keep this device online until it's used; it works once, for 15 minutes.
   *  onlyFrom: a node ID; the invite then works only for that device (nearby pairing,
   *  where the token travels over the local network). */
  createInvite(kind = "device", base = globalThis.location ? location.origin + location.pathname : "https://telix.tech/", { onlyFrom = null } = {}) {
    kind = kindOf(kind);
    if (!["device", "contact"].includes(kind)) throw new Error("kind must be device or contact");
    const token = randomToken();
    const expires = Date.now() + INVITE_TTL_MS;
    this.invites.set(token, onlyFrom ? { kind, expires, onlyFrom } : { kind, expires });
    const payload = { k: kind, i: this.mesh.id, t: token, n: this.state.owner || this.me.name };
    return { kind, token, expires, url: `${base}#join=${b64u(enc.encode(JSON.stringify(payload)))}` };
  }

  cancelInvite(token) {
    this.invites.delete(token);
  }

  // ---------- Nearby: devices on the same network, paired with a tap ----------
  // The bridge groups devices that reach it from the same public address (a home or
  // office network) and that turned Nearby on. Tapping one sends it a one-time invite
  // that only it can use; both screens show the same 4-digit code, and the other
  // person accepts. The code depends on the invite's secret and both device IDs, so a
  // substituted invite shows a different code.

  /** Show this device to others on the same network, or stop. kind: e.g. "Firefox on Mac". */
  setNearby(on = true, { name, kind = "" } = {}) {
    const s = this.mesh.server;
    if (!s) return;
    this._nearbyOn = !!on;
    s.onNearby = (peers) => { this._nearbyPeers = peers; this._emit("nearby", { peers: this.nearby() }); };
    s.onNearbyPair = (from, data) => this._onNearbyPair(from, data);
    s.setNearby(on ? { name: cleanName(name ?? this.me.name, "Device").slice(0, 40), kind: String(kind).slice(0, 40) } : null);
    if (!on) { this._nearbyPeers = []; this._emit("nearby", { peers: [] }); }
  }

  /** Devices visible nearby: { id, name, kind, paired } (paired: already one of yours). */
  nearby() {
    const mine = new Set(this.state.devices.map((d) => d.id));
    return (this._nearbyPeers ?? [])
      .filter((p) => p && ID_RE.test(p.id) && p.id !== this.mesh.id)
      .map((p) => ({ id: p.id, name: cleanName(p.name, "Device"), kind: typeof p.kind === "string" ? p.kind.slice(0, 40) : "", paired: mine.has(p.id) }));
  }

  /** Offer to pair a nearby device as one of yours. Resolves { code, cancel }:
   *  show the code; the other device shows the same one and asks its person. */
  async pairNearby(id) {
    if (!this.mesh.server) throw new Error("Not connected to the bridge");
    const inv = this.createInvite("device", "https://telix.tech/", { onlyFrom: id });
    const code = await nearbyCode(inv.token, this.mesh.id, id);
    this.mesh.server.nearbyPair(id, { op: "offer", url: inv.url });
    return { code, token: inv.token, cancel: () => this.cancelInvite(inv.token) };
  }

  // ---------- Pairing by code: works on any network ----------
  // One device asks the bridge for a six-digit code (10 minutes, one use); the new device
  // types it. The bridge introduces the two; the first device's person allows it, and it
  // then sends the same one-time invite as Nearby, which the new device accepts.

  _codeHandlers() {
    const s = this.mesh.server;
    s.onNearbyPair ??= (from, data) => this._onNearbyPair(from, data);
    s.onPairCode = (msg) => {
      if (msg.type === "pair-code") this._codeWait?.resolve(msg);
      else if (msg.type === "pair-code-join") {
        if (!ID_RE.test(msg.from) || this.state.devices.some((d) => d.id === msg.from)) return;
        const name = cleanName(msg.name, "A device");
        let answered = false;
        this._emit("pair-code-request", {
          from: msg.from, name, kind: typeof msg.kind === "string" ? msg.kind.slice(0, 40) : "",
          allow: async () => { if (answered) return; answered = true; return this.pairNearby(msg.from); },
          deny: () => { if (answered) return; answered = true; this.mesh.server?.nearbyPair(msg.from, { op: "decline" }); },
        });
      } else if (msg.type === "pair-code-ok") {
        if (this._codeJoin && ID_RE.test(msg.to)) this._codeJoin.inviter = msg.to;
      } else if (msg.type === "pair-code-error") {
        const j = this._codeJoin; this._codeJoin = null;
        j?.reject(new Error(typeof msg.reason === "string" ? msg.reason.slice(0, 200) : "That code didn't work."));
      }
    };
  }

  /** Show a code another device can type to join this one's devices. Resolves { code, expires }. */
  async openPairCode() {
    if (!this.mesh.server) throw new Error("Not connected to the bridge");
    this._codeHandlers();
    const got = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The bridge didn't answer. Try again.")), 10_000);
      this._codeWait = { resolve: (m) => { clearTimeout(timer); resolve(m); } };
    });
    this.mesh.server.pairCodeOpen();
    const msg = await got;
    return { code: String(msg.code), expires: msg.expires };
  }

  /** Join the devices of the device showing this code. Resolves { kind, name } once paired. */
  joinWithCode(code, { name, kind = "" } = {}) {
    if (!this.mesh.server) return Promise.reject(new Error("Not connected to the bridge"));
    this._codeHandlers();
    const digits = String(code).replace(/\D/g, "");
    if (digits.length !== 6) return Promise.reject(new Error("The code has six digits."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._codeJoin?.timer === timer) this._codeJoin = null;
        reject(new Error("No answer. Check the code and that the other device is still showing it."));
      }, 3 * 60_000);
      this._codeJoin = {
        timer, inviter: null,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.mesh.server.pairCodeJoin(digits, { name: cleanName(name ?? this.me.name, "Device").slice(0, 40), kind: String(kind).slice(0, 40) });
    });
  }

  async _onNearbyPair(from, data) {
    // An offer from the device whose code we typed: accept it, no second question.
    const j = this._codeJoin;
    if (j && from === j.inviter && data?.op === "offer") {
      const invite = typeof data.url === "string" ? parseInvite(data.url) : null;
      if (!invite || invite.inviter !== from || invite.kind !== "device") return;
      this._codeJoin = null;
      try { j.resolve(await this.acceptInvite(invite)); } catch (err) { j.reject(err); }
      return;
    }
    if (j && from === j.inviter && data?.op === "decline") {
      this._codeJoin = null;
      j.reject(new Error("The other device didn't allow it."));
      return;
    }
    if (!this._nearbyOn || !ID_RE.test(from) || !data || typeof data !== "object") return;
    if (data.op === "offer") {
      const invite = typeof data.url === "string" ? parseInvite(data.url) : null;
      // Only an invite made by the sender itself, for one of its devices.
      if (!invite || invite.inviter !== from || invite.kind !== "device") return;
      if (this.state.devices.some((d) => d.id === from)) return;   // already yours
      const code = await nearbyCode(invite.token, from, this.mesh.id);
      const name = this.nearby().find((p) => p.id === from)?.name ?? invite.name;
      let answered = false;
      this._emit("nearby-request", {
        from, name, code,
        accept: async (opts) => { if (answered) return; answered = true; return this.acceptInvite(invite, opts); },
        decline: () => { if (answered) return; answered = true; this.mesh.server?.nearbyPair(from, { op: "decline" }); },
      });
    } else if (data.op === "decline") {
      this._emit("nearby-declined", { from, name: this.nearby().find((p) => p.id === from)?.name ?? "That device" });
    }
  }

  /** Use an invite (from parseInvite). Resolves { kind, name } once paired. */
  async acceptInvite(invite, { owner, device } = {}) {
    if (!invite) throw new Error("That invite link isn't valid.");
    if (invite.inviter === this.mesh.id) throw new Error("That's this device's own invite. Open it on another device.");
    if (owner !== undefined || device !== undefined) {
      if (owner !== undefined) this.state.owner = cleanName(owner, this.state.owner);
      const me = this.state.devices.find((d) => d.id === this.mesh.id);
      if (me && device !== undefined) me.name = cleanName(device, me.name);
      await this._save(false);
    }
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pairing.delete(invite.token);
        reject(new Error("The other device didn't answer. Keep Telix open on it and try again."));
      }, this.pairTimeoutMs);
      this.pairing.set(invite.token, {
        inviter: invite.inviter,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
    // Over a direct thread: through a relay one can take more than 8 s to come up.
    this._sendDirect(invite.inviter, {
      op: "pair", token: invite.token, kind: invite.wireKind ?? invite.kind,
      webId: this.state.webId, owner: this.state.owner,
      devices: this.state.devices, contacts: this.state.contacts, friends: this.state.contacts,
    }, { waitMs: PAIR_DIAL_MS });
    return result;
  }

  // ---------- messaging and files ----------

  /** Send app data to one of your devices or a contact's device. */
  send(to, data) {
    if (!this.relation(to)) return false;
    return this._op(to, { op: "app", data });
  }

  /** Send a file to one of your devices (by device ID) or a contact (by webId:
   *  goes to whichever of their online devices accepts first). */
  sendFile(target, file) {
    const { ids, name } = this._targets(target);
    this._dial(ids);
    return this.transfers.send(ids, file, name);
  }

  /** Shared clipboard: send a piece of text to one of your devices or a contact.
   *  Returns the number of devices it was sent to (handed to the mesh, not yet delivered).
   *  Give an id (8-40 letters, digits, - or _) to hear back: each device that takes the
   *  text answers with a "text-ack" event { id, from, name }. Devices on older versions
   *  don't answer, so treat silence as "not confirmed", not "failed". */
  sendText(target, text, { id = null } = {}) {
    if (typeof text !== "string" || !text.length) throw new Error("Nothing to send");
    if (text.length > MAX_TEXT) throw new Error(`Text is too long (limit ${MAX_TEXT / 1024}k characters)`);
    const { ids } = this._targets(target);
    let n = 0;
    const ack = typeof id === "string" && TEXT_ID_RE.test(id) ? { id } : {};
    for (const to of ids) {
      if (to === this.mesh.id) continue;
      if (this.mesh._openLink(to)) { if (this._op(to, { op: "text", text, at: Date.now(), ...ack })) n++; continue; }
      n++;
      this._sendDirect(to, { op: "text", text, at: Date.now(), ...ack });
    }
    return n;
  }

  /** Device IDs for a device ID or a contact's webId (their online devices). */
  _targets(target) {
    const own = this.state.devices.find((d) => d.id === target);
    if (own) return { ids: [own.id], name: own.name };
    const contact = this.state.contacts.find((f) => f.webId === target);
    if (!contact) throw new Error("Unknown device or contact");
    return { ids: contact.devices.filter((d) => this.isOnline(d.id)).map((d) => d.id), name: contact.name };
  }

  /** Connect on demand: open direct threads for a transfer; idle ones close later. */
  _dial(ids) {
    for (const id of ids) if (id !== this.mesh.id) this.mesh.connect(id).catch?.(() => {});
  }

  // ---------- internals ----------

  _op(to, body) {
    return this.mesh.send(to, { telix: 1, ...body });
  }

  /** Send to one of your devices or a contact's device over a direct thread, opening
   *  one first if there isn't one. Hopping through other nodes can find no route in a
   *  small network, and then the message is lost without a word. If the thread takes
   *  longer than DIAL_MS, send through the mesh anyway. Resolves to _op's result. */
  async _sendDirect(to, body, { waitMs = DIAL_MS } = {}) {
    if (!this.mesh._openLink(to) && to !== this.mesh.id) {
      await Promise.race([this.mesh.connect(to), new Promise((r) => setTimeout(r, waitMs))]).catch(() => {});
    }
    return this._op(to, body);
  }

  _init({ owner, device }) {
    if (!this.state || !Array.isArray(this.state.devices)) {
      this.state = { v: 1, updated: Date.now(), webId: randomToken(), owner: "", devices: [], contacts: [] };
    }
    if (owner !== undefined) this.state.owner = cleanName(owner, this.state.owner);
    let me = this.state.devices.find((d) => d.id === this.mesh.id);
    if (!me) {
      me = { id: this.mesh.id, name: guessDeviceName() };
      this.state.devices.unshift(me);
    }
    if (device !== undefined) me.name = cleanName(device, me.name);
  }

  async _save(bump) {
    if (bump) {
      this.state.v++;
      this.state.updated = Date.now();
    }
    await this.store.set("state", this.state).catch(() => {});
    this._watch();
    this._emit("change");
    if (bump) this._pushState();
  }

  /** Share our state with our other devices, and our roster with contacts. */
  _pushState() {
    for (const d of this.state.devices) {
      if (d.id !== this.mesh.id && this.isOnline(d.id)) this._op(d.id, { op: "state", state: withOldNames(this.state) });
    }
    const roster = { op: "roster", webId: this.state.webId, owner: this.state.owner, devices: this.state.devices };
    for (const f of this.state.contacts) {
      for (const d of f.devices) if (this.isOnline(d.id)) this._op(d.id, roster);
    }
  }

  /** Tell the bridge whose comings and goings we care about: our devices and contacts'. */
  _watch() {
    const ids = [
      ...this.state.devices.map((d) => d.id),
      ...this.state.contacts.flatMap((f) => f.devices.map((d) => d.id)),
    ].filter((id) => id !== this.mesh.id).sort();
    const key = ids.join(",");
    if (key === this._watchKey) return;
    this._watchKey = key;
    this.mesh.watch?.(ids);
  }

  _presence() {
    if (!this._ready) return; // events during mesh start-up; we catch up after _init
    const ids = [
      ...this.state.devices.map((d) => d.id),
      ...this.state.contacts.flatMap((f) => f.devices.map((d) => d.id)),
    ];
    const now = new Set(ids.filter((id) => id !== this.mesh.id && this.mesh.isOnline(id)));
    const fresh = [...now].filter((id) => !this._online.has(id));
    this._online = now;
    const roster = { op: "roster", webId: this.state.webId, owner: this.state.owner, devices: this.state.devices };
    for (const id of fresh) {
      const rel = this.relation(id);
      if (rel?.kind === "device") this._op(id, { op: "state", state: withOldNames(this.state) });
      else if (rel?.kind === "contact") this._op(id, roster);
    }
    this._emit("change");
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async _onMessage({ from, data }) {
    if (!this._ready || !data || data.telix !== 1 || typeof data.op !== "string") return;
    const rel = this.relation(from);
    switch (data.op) {
      case "pair": return this._onPair(from, data);
      case "paired": return this._onPaired(from, data);
      case "pair-fail": {
        const w = this.pairing.get(data.token);
        if (w && w.inviter === from) {
          this.pairing.delete(data.token);
          w.reject(new Error("That invite has expired or was already used. Ask for a new one."));
        }
        return;
      }
      case "state": if (rel?.kind === "device") await this._onState(data.state); return;
      case "roster": if (rel?.kind === "contact") await this._onRoster(rel.contact, from, data); return;
      case "app": if (rel) this._emit("message", { from, data: data.data, name: this.nameOf(from) }); return;
      case "text":
        if (rel && typeof data.text === "string" && data.text.length <= MAX_TEXT) {
          this._emit("text", { from, text: data.text, name: this.nameOf(from), kind: rel.kind, at: Date.now() });
          if (typeof data.id === "string" && TEXT_ID_RE.test(data.id)) this._op(from, { op: "text-ack", id: data.id });
        }
        return;
      case "text-ack":
        if (rel && typeof data.id === "string" && TEXT_ID_RE.test(data.id)) {
          this._emit("text-ack", { id: data.id, from, name: this.nameOf(from) });
        }
        return;
      default: {
        const handler = this._ops.get(data.op);
        if (handler) return handler(from, data, rel);
        this.transfers._onOp(from, data, rel);
      }
    }
  }

  async _onPair(from, data) {
    // The same device trying again after our answer got lost: answer again.
    const done = this.usedInvites.get(data.token);
    if (done && done.from === from && done.expires > Date.now()) {
      this._sendDirect(from, done.reply);
      return;
    }
    const inv = this.invites.get(data.token);
    if (!inv || inv.expires < Date.now() || inv.kind !== kindOf(data.kind) || (inv.onlyFrom && inv.onlyFrom !== from)) {
      this._sendDirect(from, { op: "pair-fail", token: data.token });
      return;
    }
    this.invites.delete(data.token); // one use only
    const answer = (reply) => {
      this.usedInvites.set(data.token, { from, reply, expires: inv.expires });
      for (const [t, u] of this.usedInvites) if (u.expires < Date.now()) this.usedInvites.delete(t);
      this._sendDirect(from, reply);
    };
    const theirDevices = cleanDevices(data.devices);
    const theirName = theirDevices.find((d) => d.id === from)?.name ?? "Device";

    if (data.kind === "device") {
      if (!this.state.devices.some((d) => d.id === from)) this.state.devices.push({ id: from, name: theirName });
      this._mergeContacts(contactsIn(data));
      await this._save(true);
      answer({ op: "paired", token: data.token, kind: "device", state: withOldNames(this.state) });
      this._emit("paired", { kind: "device", name: theirName, id: from });
    } else {
      if (data.webId === this.state.webId || !theirDevices.some((d) => d.id === from)) {
        this._sendDirect(from, { op: "pair-fail", token: data.token });
        return;
      }
      const name = cleanName(data.owner, "Contact");
      this._mergeContacts([{ webId: data.webId, name, devices: theirDevices }]);
      await this._save(true);
      answer({
        op: "paired", token: data.token, kind: "contact",
        webId: this.state.webId, owner: this.state.owner, devices: this.state.devices,
      });
      this._emit("paired", { kind: "contact", name, webId: data.webId });
    }
  }

  async _onPaired(from, data) {
    const w = this.pairing.get(data.token);
    if (!w || w.inviter !== from) return;
    this.pairing.delete(data.token);

    if (kindOf(data.kind) === "device") {
      const s = data.state ?? {};
      const devices = cleanDevices(s.devices);
      if (!ID_RE.test(s.webId ?? "") || !devices.some((d) => d.id === from)) {
        return w.reject(new Error("Pairing failed."));
      }
      const me = this.state.devices.find((d) => d.id === this.mesh.id);
      const mine = this.state.contacts;
      this.state = {
        v: Math.max(Number(s.v) || 0, this.state.v) + 1, updated: Date.now(),
        webId: s.webId, owner: cleanName(s.owner, this.state.owner),
        devices: [...devices.filter((d) => d.id !== this.mesh.id), me],
        contacts: contactsIn(s),
      };
      this._mergeContacts(mine);
      await this._save(false);
      this._pushState();
      const name = devices.find((d) => d.id === from)?.name ?? "your device";
      w.resolve({ kind: "device", name });
      this._emit("paired", { kind: "device", name, id: from });
    } else {
      const devices = cleanDevices(data.devices);
      if (!ID_RE.test(data.webId ?? "") || !devices.some((d) => d.id === from)) {
        return w.reject(new Error("Pairing failed."));
      }
      const name = cleanName(data.owner, "Contact");
      this._mergeContacts([{ webId: data.webId, name, devices }]);
      await this._save(true);
      w.resolve({ kind: "contact", name });
      this._emit("paired", { kind: "contact", name, webId: data.webId });
    }
  }

  _mergeContacts(list) {
    for (const f of list) {
      if (f.webId === this.state.webId) continue;
      const i = this.state.contacts.findIndex((x) => x.webId === f.webId);
      if (i < 0) this.state.contacts.push(f);
      else this.state.contacts[i] = f;
    }
  }

  async _onState(incoming) {
    if (!incoming || incoming.webId !== this.state.webId) return;
    const v = Number(incoming.v) || 0;
    const newer = v > this.state.v || (v === this.state.v && Number(incoming.updated) > this.state.updated);
    if (!newer) return;
    const devices = cleanDevices(incoming.devices);
    if (!devices.some((d) => d.id === this.mesh.id)) {
      // Another of our devices removed this one: start a fresh personal web.
      const me = this.state.devices.find((d) => d.id === this.mesh.id);
      this.state = { v: 1, updated: Date.now(), webId: randomToken(), owner: this.state.owner, devices: [me], contacts: [] };
      await this._save(false);
      this._emit("removed");
      return;
    }
    this.state = {
      v, updated: Number(incoming.updated) || Date.now(), webId: incoming.webId,
      owner: cleanName(incoming.owner, this.state.owner), devices, contacts: contactsIn(incoming),
    };
    await this._save(false);
  }

  async _onRoster(contact, from, data) {
    if (data.webId !== contact.webId) return;
    const devices = cleanDevices(data.devices);
    if (!devices.some((d) => d.id === from)) return;
    const name = cleanName(data.owner, contact.name);
    if (name === contact.name && JSON.stringify(devices) === JSON.stringify(contact.devices)) return;
    contact.name = name;
    contact.devices = devices;
    await this._save(true);
  }
}

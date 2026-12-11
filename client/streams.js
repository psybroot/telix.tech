// File streams over the Telix mesh: chunked, windowed, acknowledged.
//
// Every chunk is an ordinary end-to-end-encrypted mesh message, so files are
// protected the same way as everything else. The sender keeps a window of
// chunks in flight and resends any that aren't acknowledged, so a file still
// arrives if a relay drops something or a thread changes mid-transfer.
//
// Your own devices accept drops automatically; contacts are asked first;
// anyone else is ignored.

import { b64u, fromB64u } from "./kademlia.js";

const CHUNK = 24 * 1024;          // keeps each encrypted message well under 64 KB
const WINDOW = 32;                // chunks in flight
const RETRY_MS = 6_000;
const MAX_TRIES = 6;
const OFFER_TIMEOUT_MS = 3 * 60_000;        // a contact has time to decide
const DEVICE_OFFER_TIMEOUT_MS = 45_000;     // your own devices accept at once, so silence means unreachable
const MAX_SIZE = 4 * 1024 ** 3;   // 4 GB
const XID_RE = /^[A-Za-z0-9_-]{8,40}$/;

const cleanFileName = (s) =>
  (typeof s === "string" ? s.replace(/[\u0000-\u001f/\\]/g, "_").trim().slice(0, 200) : "") || "file";

export class Transfers {
  constructor(telix) {
    this.t = telix;
    this.all = new Map(); // xid -> transfer (both directions)
    this.deviceOfferTimeoutMs = DEVICE_OFFER_TIMEOUT_MS;
  }

  /** Snapshots of every transfer, newest first. */
  list() {
    return [...this.all.values()].sort((a, b) => b.started - a.started).map((x) => this._snap(x));
  }

  send(targets, file, label) {
    const xid = b64u(crypto.getRandomValues(new Uint8Array(12)));
    const x = {
      xid, dir: "out", file, label, targets: [...targets], peer: null,
      name: cleanFileName(file.name), size: file.size, type: file.type || "application/octet-stream",
      count: Math.max(1, Math.ceil(file.size / CHUNK)),
      next: 0, inflight: new Map(), acked: new Set(), done: 0,
      status: "waiting", started: Date.now(),
    };
    this.all.set(xid, x);
    if (file.size > MAX_SIZE) return this._fail(x, "Files can be up to 4 GB for now.");
    if (!x.targets.length) return this._fail(x, `${label} isn't online right now.`);
    const offer = { op: "offer", xid, name: x.name, size: x.size, type: x.type, count: x.count, chunk: CHUNK };
    for (const to of x.targets) this.t._op(to, offer);
    const ownOnly = x.targets.every((id) => this.t.relation(id)?.kind === "device");
    x.offerTimer = setTimeout(() => {
      if (x.status !== "waiting") return;
      this._fail(x, ownOnly
        ? `${label} didn't answer. Check it's online and try again.`
        : `${label} didn't answer within 3 minutes.`);
    }, ownOnly ? this.deviceOfferTimeoutMs : OFFER_TIMEOUT_MS);
    this._emit(x);
    return this._snap(x);
  }

  /** Accept or decline an incoming offer (contacts' drops wait for this). */
  accept(xid) {
    const x = this.all.get(xid);
    if (!x || x.dir !== "in" || x.status !== "offered") return;
    x.status = "receiving";
    x.started = Date.now();
    this.t._op(x.from, { op: "accept", xid });
    this._emit(x);
  }

  decline(xid) {
    const x = this.all.get(xid);
    if (!x || x.dir !== "in" || x.status !== "offered") return;
    x.status = "declined";
    this.t._op(x.from, { op: "decline", xid });
    this._emit(x);
  }

  cancel(xid) {
    const x = this.all.get(xid);
    if (!x || ["done", "failed", "declined", "cancelled"].includes(x.status)) return;
    const others = x.dir === "out" ? (x.peer ? [x.peer] : x.targets) : [x.from];
    for (const to of others) this.t._op(to, { op: "cancel", xid });
    this._stop(x, "cancelled");
  }

  // ---------- protocol ----------

  _onOp(from, op, rel) {
    if (typeof op.xid !== "string" || !XID_RE.test(op.xid)) return;
    const x = this.all.get(op.xid);
    switch (op.op) {
      case "offer": return this._onOffer(from, op, rel);
      case "accept": {
        if (!x || x.dir !== "out" || !x.targets.includes(from)) return;
        if (x.peer && x.peer !== from) { this.t._op(from, { op: "cancel", xid: x.xid }); return; }
        if (x.status !== "waiting") return;
        clearTimeout(x.offerTimer);
        x.peer = from;
        for (const other of x.targets) if (other !== from) this.t._op(other, { op: "cancel", xid: x.xid });
        x.status = "sending";
        x.started = Date.now();
        this._emit(x);
        // A direct thread is faster than hopping; don't wait long for it.
        Promise.race([this.t.mesh.connect(from), new Promise((r) => setTimeout(r, 3000))])
          .finally(() => this._pump(x));
        return;
      }
      case "decline": {
        // A "no" on any of their devices is a no: withdraw the offer everywhere.
        if (!x || x.dir !== "out" || x.status !== "waiting" || !x.targets.includes(from)) return;
        for (const other of x.targets) if (other !== from) this.t._op(other, { op: "cancel", xid: x.xid });
        this._stop(x, "declined");
        return;
      }
      case "chunk": {
        if (!x || x.dir !== "in" || x.from !== from || x.status !== "receiving") return;
        const i = op.i;
        if (!Number.isInteger(i) || i < 0 || i >= x.count || typeof op.d !== "string") return;
        if (!x.chunks[i]) {
          const bytes = fromB64u(op.d);
          const expected = i === x.count - 1 ? x.size - i * CHUNK : CHUNK;
          if (bytes.length !== expected) return;
          x.chunks[i] = bytes;
          x.got++;
          x.done += bytes.length;
        }
        this.t._op(from, { op: "ack", xid: x.xid, i });
        if (x.got === x.count) this._finishIncoming(x);
        else this._emit(x, true);
        return;
      }
      case "ack": {
        if (!x || x.dir !== "out" || x.peer !== from || !Number.isInteger(op.i)) return;
        const timer = x.inflight.get(op.i);
        if (timer === undefined) return;
        clearTimeout(timer);
        x.inflight.delete(op.i);
        if (!x.acked.has(op.i)) {
          x.acked.add(op.i);
          x.done += op.i === x.count - 1 ? x.size - op.i * CHUNK : CHUNK;
        }
        if (x.acked.size === x.count) { x.status = "finishing"; this._emit(x); }
        else { this._emit(x, true); this._pump(x); }
        return;
      }
      case "done": {
        if (!x || x.dir !== "out" || x.peer !== from) return;
        this._stop(x, "done");
        return;
      }
      case "cancel": {
        if (!x) return;
        const party = x.dir === "out" ? (x.peer ?? (x.targets.includes(from) ? from : null)) : x.from;
        if (party !== from) return;
        this._stop(x, x.dir === "in" && x.status === "offered" ? "withdrawn" : "cancelled");
        return;
      }
    }
  }

  _onOffer(from, op, rel) {
    if (!rel || this.all.has(op.xid)) return; // strangers can't drop files on you
    const size = op.size;
    const count = Math.max(1, Math.ceil(size / CHUNK));
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SIZE || op.count !== count || op.chunk !== CHUNK) return;
    const x = {
      xid: op.xid, dir: "in", from, label: this.t.nameOf(from), contact: rel.kind === "contact",
      name: cleanFileName(op.name), size, type: typeof op.type === "string" ? op.type.slice(0, 100) : "",
      count, chunks: new Array(count), got: 0, done: 0, status: "offered", started: Date.now(),
    };
    this.all.set(x.xid, x);
    if (rel.kind === "device") this.accept(x.xid); // your own devices: just take it
    else {
      this._emit(x);
      this.t._emit("offer", this._snap(x));
    }
  }

  _pump(x) {
    while (x.status === "sending" && x.inflight.size < WINDOW && x.next < x.count) {
      this._sendChunk(x, x.next++, 0);
    }
  }

  async _sendChunk(x, i, tries) {
    if (x.status !== "sending" || x.acked.has(i)) return;
    x.inflight.set(i, null); // reserve the window slot while we read
    const start = i * CHUNK;
    let d;
    try {
      d = b64u(new Uint8Array(await x.file.slice(start, start + CHUNK).arrayBuffer()));
    } catch {
      return this._fail(x, "Couldn't read the file.");
    }
    if (x.status !== "sending" || x.acked.has(i)) return;
    this.t._op(x.peer, { op: "chunk", xid: x.xid, i, d });
    x.inflight.set(i, setTimeout(() => {
      if (!x.inflight.has(i) || x.status !== "sending") return;
      if (tries + 1 >= MAX_TRIES) return this._fail(x, "The connection dropped.");
      this._sendChunk(x, i, tries + 1);
    }, RETRY_MS));
  }

  _finishIncoming(x) {
    x.blob = new Blob(x.chunks, { type: x.type || "application/octet-stream" });
    x.chunks = null;
    x.status = "done";
    this.t._op(x.from, { op: "done", xid: x.xid });
    this._emit(x);
    this.t._emit("file", this._snap(x));
  }

  _fail(x, error) {
    x.error = error;
    this._stop(x, "failed");
    return this._snap(x);
  }

  _stop(x, status) {
    clearTimeout(x.offerTimer);
    for (const t of x.inflight?.values() ?? []) clearTimeout(t);
    x.inflight?.clear();
    if (x.dir === "in" && status !== "done") x.chunks = null;
    x.status = status;
    this._emit(x);
  }

  _snap(x) {
    return {
      xid: x.xid, dir: x.dir, name: x.name, size: x.size, type: x.type, done: x.done,
      status: x.status, label: x.label, peer: x.dir === "out" ? x.peer : x.from,
      contact: !!x.contact, error: x.error, blob: x.blob, started: x.started,
    };
  }

  /** Progress updates are throttled; status changes always go out. */
  _emit(x, progress = false) {
    const now = Date.now();
    if (progress && now - (x.lastEmit ?? 0) < 150) return;
    x.lastEmit = now;
    this.t._emit("transfer", this._snap(x));
  }
}

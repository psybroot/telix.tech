// TCP tunnels between your own devices, over the Telix web (Node.js).
//
// "Reach your home machine": a port on one of your devices appears on
// another, wherever both are, with no port forwarding and no VPN. Each
// connection is a reliable stream of end-to-end-encrypted mesh messages
// (ordered, acknowledged, resent if lost, with back-pressure).
//
//   // On the home Mac mini: let my devices reach its port 8000
//   exposePorts(telix, { ports: [8000] });
//   // On the laptop: localhost:18000 now reaches the Mac mini's port 8000
//   forwardPort(telix, { localPort: 18000, device: "Mac mini", remotePort: 8000 });
//
// Only your own devices can open tunnels, and only to ports you expose.

import net from "node:net";
import { b64u, fromB64u } from "./kademlia.js";

const PIECE = 24 * 1024;
const WINDOW = 64;           // pieces in flight per direction
const RETRY_MS = 4_000;
const MAX_TRIES = 8;
const OPEN_TIMEOUT_MS = 20_000;
const SID_RE = /^[A-Za-z0-9_-]{8,40}$/;

/** One direction-agnostic stream: a local socket <-> a peer, by stream id. */
class Stream {
  constructor(telix, peer, sid, socket, log) {
    Object.assign(this, { telix, peer, sid, socket, log });
    this.nextOut = 0;
    this.inflight = new Map();   // seq -> { d, timer, tries }
    this.nextIn = 0;
    this.pending = new Map();    // seq -> Buffer (arrived early)
    this.finAt = null;           // their last seq + 1, once they close
    this.closed = false;
    this.paused = false;
  }

  start() {
    this.socket.on("data", (buf) => {
      for (let i = 0; i < buf.length; i += PIECE) this._send(buf.subarray(i, i + PIECE));
      if (this.inflight.size >= WINDOW && !this.paused) { this.paused = true; this.socket.pause(); }
    });
    this.socket.on("end", () => this._sendClose());
    this.socket.on("error", () => this.close(true));
    this.socket.on("close", () => this.close(false));
  }

  _op(body) { return this.telix._op(this.peer, { sid: this.sid, ...body }); }

  _send(buf) {
    const seq = this.nextOut++;
    const entry = { d: b64u(buf), tries: 0, timer: null };
    this.inflight.set(seq, entry);
    this._transmit(seq, entry);
  }

  _transmit(seq, entry) {
    if (this.closed) return;
    this._op({ op: "tcp-data", seq, d: entry.d });
    entry.timer = setTimeout(() => {
      if (!this.inflight.has(seq)) return;
      if (++entry.tries >= MAX_TRIES) { this.log?.(`tunnel ${this.sid}: peer stopped answering`); return this.close(true); }
      this._transmit(seq, entry);
    }, RETRY_MS);
  }

  _sendClose() {
    if (!this.closed) this._op({ op: "tcp-close", seq: this.nextOut });
  }

  onData(seq, d) {
    if (!Number.isInteger(seq) || seq < 0 || typeof d !== "string") return;
    this._op({ op: "tcp-ack", seq });
    if (seq < this.nextIn || this.pending.has(seq)) return; // duplicate
    this.pending.set(seq, Buffer.from(fromB64u(d)));
    while (this.pending.has(this.nextIn)) {
      const buf = this.pending.get(this.nextIn);
      this.pending.delete(this.nextIn++);
      if (!this.socket.destroyed) this.socket.write(buf);
    }
    this._maybeEnd();
  }

  onAck(seq) {
    const e = this.inflight.get(seq);
    if (!e) return;
    clearTimeout(e.timer);
    this.inflight.delete(seq);
    if (this.paused && this.inflight.size < WINDOW / 2) { this.paused = false; this.socket.resume(); }
  }

  onClose(seq, error) {
    if (error) { this.log?.(`tunnel ${this.sid}: ${error}`); return this.close(false); }
    if (Number.isInteger(seq) && seq >= 0) { this.finAt = seq; this._maybeEnd(); }
  }

  _maybeEnd() {
    if (this.finAt !== null && this.nextIn >= this.finAt && !this.socket.destroyed) this.socket.end();
  }

  close(notify) {
    if (this.closed) return;
    this.closed = true;
    for (const e of this.inflight.values()) clearTimeout(e.timer);
    this.inflight.clear();
    if (notify) this._op({ op: "tcp-close", error: "connection reset" });
    if (!this.socket.destroyed) this.socket.destroy();
    this.onClosed?.();
  }
}

/** Shared op handlers: one registry of streams per Telix instance. */
function install(telix, log) {
  if (telix._tunnels) return telix._tunnels;
  const streams = new Map(); // `${peer}|${sid}` -> Stream
  const reg = { streams, exposed: new Set(), opening: new Map() };
  telix._tunnels = reg;
  const get = (from, op) => streams.get(`${from}|${op.sid}`);

  telix.onOp("tcp-open", (from, op, rel) => {
    if (rel?.kind !== "device" || typeof op.sid !== "string" || !SID_RE.test(op.sid)) return;
    const key = `${from}|${op.sid}`;
    if (streams.has(key)) return;
    if (!reg.exposed.has(op.port)) {
      telix._op(from, { op: "tcp-close", sid: op.sid, error: `port ${op.port} isn't shared on ${telix.me.name}` });
      return;
    }
    const socket = net.connect({ host: "127.0.0.1", port: op.port });
    const s = new Stream(telix, from, op.sid, socket, log);
    streams.set(key, s);
    s.onClosed = () => streams.delete(key);
    socket.once("connect", () => {
      log?.(`tunnel: ${telix.nameOf(from)} → port ${op.port}`);
      telix._op(from, { op: "tcp-opened", sid: op.sid });
      s.start();
    });
    socket.once("error", (err) => {
      if (!s.closed) { telix._op(from, { op: "tcp-close", sid: op.sid, error: `nothing answering on port ${op.port} (${err.code})` }); s.close(false); }
    });
  });

  telix.onOp("tcp-opened", (from, op) => {
    const w = reg.opening.get(`${from}|${op.sid}`);
    if (w) { reg.opening.delete(`${from}|${op.sid}`); w(null); }
  });
  telix.onOp("tcp-data", (from, op) => get(from, op)?.onData(op.seq, op.d));
  telix.onOp("tcp-ack", (from, op) => get(from, op)?.onAck(op.seq));
  telix.onOp("tcp-close", (from, op) => {
    const w = reg.opening.get(`${from}|${op.sid}`);
    if (w) { reg.opening.delete(`${from}|${op.sid}`); return w(new Error(op.error || "refused")); }
    get(from, op)?.onClose(op.seq, typeof op.error === "string" ? op.error.slice(0, 200) : null);
  });
  return reg;
}

/** Let your other devices reach these local ports on this device. */
export function exposePorts(telix, { ports, log }) {
  const reg = install(telix, log);
  for (const p of ports) reg.exposed.add(Number(p));
}

/** Listen on localPort here; each connection is tunnelled to remotePort on
 *  one of your devices (by ID or name). Resolves with the net.Server. */
export function forwardPort(telix, { localPort, device, remotePort, host = "127.0.0.1", log }) {
  const reg = install(telix, log);
  const server = net.createServer({ pauseOnConnect: true }, async (socket) => {
    const target = telix.devices().find((d) => !d.me && (d.id === device || d.name === device));
    if (!target) { log?.(`tunnel: no device called "${device}" in your devices`); return socket.destroy(); }
    const sid = b64u(crypto.getRandomValues(new Uint8Array(12)));
    const key = `${target.id}|${sid}`;
    const s = new Stream(telix, target.id, sid, socket, log);
    reg.streams.set(key, s);
    s.onClosed = () => reg.streams.delete(key);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reg.opening.delete(key); reject(new Error("no answer")); }, OPEN_TIMEOUT_MS);
        reg.opening.set(key, (err) => { clearTimeout(timer); err ? reject(err) : resolve(); });
        if (!telix._op(target.id, { op: "tcp-open", sid, port: Number(remotePort) })) {
          clearTimeout(timer); reg.opening.delete(key); reject(new Error("no route"));
        }
      });
    } catch (err) {
      log?.(`tunnel to ${target.name}:${remotePort} failed: ${err.message}`);
      return s.close(false);
    }
    s.start();
    socket.resume();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(localPort, host, () => {
      log?.(`tunnel: ${host === "127.0.0.1" ? "localhost" : host}:${localPort} → ${device}:${remotePort}`);
      resolve(server);
    });
  });
}

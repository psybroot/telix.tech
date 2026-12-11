// AI on your own devices.
//
// A home computer running an AI model runner (Ollama) offers it to your other
// devices over the mesh. Prompts and answers travel encrypted end to end,
// device to device: no cloud AI provider sees them.
//
//   const ai = telix.ai(macMiniId);
//   const models = await ai.models();                     // ["llama3.2", ...]
//   const answer = await ai.chat([{ role: "user", content: "Hi" }],
//                                { model: models[0], onToken: (t) => show(t) });
//
// On the computer with the models (Node.js native node):
//   serveAI(telix, { backend: ollama("http://127.0.0.1:11434") });

const RID = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const MAX_CHARS = 32_000;
const ROLES = ["system", "user", "assistant"];

function cleanMessages(list) {
  if (!Array.isArray(list) || !list.length || list.length > 60) return null;
  let total = 0;
  const out = [];
  for (const m of list) {
    if (!m || !ROLES.includes(m.role) || typeof m.content !== "string") return null;
    total += m.content.length;
    out.push({ role: m.role, content: m.content });
  }
  return total <= MAX_CHARS ? out : null;
}

// ---------- using AI on another of your devices ----------

export class AIClient {
  constructor(telix, deviceId) {
    this.t = telix;
    this.device = deviceId;
    AIClient.install(telix);
  }

  /** Wire the reply handlers once per Telix instance. */
  static install(telix) {
    if (telix._aiPending) return;
    telix._aiPending = new Map(); // rid -> handlers
    telix.onOp("ai-reply", (from, op) => {
      const p = telix._aiPending.get(op.rid);
      if (p && p.device === from) p.onReply(op);
    });
  }

  /** Model names available on that device. */
  models({ timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      const rid = RID();
      const timer = setTimeout(() => done(new Error("That device didn't answer.")), timeoutMs);
      const done = (err, v) => {
        clearTimeout(timer);
        this.t._aiPending.delete(rid);
        err ? reject(err) : resolve(v);
      };
      this.t._aiPending.set(rid, {
        device: this.device,
        onReply: (op) => (op.error ? done(new Error(op.error)) : done(null, Array.isArray(op.models) ? op.models.filter((m) => typeof m === "string") : [])),
      });
      this.t._sendDirect(this.device, { op: "ai-models", rid })
        .then((ok) => { if (!ok) done(new Error("No route to that device.")); });
    });
  }

  /** Stream a chat completion. Resolves with the full answer text. */
  chat(messages, { model, onToken, signal, firstTokenTimeoutMs = 120_000 } = {}) {
    const clean = cleanMessages(messages);
    if (!clean) return Promise.reject(new Error("Message too long."));
    return new Promise((resolve, reject) => {
      const rid = RID();
      const parts = new Map(); // seq -> op (answers can arrive out of order)
      let next = 0;
      let text = "";
      let timer = setTimeout(() => finish(new Error("No answer from that device.")), firstTokenTimeoutMs);
      // A slow model can take minutes before its first word; keep the thread open meanwhile.
      const release = this.t.mesh.hold(this.device);
      const finish = (err) => {
        release();
        clearTimeout(timer);
        this.t._aiPending.delete(rid);
        signal?.removeEventListener("abort", onAbort);
        err ? reject(err) : resolve(text);
      };
      const onAbort = () => {
        this.t._op(this.device, { op: "ai-cancel", rid });
        finish(new DOMException("Stopped", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort);
      this.t._aiPending.set(rid, {
        device: this.device,
        onReply: (op) => {
          if (!Number.isInteger(op.seq) || op.seq < next || parts.has(op.seq)) return;
          parts.set(op.seq, op);
          clearTimeout(timer);
          timer = setTimeout(() => finish(new Error("The answer stopped arriving.")), 60_000);
          while (parts.has(next)) {
            const p = parts.get(next);
            parts.delete(next++);
            if (typeof p.text === "string" && p.text) {
              text += p.text;
              onToken?.(p.text);
            }
            if (p.error) return finish(new Error(p.error));
            if (p.done) return finish(null);
          }
        },
      });
      this.t._sendDirect(this.device, { op: "ai-chat", rid, model, messages: clean })
        .then((ok) => { if (!ok) finish(new Error("No route to that device.")); });
    });
  }
}

// ---------- offering AI from this device ----------

/** Ollama backend: https://ollama.com (runs open models locally). */
export function ollama(base = "http://127.0.0.1:11434") {
  return {
    name: "Ollama",
    async models() {
      const r = await fetch(new URL("/api/tags", base));
      if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
      const j = await r.json();
      return (j.models ?? []).map((m) => m.name).filter(Boolean);
    },
    async *chat(model, messages, signal) {
      const r = await fetch(new URL("/api/chat", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages, stream: true }),
        signal,
      });
      if (!r.ok) throw new Error(`Ollama answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const j = JSON.parse(line);
          if (j.error) throw new Error(j.error);
          if (j.message?.content) yield j.message.content;
          if (j.done) return;
        }
      }
    },
  };
}

/**
 * Serve a local AI backend to your own devices (and optionally contacts).
 * @param {import("./sdk.js").Telix} telix
 * @param {{ backend: ReturnType<typeof ollama>, allowContacts?: boolean, maxConcurrent?: number, log?: Function }} o
 */
export function serveAI(telix, { backend, allowContacts = false, maxConcurrent = 2, log = () => {} }) {
  const running = new Map(); // rid -> AbortController
  const allowed = (rel) => rel?.kind === "device" || (allowContacts && rel?.kind === "contact");
  const reply = (to, body) => telix._op(to, { op: "ai-reply", ...body });

  telix.onOp("ai-models", async (from, op, rel) => {
    if (!allowed(rel) || typeof op.rid !== "string") return;
    try {
      reply(from, { rid: op.rid, models: await backend.models() });
    } catch (err) {
      reply(from, { rid: op.rid, error: `The AI on this device isn't running (${err.message}).` });
    }
  });

  telix.onOp("ai-cancel", (from, op) => {
    const r = running.get(op.rid);
    if (r && r.from === from) r.ctl.abort();
  });

  telix.onOp("ai-chat", async (from, op, rel) => {
    if (!allowed(rel) || typeof op.rid !== "string" || running.has(op.rid)) return;
    let seq = 0;
    const send = (body) => reply(from, { rid: op.rid, seq: seq++, ...body });
    const messages = cleanMessages(op.messages);
    if (!messages) return send({ error: "Message too long." });
    if (running.size >= maxConcurrent) return send({ error: "Busy with other questions. Try again in a moment." });

    const ctl = new AbortController();
    running.set(op.rid, { ctl, from });
    // Keep the thread back to the asker open while the model works (it can be quiet for minutes).
    const release = telix.mesh.hold(from);
    const started = Date.now();
    let pending = "";
    let flushAt = 0;
    const flush = () => { if (pending) { send({ text: pending }); pending = ""; } };
    try {
      const models = await backend.models();
      const model = typeof op.model === "string" && models.includes(op.model) ? op.model : models[0];
      if (!model) throw new Error("No models installed. Try: ollama pull llama3.2");
      log(`ai: ${telix.nameOf(from)} asked ${model}`);
      for await (const piece of backend.chat(model, messages, ctl.signal)) {
        pending += piece;
        // Batch tokens a little: fewer, larger encrypted messages.
        if (Date.now() >= flushAt || pending.length > 1500) { flush(); flushAt = Date.now() + 80; }
      }
      flush();
      send({ done: true, model, ms: Date.now() - started });
    } catch (err) {
      flush();
      if (err.name !== "AbortError") send({ error: err.message || "The AI failed." });
    } finally {
      release();
      running.delete(op.rid);
    }
  });

  return telix.setCaps([...new Set([...(telix.devices().find((d) => d.me)?.caps ?? []), "ai"])]);
}

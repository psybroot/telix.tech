// Telix node as an MCP server: lets an AI app on this computer (Claude Desktop,
// Claude Code, any MCP client) use your Telix devices: see them, send them text
// and files, read what was dropped here, and ask the AI running on them.
//
// Off by default. Turned on, and limited, by ~/.telix/mcp-policy.json
// ("telix node mcp on" writes one). Every call is written to a hash-chained
// audit log, ~/.telix/audit/mcp.jsonl, that "telix node audit verify" checks.
//
// Transports:
//   HTTP   POST http://127.0.0.1:7070/mcp   (same port as /health; this computer only;
//          needs "Authorization: Bearer <token from ~/.telix/mcp-token>")
//   stdio  "telix node mcp"                  (relays to the running node; this is what
//          Claude Desktop and Claude Code launch)

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";

export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "telix", title: "Telix", version: process.env.TELIX_VERSION ?? "dev" };
const INSTRUCTIONS =
  "Telix connects this computer to the owner's other devices and contacts over a private " +
  "peer-to-peer network. Use devices_list first to see who is online. Text and files you send " +
  "arrive on the other device right away and can't be recalled, so send only what the user asked for.";

// ---------------------------------------------------------------- policy

/** What a fresh policy allows once MCP is turned on. Sending files and reading
 *  drops stay off until the owner turns them on, since they touch files. */
export const DEFAULT_POLICY = {
  enabled: false,
  tools: {
    devices_list: true,
    node_status: true,
    ai_models: true,
    send_text: true,
    send_file: false,
    drops_list: true,
    drop_read: false,
    ai_ask: true,
    ai_result: true,
  },
  sendTo: "devices",          // "devices" (yours only) or "devices+contacts"
  fileRoots: [],              // folders send_file may send from
  maxFileMB: 100,
  toolTimeoutSec: 120,        // longest an AI answer may take
  replyWithinSec: 120,        // after this, ai_ask returns a handle (set 50 behind a 60 s portal)
  maxCallsPerMinute: 30,
  auditMonths: 13,            // the audit log rotates monthly; older months are deleted
};

export function policyPath(dataDir) { return join(dataDir, "mcp-policy.json"); }
export function tokenPath(dataDir) { return join(dataDir, "mcp-token"); }
export function auditPath(dataDir) { return join(dataDir, "audit", "mcp.jsonl"); }

/** The policy as written, filled in with defaults. A broken file means off. */
export function readPolicy(dataDir) {
  let raw;
  try { raw = JSON.parse(readFileSync(policyPath(dataDir), "utf8")); } catch (err) {
    return { ...DEFAULT_POLICY, enabled: false, problem: err.code === "ENOENT" ? null : `can't read mcp-policy.json: ${err.message}` };
  }
  const p = { ...DEFAULT_POLICY, ...raw, tools: { ...DEFAULT_POLICY.tools, ...(raw.tools ?? {}) } };
  p.enabled = raw.enabled === true;
  p.fileRoots = Array.isArray(p.fileRoots) ? p.fileRoots.filter((r) => typeof r === "string") : [];
  p.toolTimeoutSec = clamp(p.toolTimeoutSec, 5, 3600, 120);
  p.replyWithinSec = clamp(p.replyWithinSec, 5, p.toolTimeoutSec, p.toolTimeoutSec);
  p.maxCallsPerMinute = clamp(p.maxCallsPerMinute, 1, 10_000, 30);
  p.maxFileMB = clamp(p.maxFileMB, 1, 4096, 100);
  p.auditMonths = clamp(p.auditMonths, 1, 1200, 13);
  return p;
}

function clamp(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

/** The bearer token local clients present. Created (0600) on first use. */
export async function ensureToken(dataDir) {
  const file = tokenPath(dataDir);
  try { return (await readFile(file, "utf8")).trim(); } catch {}
  const token = randomBytes(32).toString("base64url");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(file, token + "\n", { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  return token;
}

// ---------------------------------------------------------------- audit log

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const ZERO = "0".repeat(64);
const month = (iso) => iso.slice(0, 7);   // "2026-12"

/** Append-only JSON lines in ~/.telix/audit/mcp.jsonl. Each entry carries the hash of
 *  the one before it, so a removed or edited line breaks the chain (verifyAudit).
 *  At the start of a new month the file is renamed mcp-YYYY-MM.jsonl and the chain
 *  carries on into a fresh mcp.jsonl; months older than `keepMonths` are deleted. */
export class AuditLog {
  constructor(file, keepMonths = () => 13) {
    this.file = file;
    this.dir = join(file, "..");
    this.keepMonths = keepMonths;
    this.prev = null;
    this.seq = 0;
    this.lastMonth = null;
    this.chain = Promise.resolve();
  }

  async _load() {
    if (this.prev !== null) return;
    this.prev = ZERO;
    const last = await lastEntry(this.file) ?? await lastEntry(await newestArchive(this.dir));
    if (last) { this.prev = last.hash; this.seq = last.seq; this.lastMonth = month(last.ts); }
  }

  async _rotate(now) {
    if (!this.lastMonth || this.lastMonth === month(now) || !existsSync(this.file)) return;
    const archived = join(this.dir, `mcp-${this.lastMonth}.jsonl`);
    if (!existsSync(archived)) await rename(this.file, archived);
    // Keep the most recent `keepMonths` months (counting this one).
    const [y, m] = month(now).split("-").map(Number);
    const n = y * 12 + (m - 1) - (this.keepMonths() - 1);
    const oldest = `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
    for (const f of await archives(this.dir)) {
      if (f.month < oldest) await unlink(join(this.dir, f.name)).catch(() => {});
    }
  }

  write(entry) {
    this.chain = this.chain.then(async () => {
      await this._load();
      const ts = new Date().toISOString();
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await this._rotate(ts);
      const e = { seq: this.seq + 1, ts, ...entry, prev: this.prev };
      e.hash = sha256(JSON.stringify(e));
      await appendFile(this.file, JSON.stringify(e) + "\n", { mode: 0o600 });
      this.prev = e.hash;
      this.seq = e.seq;
      this.lastMonth = month(ts);
    }).catch((err) => console.error(`mcp audit: couldn't write: ${err.message}`));
    return this.chain;
  }
}

async function archives(dir) {
  let names = [];
  try { names = await readdir(dir); } catch {}
  return names.map((name) => ({ name, month: name.match(/^mcp-(\d{4}-\d{2})\.jsonl$/)?.[1] }))
    .filter((f) => f.month).sort((a, b) => a.month.localeCompare(b.month));
}

async function newestArchive(dir) {
  const a = await archives(dir);
  return a.length ? join(dir, a[a.length - 1].name) : null;
}

async function lastEntry(file) {
  if (!file) return null;
  try {
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const e = JSON.parse(lines[lines.length - 1]);
    return typeof e.hash === "string" && typeof e.ts === "string" && Number.isInteger(e.seq) ? e : null;
  } catch { return null; }
}

/** Every entry, oldest first, across the archived months and the current file. */
export async function readAudit(file) {
  const dir = join(file, "..");
  const files = [...(await archives(dir)).map((f) => join(dir, f.name)), file];
  const out = [];
  for (const f of files) {
    let text;
    try { text = await readFile(f, "utf8"); } catch { continue; }
    text.split("\n").forEach((line, i) => { if (line) out.push({ file: basename(f), line: i + 1, raw: line }); });
  }
  return out;
}

/** Check the whole chain. Returns { ok, entries, brokenAt?, reason?, trimmed? }.
 *  `trimmed`: the oldest months were deleted by rotation, so the chain starts mid-way. */
export async function verifyAudit(file) {
  const rows = await readAudit(file);
  let prev = null;
  let trimmed = false;
  for (let i = 0; i < rows.length; i++) {
    const at = `${rows[i].file} line ${rows[i].line}`;
    let e;
    try { e = JSON.parse(rows[i].raw); } catch { return { ok: false, entries: rows.length, brokenAt: at, reason: "not JSON" }; }
    const { hash, ...rest } = e;
    if (prev === null) { trimmed = e.prev !== ZERO; prev = e.prev; }
    if (e.prev !== prev) return { ok: false, entries: rows.length, brokenAt: at, reason: "a line before it is missing or changed" };
    if (sha256(JSON.stringify(rest)) !== hash) return { ok: false, entries: rows.length, brokenAt: at, reason: "this line was changed" };
    prev = hash;
  }
  return { ok: true, entries: rows.length, trimmed };
}

// ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: "node_status",
    title: "This Telix node's status",
    description: "Whether this computer's Telix node is linked to the network, how many links it has, its role, uptime, AI and clock.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ai_models",
    title: "AI models on a device",
    description: "The AI models a device offers (leave out device for this computer, or else the first online device with AI).",
    inputSchema: {
      type: "object",
      properties: { device: { type: "string", description: "Device name (optional)" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "devices_list",
    title: "List Telix devices and contacts",
    description: "Your Telix devices and contacts, whether each is online, and what it offers (\"ai\": answers questions with a local model; \"drop-folder\": saves what you send it).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_text",
    title: "Send text to a device or contact",
    description: "Send a piece of text (up to 64k characters) to one of your devices or a contact, by name. It arrives straight away and can't be recalled.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Device or contact name, as devices_list shows it" },
        text: { type: "string", description: "The text to send" },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "send_file",
    title: "Send a file to a device or contact",
    description: "Send a file from this computer to one of your devices or a contact. Only files inside the folders the owner allowed can be sent.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Device or contact name" },
        path: { type: "string", description: "Absolute path of the file on this computer" },
      },
      required: ["to", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "drops_list",
    title: "List files dropped here",
    description: "Files and text your devices dropped onto this computer, newest first.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 200, description: "How many (default 20)" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "drop_read",
    title: "Read a text file dropped here",
    description: "Read a text file from the drops folder (up to 100 KB), by the name drops_list shows.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ai_ask",
    title: "Ask the AI on one of your devices",
    description: "Ask a question of the AI model running on one of your devices (one whose offers include \"ai\"). Leave out device to use this computer if it runs one, or else the first online device that does. Long answers may come back as a handle: pass it to ai_result.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        device: { type: "string", description: "Device name (optional)" },
        model: { type: "string", description: "Model name (optional; the device's default otherwise)" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ai_result",
    title: "Get a pending AI answer",
    description: "Wait for, and return, an answer that ai_ask handed back as a handle.",
    inputSchema: {
      type: "object",
      properties: { handle: { type: "string" } },
      required: ["handle"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

class ToolError extends Error {}

/** The MCP service. `ctx` is what the node gives it:
 *  { telix, dataDir, dropDir, ollamaUrl, aiOnHere, log } */
export function createMcp(ctx) {
  const audit = new AuditLog(auditPath(ctx.dataDir), () => readPolicy(ctx.dataDir).auditMonths);
  const jobs = new Map();         // handle -> { promise, result?, error?, started, device }
  const recent = [];              // call timestamps, for the rate limit
  let token = null;

  const policy = () => readPolicy(ctx.dataDir);
  // Have the token ready for local clients as soon as MCP is on (even if the policy was written by hand).
  if (policy().enabled) ensureToken(ctx.dataDir).then((t) => { token = t; }, () => {});

  // ---- who's who

  function people(p) {
    const t = ctx.telix;
    const devices = t.devices().map((d) => ({ kind: "device", id: d.id, name: d.name, online: d.online, me: d.me, offers: d.caps ?? [] }));
    const contacts = t.contacts().map((f) => ({
      kind: "contact", id: f.webId, name: f.name, online: f.online,
      devices: f.devices.map((d) => ({ name: d.name, online: d.online })),
    }));
    return { devices, contacts, contactsAllowed: p.sendTo === "devices+contacts" };
  }

  function findTarget(p, name) {
    const n = String(name ?? "").trim().toLowerCase();
    if (!n) throw new ToolError("Say which device or contact to send to.");
    const { devices, contacts } = people(p);
    const dev = devices.find((d) => !d.me && (d.name.toLowerCase() === n || d.id === name));
    if (dev) return dev;
    if (devices.find((d) => d.me && d.name.toLowerCase() === n)) throw new ToolError("That's this computer.");
    const c = contacts.find((x) => x.name.toLowerCase() === n || x.id === name);
    if (c) {
      if (p.sendTo !== "devices+contacts") throw new ToolError(`${c.name} is a contact, and this computer's policy only allows sending to your own devices.`);
      return c;
    }
    const names = [...devices.filter((d) => !d.me).map((d) => d.name), ...(p.sendTo === "devices+contacts" ? contacts.map((c) => c.name) : [])];
    throw new ToolError(`No device or contact called "${name}". Known: ${names.join(", ") || "none yet"}.`);
  }

  // ---- AI

  async function askHere(prompt, model, signal) {
    const base = ctx.ollamaUrl.replace(/\/$/, "");
    if (!model) {
      const tags = await fetch(`${base}/api/tags`, { signal }).then((r) => r.json());
      model = tags.models?.[0]?.name;
      if (!model) throw new ToolError("This computer's Ollama has no models.");
    }
    const r = await fetch(`${base}/api/chat`, {
      method: "POST", signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: prompt }] }),
    });
    if (!r.ok) throw new ToolError(`Ollama said ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return { text: (await r.json()).message?.content ?? "", model };
  }

  function pickAiDevice(name) {
    const devs = ctx.telix.devices();
    if (name) {
      const d = devs.find((x) => x.name.toLowerCase() === String(name).toLowerCase() || x.id === name);
      if (!d) throw new ToolError(`No device called "${name}".`);
      if (d.me ? !ctx.aiOnHere() : !(d.caps ?? []).includes("ai")) throw new ToolError(`${d.name} doesn't offer AI.`);
      if (!d.online) throw new ToolError(`${d.name} isn't online.`);
      return d;
    }
    const here = devs.find((d) => d.me);
    if (ctx.aiOnHere()) return here;
    const d = devs.find((x) => !x.me && x.online && (x.caps ?? []).includes("ai"));
    if (!d) throw new ToolError("None of your online devices offers AI right now.");
    return d;
  }

  function startAi(p, { prompt, device, model }) {
    if (typeof prompt !== "string" || !prompt.trim()) throw new ToolError("Ask something.");
    const d = pickAiDevice(device);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), p.toolTimeoutSec * 1000);
    const promise = (d.me
      ? askHere(prompt, model, ctl.signal)
      : ctx.telix.ai(d.id).chat([{ role: "user", content: prompt }], { model, signal: ctl.signal, firstTokenTimeoutMs: p.toolTimeoutSec * 1000 })
        .then((text) => ({ text, model: model ?? "default" })))
      .catch((err) => { throw err.name === "AbortError" ? new ToolError(`No full answer within ${p.toolTimeoutSec} s.`) : err; })
      .finally(() => clearTimeout(timer));
    const handle = `ai_${randomBytes(9).toString("base64url")}`;
    const job = { promise, device: d.name, started: Date.now() };
    promise.then((r) => { job.result = r; }, (e) => { job.error = e; });
    jobs.set(handle, job);
    setTimeout(() => jobs.delete(handle), (p.toolTimeoutSec + 600) * 1000).unref?.();
    return { handle, job };
  }

  async function waitJob(handle, job, sec) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r("late"), sec * 1000); });
    const out = await Promise.race([job.promise.then(() => "done", () => "done"), late]);
    clearTimeout(timer);
    if (out === "late") {
      return text(`Still thinking on ${job.device}. Call ai_result with handle "${handle}" to get the answer.`,
        { pending: true, handle, device: job.device });
    }
    jobs.delete(handle);
    if (job.error) throw job.error instanceof ToolError ? job.error : new ToolError(`${job.device}: ${job.error.message}`);
    return text(job.result.text, { device: job.device, model: job.result.model });
  }

  // ---- the tools

  const handlers = {
    node_status: async () => {
      const st = ctx.status();
      return text(JSON.stringify(st, null, 2), st);
    },

    ai_models: async (p, a) => {
      const d = pickAiDevice(a.device);
      const signal = AbortSignal.timeout(15_000);
      const models = d.me
        ? ((await fetch(`${ctx.ollamaUrl.replace(/\/$/, "")}/api/tags`, { signal }).then((r) => r.json())).models ?? []).map((m) => m.name)
        : await ctx.telix.ai(d.id).models();
      return text(models.length ? `${d.name}: ${models.join(", ")}` : `${d.name} has no models.`, { device: d.name, models });
    },

    devices_list: async (p) => {
      const all = people(p);
      return text(JSON.stringify(all, null, 2), all);
    },

    send_text: async (p, a) => {
      const target = findTarget(p, a.to);
      if (!target.online) throw new ToolError(`${target.name} isn't online right now.`);
      // Devices on 0.2.2 and later confirm a text; wait a little for that.
      const ackId = randomBytes(9).toString("base64url");
      const acked = new Promise((resolve) => {
        const on = (e) => { if (e.detail.id === ackId) { done(); resolve(e.detail.name); } };
        const timer = setTimeout(() => { done(); resolve(null); }, 15_000);
        const done = () => { clearTimeout(timer); ctx.telix.removeEventListener("text-ack", on); };
        ctx.telix.addEventListener("text-ack", on);
      });
      const n = ctx.telix.sendText(target.id, String(a.text ?? ""), { id: ackId });
      if (!n) throw new ToolError(`Couldn't reach ${target.name}.`);
      const by = await acked;
      return by
        ? text(`Delivered to ${by}.`, { to: target.name, delivered: true, receivedBy: by })
        : text(`Sent to ${target.name} (not confirmed yet).`, { to: target.name, delivered: false });
    },

    send_file: async (p, a) => {
      if (!p.fileRoots.length) throw new ToolError("No folders are allowed for sending (fileRoots in mcp-policy.json).");
      const target = findTarget(p, a.to);
      if (!target.online) throw new ToolError(`${target.name} isn't online right now.`);
      let real;
      try { real = await realpath(String(a.path ?? "")); } catch { throw new ToolError("No such file."); }
      const roots = await Promise.all(p.fileRoots.map((r) => realpath(r).catch(() => null)));
      if (!roots.some((r) => r && (real === r || real.startsWith(r.endsWith(sep) ? r : r + sep)))) {
        throw new ToolError("That file isn't in a folder the owner allowed for sending.");
      }
      const st = await stat(real);
      if (!st.isFile()) throw new ToolError("That's not a file.");
      if (st.size > p.maxFileMB * 1024 * 1024) throw new ToolError(`Files can be up to ${p.maxFileMB} MB here.`);
      const file = new File([await readFile(real)], basename(real));
      const snap = await waitTransfer(ctx.telix, ctx.telix.sendFile(target.id, file), p.toolTimeoutSec);
      if (snap.status !== "done") throw new ToolError(snap.error ?? `Transfer ${snap.status}.`);
      return text(`Sent ${snap.name} (${snap.size} bytes) to ${target.name}.`, { to: target.name, name: snap.name, size: snap.size, path: real });
    },

    drops_list: async (p, a) => {
      const limit = clamp(a.limit, 1, 200, 20);
      let names = [];
      try { names = await readdir(ctx.dropDir); } catch {}
      const files = [];
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const st = await stat(join(ctx.dropDir, name)).catch(() => null);
        if (st?.isFile()) files.push({ name, size: st.size, received: st.mtime.toISOString() });
      }
      files.sort((x, y) => y.received.localeCompare(x.received));
      const list = files.slice(0, limit);
      return text(list.length ? list.map((f) => `${f.received}  ${f.size} B  ${f.name}`).join("\n") : "Nothing dropped here yet.", { files: list });
    },

    drop_read: async (p, a) => {
      const name = basename(String(a.name ?? ""));
      if (!name || name !== a.name) throw new ToolError("Give a file name from drops_list.");
      const path = join(ctx.dropDir, name);
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) throw new ToolError("No such file in the drops folder.");
      if (st.size > 100 * 1024) throw new ToolError("That file is over 100 KB.");
      const buf = await readFile(path);
      if (buf.includes(0)) throw new ToolError("That's not a text file.");
      return text(buf.toString("utf8"));
    },

    ai_ask: async (p, a) => {
      const { handle, job } = startAi(p, a);
      return waitJob(handle, job, p.replyWithinSec);
    },

    ai_result: async (p, a) => {
      const job = jobs.get(String(a.handle ?? ""));
      if (!job) throw new ToolError("No such answer (it may have been collected already, or expired).");
      return waitJob(a.handle, job, p.replyWithinSec);
    },
  };

  /** What the audit log keeps of a call's arguments. */
  function auditArgs(p, tool, a) {
    const out = { ...a };
    for (const k of ["text", "prompt"]) {
      if (typeof out[k] === "string") out[k] = { chars: out[k].length, sha256: sha256(out[k]) };
    }
    return out;
  }

  async function callTool(name, args, client) {
    const p = policy();
    const started = Date.now();
    const a = args && typeof args === "object" ? args : {};
    let result, error;
    try {
      if (!handlers[name]) throw new ToolError(`Unknown tool ${name}.`);
      if (!p.tools[name]) throw new ToolError(`${name} is turned off on this computer (mcp-policy.json).`);
      const now = Date.now();
      while (recent.length && now - recent[0] > 60_000) recent.shift();
      if (recent.length >= p.maxCallsPerMinute) throw new ToolError(`Too many calls (limit ${p.maxCallsPerMinute} a minute).`);
      recent.push(now);
      result = await handlers[name](p, a);
    } catch (err) {
      error = err instanceof ToolError ? err.message : `Something went wrong: ${err.message}`;
      result = { content: [{ type: "text", text: error }], isError: true };
    }
    await audit.write({
      tool: name, args: auditArgs(p, name, a), client,
      ok: !error, ...(error ? { error } : {}),
      ...(result.structuredContent?.handle ? { handle: result.structuredContent.handle } : {}),
      result: sha256(JSON.stringify(result.content)),
      ms: Date.now() - started,
    });
    ctx.log?.(`mcp: ${name} ${error ? `refused/failed: ${error}` : "ok"}`);
    return result;
  }

  // ---------------------------------------------------------------- JSON-RPC

  function info(version) {
    const p = policy();
    return {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
      _meta: { "tech.telix/device": ctx.telix.me.name, "tech.telix/toolTimeoutSec": p.toolTimeoutSec },
    };
  }

  async function rpc(msg, client) {
    const { id, method, params } = msg ?? {};
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    if (msg?.jsonrpc !== "2.0" || typeof method !== "string") return fail(-32600, "Invalid request");
    const isNote = id === undefined;
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return reply(info(PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0]));
      }
      case "server/discover":
        return reply({ ...info(PROTOCOL_VERSIONS[0]), supportedVersions: PROTOCOL_VERSIONS });
      case "ping":
        return reply({});
      case "tools/list": {
        const p = policy();
        return reply({ tools: TOOLS.filter((t) => p.tools[t.name]) });
      }
      case "tools/call":
        return reply(await callTool(params?.name, params?.arguments, client));
      default:
        return isNote ? null : fail(-32601, `Method not found: ${method}`);
    }
  }

  // ---------------------------------------------------------------- HTTP

  /** Handle a request to /mcp. `port` is the port the node listens on. */
  async function handleHttp(req, res, port) {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const p = policy();
    if (!p.enabled) return send(404, { error: p.problem ?? "MCP is off on this node. Turn it on with: telix node mcp on" });

    // This computer only: refuse other machines (even if TELIX_HTTP_HOST opens the port up),
    // other Host names (DNS rebinding) and web pages.
    const from = String(req.socket?.remoteAddress ?? "");
    if (!/^(127\.|::1$|::ffff:127\.)/.test(from)) return send(403, { error: "this computer only" });
    const host = String(req.headers.host ?? "").toLowerCase();
    const okHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    if (!okHosts.includes(host)) return send(403, { error: "wrong Host" });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) return send(403, { error: "web pages can't use this" });

    token ??= await ensureToken(ctx.dataDir);
    const given = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(given), b = Buffer.from(token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return send(401, { error: "missing or wrong token (see ~/.telix/mcp-token)" }, { "www-authenticate": "Bearer" });
    }

    if (req.method === "GET") return send(405, { error: "no event stream here; POST JSON-RPC" }, { allow: "POST" });
    if (req.method === "DELETE") return send(405, undefined, { allow: "POST" });
    if (req.method !== "POST") return send(405, undefined, { allow: "POST" });

    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024 * 1024) return send(413, { error: "too big" });
    }
    let msg;
    try { msg = JSON.parse(body); } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    const client = String(req.headers["user-agent"] ?? req.headers["x-telix-client"] ?? "http").slice(0, 80);
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => rpc(m, client)))).filter(Boolean);
      return out.length ? send(200, out) : send(202);
    }
    const out = await rpc(msg, client);
    return out ? send(200, out) : send(202);
  }

  return { handleHttp, rpc, callTool, enabled: () => policy().enabled, tools: TOOLS };
}

/** Wait for an outgoing transfer to finish (or fail), up to `sec` seconds. */
function waitTransfer(telix, snap, sec) {
  const terminal = (s) => s.error || ["done", "declined", "failed", "cancelled", "canceled"].includes(s.status);
  if (terminal(snap)) return Promise.resolve(snap);
  return new Promise((resolve) => {
    let last = snap;
    const onT = (e) => {
      if (e.detail.xid !== snap.xid) return;
      last = e.detail;
      if (terminal(last)) finish();
    };
    const timer = setTimeout(() => { last = { ...last, status: "still sending", error: `Still sending after ${sec} s; it will keep going.` }; finish(); }, sec * 1000);
    const finish = () => { clearTimeout(timer); telix.removeEventListener("transfer", onT); resolve(last); };
    telix.addEventListener("transfer", onT);
  });
}

function text(s, structured) {
  return { content: [{ type: "text", text: s }], ...(structured ? { structuredContent: structured } : {}) };
}

// ---------------------------------------------------------------- stdio relay

/** "telix node mcp": an MCP server on stdin/stdout that relays to the running node,
 *  so the node's key, links and policy stay in one place. */
export async function runStdio({ dataDir, port }) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const tokenFile = tokenPath(dataDir);
  const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const err = (id, message) => out({ jsonrpc: "2.0", id: id ?? null, error: { code: -32000, message } });

  let buf = "";
  let pending = 0;
  let ended = false;
  const maybeExit = () => { if (ended && !pending) process.exit(0); };

  async function relay(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    let token = "";
    try { token = readFileSync(tokenFile, "utf8").trim(); } catch { token = await ensureToken(dataDir).catch(() => ""); }
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}`, "x-telix-client": "stdio" },
        body: line,
      });
      if (r.status === 202) return;
      const body = await r.json().catch(() => ({}));
      if (r.ok) return out(body);
      if (msg.id !== undefined) err(msg.id, body.error ?? `node answered ${r.status}`);
    } catch {
      if (msg.id !== undefined) err(msg.id, `The Telix node isn't running on this computer (nothing on 127.0.0.1:${port}). Start it with: telix node install`);
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      pending++;
      relay(line).finally(() => { pending--; maybeExit(); });
    }
  });
  process.stdin.on("end", () => { ended = true; maybeExit(); });
}

/** Turn MCP on or off in the policy file, keeping anything else the owner set. */
export async function setEnabled(dataDir, on) {
  const file = policyPath(dataDir);
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(await readFile(file, "utf8")); } catch (e) { throw new Error(`mcp-policy.json isn't valid JSON (${e.message}); fix or delete it first`); }
  } else {
    raw = { ...DEFAULT_POLICY, tools: { ...DEFAULT_POLICY.tools } };
  }
  raw.enabled = on;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  if (on) await ensureToken(dataDir);
  return readPolicy(dataDir);
}

// MCP in the node (node/mcp.mjs) end to end, in one process: two devices on a local
// bridge, paired; the first serves MCP. Checks the guards (token, Origin, off by default,
// policy), every tool, the stdio relay (telix node mcp) and the hash-chained audit log.
//
//   cd node && npm install && cd .. && node tests/mcp.mjs
//   (also under Deno:  node/node_modules/.bin/deno run -A tests/mcp.mjs)

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "../node/package.json"));
const { RTCPeerConnection } = require("node-datachannel/polyfill");
const { Telix, memoryStore } = await import("../client/sdk.js");
const mcpLib = await import("../node/mcp.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (ok, what, extra = "") => { ok ? passed++ : failed++; console.log(`${ok ? "ok  " : "FAIL"}  ${what}${!ok && extra ? `  (${extra})` : ""}`); };
const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(150); }
  return false;
};

const kids = [];
process.on("exit", () => kids.forEach((k) => k.kill()));
const BRIDGE_PORT = 18800 + Math.floor(Math.random() * 100);
const bridge = spawn(process.execPath, [...(globalThis.Deno ? ["run", "-A"] : []), join(HERE, "fake-bridge.mjs"), String(BRIDGE_PORT)],
  { stdio: ["ignore", "pipe", "inherit"] });
kids.push(bridge);
await new Promise((r) => bridge.stdout.once("data", r));
const url = `http://127.0.0.1:${BRIDGE_PORT}`;

const keys = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
const start = (name) => Telix.start({
  url, network: "test-mcp", keys: keys(), device: name, store: memoryStore(),
  meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 },
}).then(async (t) => t);
const a = await Telix.start({ url, network: "test-mcp", keys: await keys(), device: "hub", store: memoryStore(),
  meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 } });
const b = await Telix.start({ url, network: "test-mcp", keys: await keys(), device: "laptop", store: memoryStore(),
  meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 } });
void start;

// Pair: b joins a's devices.
const inv = a.createInvite("device", "https://telix.tech/");
await b.acceptInvite(inv.invite ?? (await import("../client/sdk.js")).parseInvite(inv.url), { device: "laptop" });
check(await until(() => a.devices().some((d) => d.name === "laptop" && d.online)), "the two devices are paired and online");

// What arrives at b.
const texts = [], files = [];
b.addEventListener("text", (e) => texts.push(e.detail.text));
b.addEventListener("file", (e) => files.push(e.detail));
b.addEventListener("transfer", (e) => {
  const x = e.detail;
  if (x.dir === "in" && x.status === "offered" && b.transfers.accept) b.transfers.accept(x.xid);
});

// a offers AI from a stand-in for Ollama: one model that echoes.
let slow = false;
const ollama = createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "tiny" }] }));
  const j = JSON.parse(body);
  if (slow) await sleep(typeof slow === "number" ? slow : 2500);
  res.end(JSON.stringify({ message: { role: "assistant", content: `echo(${j.model}): ${j.messages.at(-1).content}` }, done: true }));
});
const OLLAMA = await new Promise((r) => ollama.listen(0, "127.0.0.1", () => r(ollama.address().port)));
await a.setCaps(["ai", "drop-folder"]);

const dataDir = await mkdtemp(join(tmpdir(), "telix-mcp-"));
const dropDir = join(dataDir, "drops");
await mkdir(dropDir);
await writeFile(join(dropDir, "note.txt"), "hello from a drop");
await writeFile(join(dropDir, "photo.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));

const mcp = mcpLib.createMcp({
  telix: a, dataDir, dropDir, ollamaUrl: `http://127.0.0.1:${OLLAMA}`, aiOnHere: () => true,
  status: () => ({ name: "hub", role: "peer", links: a.mesh.neighbours().length, devices: a.devices().length, ai: "on", clock: { ok: true }, uptimeSec: 60 }),
});
const server = createServer((req, res) => mcp.handleHttp(req, res, PORT));
const PORT = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
let token = "";

let rid = 0;
async function call(method, params, { auth = token, headers = {} } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const tool = async (name, args = {}) => (await call("tools/call", { name, arguments: args })).body?.result;
const json = (res) => res?.structuredContent;

// ---- guards
const setPolicy = async (changes) => {
  const cur = JSON.parse(await readFile(mcpLib.policyPath(dataDir), "utf8"));
  await writeFile(mcpLib.policyPath(dataDir), JSON.stringify({ ...cur, ...changes, tools: { ...cur.tools, ...(changes.tools ?? {}) } }));
};
const off = await call("initialize", {}, { auth: null });
check(off.status === 404 && /off/.test(off.body?.error ?? ""), "off by default", JSON.stringify(off.body));
await mcpLib.setEnabled(dataDir, true);
token = (await readFile(mcpLib.tokenPath(dataDir), "utf8")).trim();
check((await call("initialize", {}, { auth: null })).status === 401, "no token: refused (401)");
check((await call("initialize", {}, { auth: "x".repeat(token.length) })).status === 401, "wrong token: refused");
check((await call("initialize", {}, { headers: { origin: "https://evil.example" } })).status === 403, "a web page (Origin): refused");
const { request } = await import("node:http");
const rebound = await new Promise((resolve) => {
  const r = request({ host: "127.0.0.1", port: PORT, path: "/mcp", method: "POST",
    headers: { host: `evil.example:${PORT}`, authorization: `Bearer ${token}`, "content-type": "application/json" } },
  (res) => { res.resume(); resolve(res.statusCode); });
  r.end(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }));
});
check(rebound === 403, "another Host name (DNS rebinding): refused", String(rebound));
const saved = await readFile(mcpLib.policyPath(dataDir), "utf8");
await writeFile(mcpLib.policyPath(dataDir), "{ not json");
const broken = await call("initialize", {});
check(broken.status === 404 && /can't read/.test(broken.body?.error ?? ""), "a broken policy file turns it off");
await writeFile(mcpLib.policyPath(dataDir), saved);

// ---- protocol
const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
check(init.body?.result?.protocolVersion === "2025-06-18" && init.body.result.serverInfo.name === "telix", "initialize");
const note = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
check(note.status === 202, "notifications get 202");
const names = (await call("tools/list")).body?.result?.tools?.map((t) => t.name) ?? [];
check(names.includes("send_text") && names.includes("ai_ask") && !names.includes("send_file") && !names.includes("drop_read"),
  "tools/list: send_file and drop_read off by default", names.join(","));

// ---- tools
const st = json(await tool("node_status"));
check(st?.name === "hub" && st.devices === 2, "node_status");
const dl = json(await tool("devices_list"));
check(dl?.devices?.some((d) => d.name === "laptop" && d.online) && dl.contactsAllowed === false, "devices_list");

const sent = json(await tool("send_text", { to: "Laptop", text: "secret words" }));
check(sent?.to === "laptop" && await until(() => texts.includes("secret words")), "send_text arrives", JSON.stringify(sent));
check(sent?.delivered === true, "send_text is confirmed by the device");
const self = await tool("send_text", { to: "hub", text: "x" });
check(self?.isError && /this computer/.test(self.content[0].text), "send_text to itself: refused");
const nobody = await tool("send_text", { to: "toaster", text: "x" });
check(nobody?.isError, "send_text to an unknown name: refused");

const sfOff = await tool("send_file", { to: "laptop", path: join(dropDir, "note.txt") });
check(sfOff?.isError && /turned off/.test(sfOff.content[0].text), "send_file off: refused");
const outside = join(dataDir, "outside.txt");
await writeFile(outside, "not allowed");
await setPolicy({ tools: { send_file: true, drop_read: true }, fileRoots: [dropDir], maxFileMB: 1 });
const sfOut = await tool("send_file", { to: "laptop", path: outside });
check(sfOut?.isError && /allowed/.test(sfOut.content[0].text), "send_file outside the allowed folders: refused");
const sfDots = await tool("send_file", { to: "laptop", path: join(dropDir, "..", "outside.txt") });
check(sfDots?.isError, "send_file with ../ out of the folder: refused");
const sf = await tool("send_file", { to: "laptop", path: join(dropDir, "note.txt") });
check(json(sf)?.name === "note.txt" && await until(() => files.some((f) => f.name === "note.txt")), "send_file arrives", JSON.stringify(sf?.content));

const drops = json(await tool("drops_list"));
check(drops?.files?.length === 2 && drops.files.some((d) => d.name === "note.txt"), "drops_list");
check((await tool("drop_read", { name: "note.txt" }))?.content?.[0]?.text === "hello from a drop", "drop_read a text drop");
check((await tool("drop_read", { name: "../mcp-token" }))?.isError, "drop_read outside the folder: refused");
check((await tool("drop_read", { name: "photo.bin" }))?.isError, "drop_read a binary drop: refused");

const models = json(await tool("ai_models"));
check(models?.device === "hub" && models.models[0] === "tiny", "ai_models");
const ans = await tool("ai_ask", { prompt: "ping" });
check(ans?.content?.[0]?.text === "echo(tiny): ping", "ai_ask answers", JSON.stringify(ans));
slow = true;
await setPolicy({ replyWithinSec: 5, toolTimeoutSec: 20 });
// replyWithinSec can't go below 5 s; use a 6.5 s answer.
const ollamaSlow = 6_500;
slow = ollamaSlow;
const job = json(await tool("ai_ask", { prompt: "slowly" }));
check(job?.pending && job.handle, "a slow ai_ask returns a handle", JSON.stringify(job));
const later = await tool("ai_result", { handle: job?.handle });
check(later?.content?.[0]?.text === "echo(tiny): slowly", "ai_result collects the answer", JSON.stringify(later));
check((await tool("ai_result", { handle: job?.handle }))?.isError, "a collected answer can't be fetched twice");
slow = false;

await setPolicy({ tools: { ai_ask: false }, toolTimeoutSec: 120, replyWithinSec: 120 });
check((await tool("ai_ask", { prompt: "x" }))?.isError, "a tool turned off in the policy: refused at once");
await setPolicy({ tools: { ai_ask: true }, maxCallsPerMinute: 3 });
let limited = false;
for (let i = 0; i < 5; i++) if ((await tool("node_status"))?.isError) limited = true;
check(limited, "calls per minute are limited");
await setPolicy({ maxCallsPerMinute: 30 });

// ---- stdio relay: telix node mcp
const relay = spawn(process.execPath, [...(globalThis.Deno ? ["run", "-A"] : []), join(HERE, "../node/cli.mjs"), "node", "mcp"],
  { env: { ...process.env, TELIX_DATA_DIR: dataDir, TELIX_HTTP_PORT: String(PORT) }, stdio: ["pipe", "pipe", "inherit"] });
kids.push(relay);
let out = "";
relay.stdout.on("data", (d) => { out += d; });
relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_text", arguments: { to: "laptop", text: "via stdio" } } }) + "\n");
check(await until(() => out.split("\n").filter(Boolean).length >= 2), "stdio relay answers");
const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
check(lines.some((l) => l.id === 1 && l.result?.serverInfo) && lines.some((l) => l.id === 2 && l.result && !l.result.isError), "stdio relay: initialize and a tool call", out);
check(await until(() => texts.includes("via stdio")), "stdio relay: the text arrives");
relay.stdin.end();

// ---- audit
const file = mcpLib.auditPath(dataDir);
const v = await mcpLib.verifyAudit(file);
check(v.ok && v.entries > 20, "audit log: every call recorded, chain intact", JSON.stringify(v));
const raw = await readFile(file, "utf8");
check(!raw.includes("secret words") && !raw.includes("hello from a drop") && !raw.includes("echo(tiny)"), "audit log holds no text, prompts or answers");
check(raw.includes("\"to\":\"Laptop\"") && raw.includes("note.txt"), "audit log keeps names and paths");
check(raw.includes("\"ok\":false"), "audit log records refusals");
const rows = raw.trim().split("\n");
const edited = JSON.parse(rows[3]);
edited.ms += 1;
rows[3] = JSON.stringify(edited);
await writeFile(file, rows.join("\n") + "\n");
const t1 = await mcpLib.verifyAudit(file);
check(!t1.ok && /changed/.test(t1.reason), "audit verify: an edited line is caught", JSON.stringify(t1));
rows.splice(3, 1);
await writeFile(file, rows.join("\n") + "\n");
const t2 = await mcpLib.verifyAudit(file);
check(!t2.ok && /missing/.test(t2.reason), "audit verify: a removed line is caught", JSON.stringify(t2));

ollama.close();
server.close();
a.mesh.stop(); b.mesh.stop();
await rm(dataDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

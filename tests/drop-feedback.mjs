// Drop feedback: a device that takes a text says so ("text-ack"), and a file offered
// to one of your own devices that doesn't answer fails quickly with a clear message.
//
//   cd node && npm install && cd .. && node tests/drop-feedback.mjs

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "../node/package.json"));
const { RTCPeerConnection } = require("node-datachannel/polyfill");
const { Telix, memoryStore } = await import("../client/sdk.js");
const { AIClient, serveAI } = await import("../client/ai.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (ok, what) => { ok ? passed++ : failed++; console.log(`${ok ? "ok  " : "FAIL"}  ${what}`); };

const br = spawn(process.execPath, [...(globalThis.Deno ? ["run", "-A"] : []), join(HERE, "fake-bridge.mjs"), "18899"], { stdio: ["ignore", "pipe", "inherit"] });
process.on("exit", () => br.kill());
await new Promise((r) => br.stdout.once("data", r));

const keys = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
const start = async (name) => Telix.start({
  url: "http://127.0.0.1:18899", network: "test-feedback", keys: await keys(), device: name, store: memoryStore(),
  meshOptions: { RTCPeerConnection, role: "peer", readyAfterLinks: true, bootstrapTimeoutMs: 1_500 },
});

const phone = await start("phone");
const home = await start("home");
const inv = home.createInvite("device", "https://telix.tech/");
await phone.acceptInvite({ ...inv, kind: "device", wireKind: "device", inviter: home.me.id });
check(phone.relation(home.me.id)?.kind === "device", "phone and home are paired");

// 1. text with an id comes back acknowledged
const acked = new Promise((r) => phone.addEventListener("text-ack", (e) => r(e.detail), { once: true }));
const got = new Promise((r) => home.addEventListener("text", (e) => r(e.detail.text), { once: true }));
phone.sendText(home.me.id, "hi", { id: "t-1234567890" });
check(await Promise.race([got, sleep(10_000).then(() => null)]) === "hi", "home gets the text");
const a = await Promise.race([acked, sleep(10_000).then(() => null)]);
check(a?.id === "t-1234567890" && a.from === home.me.id, "phone hears back that home took it (text-ack)");

// 2. text without an id: no ack (older apps keep working as before)
let extra = false;
const onExtra = () => { extra = true; };
phone.addEventListener("text-ack", onExtra);
phone.sendText(home.me.id, "no id");
await sleep(1_500);
check(!extra, "no ack is sent when the sender gave no id");
phone.removeEventListener("text-ack", onExtra);

// 2b. a text when there's no direct thread yet: it opens one first, then arrives
const link = phone.mesh.links.get(home.me.id);
if (link) phone.mesh._drop(link);
await sleep(500);
check(!phone.mesh._openLink(home.me.id), "the direct thread between phone and home is closed");
const got2 = new Promise((r) => home.addEventListener("text", (e) => r(e.detail.text), { once: true }));
const acked2 = new Promise((r) => phone.addEventListener("text-ack", (e) => r(e.detail.id), { once: true }));
const n2 = phone.sendText(home.me.id, "after the thread closed", { id: "t-second-1234" });
check(n2 === 1, "sendText reports one device");
check(await Promise.race([got2, sleep(15_000).then(() => null)]) === "after the thread closed", "home still gets the text (a thread was opened for it)");
check(await Promise.race([acked2, sleep(10_000).then(() => null)]) === "t-second-1234", "and phone hears it was delivered");
check(!!phone.mesh._openLink(home.me.id), "phone and home have a direct thread again");

// 2c. Ask AI with no direct thread: the model list and the answer still come back
serveAI(home, { backend: {
  name: "stand-in",
  async models() { return ["tiny:1b"]; },
  async *chat(model, messages) { yield "hello "; yield `from ${model}`; },
} });
const l2 = phone.mesh.links.get(home.me.id);
if (l2) phone.mesh._drop(l2);
await sleep(500);
check(!phone.mesh._openLink(home.me.id), "direct thread closed again before asking the AI");
const ai = new AIClient(phone, home.me.id);
const models = await ai.models({ timeoutMs: 15_000 }).catch((e) => e.message);
check(Array.isArray(models) && models[0] === "tiny:1b", `phone gets home's model list (${JSON.stringify(models)})`);
const l3 = phone.mesh.links.get(home.me.id);
if (l3) phone.mesh._drop(l3);
await sleep(500);
const answer = await ai.chat([{ role: "user", content: "hi" }], { model: "tiny:1b", firstTokenTimeoutMs: 15_000 }).catch((e) => e.message);
check(answer === "hello from tiny:1b", `and an answer, with no thread to start with ("${answer}")`);

// 2d. a slow model (quiet for longer than the idle limit): the thread stays open and the answer arrives
serveAI(home, { backend: {
  name: "slow",
  async models() { return ["slow:1b"]; },
  async *chat() { await sleep(4_000); yield "worth the wait"; },
} });
for (const t of [phone, home]) t.mesh.opts.extraIdleMs = 1_000;
const pruner = setInterval(() => {
  for (const [a, b] of [[phone, home], [home, phone]]) {
    const e = a.mesh.links.get(b.me.id);
    if (e) e.extra = true;           // as for a thread that isn't part of the routing table
    a.mesh._pruneExtras();
  }
}, 250);
const slow = await ai.chat([{ role: "user", content: "hi" }], { model: "slow:1b", firstTokenTimeoutMs: 15_000 }).catch((e) => e.message);
clearInterval(pruner);
check(slow === "worth the wait", `an answer quiet for 4 s with a 1 s idle limit still arrives ("${slow}")`);
for (const t of [phone, home]) t.mesh.opts.extraIdleMs = 120_000;

// 2e. adding a contact when the "connected" answer is lost: trying again completes it
const bo = await start("bo-laptop");
const cinv = phone.createInvite("contact", "https://telix.tech/");
const realSend = phone._sendDirect.bind(phone);
let dropped = 0;
phone._sendDirect = (to, body, o) => {
  if (body.op === "paired" && dropped++ === 0) return Promise.resolve(true);   // the first answer never arrives
  return realSend(to, body, o);
};
bo.pairTimeoutMs = 4_000;
const first = await bo.acceptInvite({ ...cinv, kind: "contact", wireKind: "contact", inviter: phone.me.id }, { owner: "Bo" })
  .then(() => "joined", (e) => e.message);
check(/didn't answer/.test(first), `first try: the answer is lost ("${first}")`);
check(phone.state.contacts.some((c) => c.name === "Bo") && !bo.state.contacts.length, "phone already added Bo, but Bo doesn't know yet (half paired)");
const second = await bo.acceptInvite({ ...cinv, kind: "contact", wireKind: "contact", inviter: phone.me.id }, { owner: "Bo" })
  .then(() => "joined", (e) => e.message);
check(second === "joined" && bo.state.contacts.some((c) => c.devices.some((d) => d.id === phone.me.id)), `trying again with the same link completes it ("${second}")`);
const mallory = await start("mallory");
const third = await mallory.acceptInvite({ ...cinv, kind: "contact", wireKind: "contact", inviter: phone.me.id }, { owner: "M" })
  .then(() => "joined", (e) => e.message);
check(/expired|used/.test(third), `another device can't reuse that link ("${third}")`);
phone._sendDirect = realSend;
bo.mesh.stop(); mallory.mesh.stop();

// 3. a file to your own device that can't answer fails quickly, with a clear message
home.mesh.stop();
phone.transfers.deviceOfferTimeoutMs = 2_000;
const snap = phone.sendFile(home.me.id, new File([new Uint8Array(10)], "x.bin"));
await sleep(3_000);
const x = phone.transfers.list().find((t) => t.xid === snap.xid);
check(x?.status === "failed" && /didn't answer/.test(x.error ?? ""), `an unanswered drop to your own device fails ("${x?.error}")`);

phone.mesh.stop();
console.log(`\n${passed} passed, ${failed} failed`);
setTimeout(() => process.exit(failed ? 1 : 0), 300);

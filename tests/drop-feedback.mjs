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
phone.addEventListener("text-ack", () => { extra = true; });
phone.sendText(home.me.id, "no id");
await sleep(1_500);
check(!extra, "no ack is sent when the sender gave no id");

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

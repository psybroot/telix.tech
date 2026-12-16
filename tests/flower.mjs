// Federated learning across three native nodes, end to end: "telix fl start" on one device,
// "telix fl join" on two others, on a local bridge. The two joining devices reach Flower's
// SuperLink only through Telix tunnels (127.0.0.1:<port> on them is the tunnel), and the run
// must beat what any device learns alone.
//
//   pip install flwr scikit-learn        (or set TELIX_FL_PYTHON to a Python that has them)
//   cd node && npm install && cd .. && node tests/flower.mjs
// Takes a few minutes: Flower polls its devices every few seconds.

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { embedded } from "../flower/embed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE = globalThis.Deno ? [process.execPath, "run", "-A"] : [process.execPath];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (ok, what, extra = "") => { ok ? passed++ : failed++; console.log(`${ok ? "ok  " : "FAIL"}  ${what}${!ok && extra ? `  (${extra})` : ""}`); };
const until = async (fn, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(250); }
  return false;
};

// The embedded copy that "telix fl start" writes out must match flower/.
check((await readFile(join(HERE, "../node/fl-app.mjs"), "utf8")) === await embedded(),
  "node/fl-app.mjs matches flower/ (else run: node flower/embed.mjs)");

const PY = process.env.TELIX_FL_PYTHON ?? "python3";
if (spawnSync(PY, ["-c", "import flwr, numpy, sklearn"]).status !== 0) {
  console.log(`SKIP  ${PY} can't import flwr, numpy and scikit-learn (pip install flwr scikit-learn)`);
  process.exit(failed ? 1 : 0);
}

const kids = [];
process.on("exit", () => kids.forEach((k) => k.kill()));
const base = 18900 + Math.floor(Math.random() * 50) * 10;
const BRIDGE = base, FL_PORT = base + 1, FWD = base + 2, FWD2 = base + 6;   // each joiner on its own local port: they share this machine
const bridge = spawn(...[NODE[0], [...NODE.slice(1), join(HERE, "fake-bridge.mjs"), String(BRIDGE)]], { stdio: ["ignore", "pipe", "inherit"] });
kids.push(bridge);
await new Promise((r) => bridge.stdout.once("data", r));
const url = `http://127.0.0.1:${BRIDGE}`;

/** One native node, as "telix node run" would start it. */
async function node(name, httpPort, env, args = []) {
  const dir = await mkdtemp(join(tmpdir(), `telix-fl-${name}-`));
  const fullEnv = {
    ...process.env, TELIX_URL: url, TELIX_NETWORK: "test-fl", TELIX_NAME: name, TELIX_DATA_DIR: dir,
    TELIX_HTTP_PORT: String(httpPort), TELIX_DOH: "off", TELIX_BONJOUR: "off", TELIX_AI: "off", TELIX_ROLE: "peer", ...env,
  };
  const p = spawn(NODE[0], [...NODE.slice(1), join(HERE, "../node/telix-node.mjs"), ...args], { env: fullEnv, stdio: ["ignore", "pipe", "pipe"] });
  kids.push(p);
  let log = "";
  p.stdout.on("data", (d) => { log += d; });
  p.stderr.on("data", (d) => { log += d; });
  return { name, dir, httpPort, env: fullEnv, log: () => log };
}
const health = async (n) => { try { return await (await fetch(`http://127.0.0.1:${n.httpPort}/health`)).json(); } catch { return null; } };

const hub = await node("hub", base + 3, { TELIX_EXPOSE: String(FL_PORT) }, ["--invite", "2"]);
check(await until(() => /invite: (\S+)/.test(hub.log())), "the hub prints two invites");
const links = [...hub.log().matchAll(/invite: (\S+)/g)].map((m) => m[1]);
const lap = await node("laptop", base + 4, { TELIX_FORWARD: `${FWD}=hub:${FL_PORT}` }, ["--join", links[0]]);
const desk = await node("desktop", base + 5, { TELIX_FORWARD: `${FWD2}=hub:${FL_PORT}` }, ["--join", links[1]]);
check(await until(async () => (await health(hub))?.devices === 3, 60_000), "laptop and desktop join the hub's devices");
check((await health(hub))?.tunnels?.expose?.includes(FL_PORT), "the hub shares the Flower port with its devices (health shows it)");
check((await health(lap))?.tunnels?.forward?.includes(`${FWD}=hub:${FL_PORT}`), "the laptop forwards a local port to it");

/** Run the telix CLI as that device. */
function cli(n, args) {
  const p = spawn(NODE[0], [...NODE.slice(1), join(HERE, "../node/cli.mjs"), ...args, "--python", PY],
    { env: { ...n.env, FLWR_TELEMETRY_ENABLED: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  kids.push(p);
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  return { p, out: () => out, done: new Promise((r) => p.on("exit", (code) => r(code))) };
}

const start = cli(hub, ["fl", "start", ...(process.env.FL_VERBOSE ? ["--verbose"] : []), "--devices", "3", "--rounds", "6", "--port", String(FL_PORT)]);
check(await until(() => /telix fl join hub --part 2\/3/.test(start.out()), 60_000), "telix fl start says what to run on the others", start.out());
const j1 = cli(lap, ["fl", "join", "hub", "--part", "1/3", "--port", String(FL_PORT), "--local-port", String(FWD)]);
const j2 = cli(desk, ["fl", "join", "hub", "--part", "2/3", "--port", String(FL_PORT), "--local-port", String(FWD2)]);
const code = await Promise.race([start.done, sleep(Number(process.env.FL_TIMEOUT ?? 600_000)).then(() => "timeout")]);
check(code === 0, "the run finishes", `exit ${code}\n${start.out().slice(-2000)}\n--- laptop:\n${j1.out().slice(-3000)}\n--- desktop:\n${j2.out().slice(-3000)}\n--- laptop node:\n${lap.log().slice(-1500)}\n--- hub node:\n${hub.log().slice(-1500)}`);
const out = start.out();
const m = out.match(/together, through Telix\s+(\d+)%/);
const alone = [...out.matchAll(/^\s+\d+\s+[\d, ]+?\s+(\d+)%$/gm)].map((x) => Number(x[1]));
check(alone.length === 3 && alone.every((a) => a < 50), `alone, each device reads under half the digits (${alone.join("%, ")}%)`);
check(m && Number(m[1]) >= 80, `together, through Telix: ${m?.[1]}% (at least 80%)`);
check(/no images left any device/.test(out), "and says only weights travelled");
check(/Training here as device 1 of 3/.test(j1.out()) && /device 2 of 3/.test(j2.out()), "both joiners trained through their tunnel");
console.log(out.split("\n").filter((l) => /digits|device|together|round|KB/i.test(l)).slice(-9).join("\n"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

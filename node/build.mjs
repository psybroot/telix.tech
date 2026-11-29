#!/usr/bin/env node
// Build the downloadable "telix" program for every platform.
//
//   cd node && npm install && node build.mjs                 all targets → ../dist/
//   node build.mjs --targets darwin-arm64,win32-x64          just some
//   node build.mjs --targets linux-x64 --node-binary "$(which node)"   reuse a local Node.js (offline tests)
//
// Each target is one folder, packed as telix-<version>-<target>.tar.gz:
//   bin/node (node.exe)        the official Node.js runtime for that platform
//   telix.mjs                  the CLI + node + client code, bundled into one file
//   node_modules/              node-datachannel with only that platform's WebRTC library
//   telix-app.json             version and target; marks an installed copy
//   LICENSE-node               Node.js's licence (we redistribute its binary)
// plus dist/latest.json (what "telix node update" and the installers read) and SHA256SUMS.
//
// Upload everything in dist/ to the download location (https://dl.telix.tech/ by default).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, chmod, copyFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

// target → [Node.js download, node-datachannel prebuild package]
const TARGETS = {
  "darwin-arm64":     ["darwin-arm64", "darwin-arm64"],
  "darwin-x64":       ["darwin-x64", "darwin-x64"],
  "linux-x64":        ["linux-x64", "linux-x64-gnu"],
  "linux-arm64":      ["linux-arm64", "linux-arm64-gnu"],
  "linux-x64-musl":   ["linux-x64-musl", "linux-x64-musl"],
  "linux-arm64-musl": ["linux-arm64-musl", "linux-arm64-musl"],
  "win32-x64":        ["win-x64", "win32-x64-msvc"],
  "win32-arm64":      ["win-arm64", "win32-arm64-msvc"],
};

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") ? true : all[i + 1] ?? true]);
  return acc;
}, []));

const pkg = JSON.parse(await readFile(join(HERE, "package.json"), "utf8"));
const lock = JSON.parse(await readFile(join(HERE, "package-lock.json"), "utf8"));
const VERSION = pkg.version;
const NODE_VERSION = String(args["node-version"] ?? process.versions.node).replace(/^v/, "");
const OUT = join(ROOT, String(args.out ?? "dist"));
const targets = args.targets ? String(args.targets).split(",") : Object.keys(TARGETS);
for (const t of targets) if (!TARGETS[t]) throw new Error(`unknown target ${t}; known: ${Object.keys(TARGETS).join(", ")}`);
if (Number(NODE_VERSION.split(".")[0]) < 22) throw new Error(`Node.js ${NODE_VERSION} is too old; the node needs 22+`);

const lockVersion = (name) => {
  const v = lock.packages?.[`node_modules/${name}`]?.version;
  if (!v) throw new Error(`${name} isn't in node/package-lock.json; run npm install in node/`);
  return v;
};
const NDC_VERSION = lockVersion("node-datachannel");
const LIBC_VERSION = lockVersion("detect-libc");

const log = (...a) => console.log(...a);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------------------------------------------------------------- 1. bundle (same for every target)

const work = await mkdtemp(join(tmpdir(), "telix-build-"));
const bundle = join(work, "telix.mjs");
log(`telix ${VERSION}: Node.js ${NODE_VERSION}, node-datachannel ${NDC_VERSION}`);
await build({
  entryPoints: [join(HERE, "cli.mjs")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Loaded from node_modules at run time: it picks its WebRTC library by platform.
  external: ["node-datachannel", "node-datachannel/*"],
  // Bundled CommonJS (undici) still calls require() for Node built-ins.
  banner: { js: "import { createRequire as __telixRequire } from 'node:module'; const require = __telixRequire(import.meta.url);" },
  legalComments: "eof",
  logLevel: "warning",
});

// ---------------------------------------------------------------- 2. per-target folders

const npmCache = new Map();
/** Unpack an npm package (verified against the registry's integrity hash) into dest. */
async function npmPackage(name, version, dest) {
  if (!npmCache.has(`${name}@${version}`)) {
    const meta = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`).then((r) => {
      if (!r.ok) throw new Error(`${name}@${version}: HTTP ${r.status}`);
      return r.json();
    });
    const tgz = await download(meta.dist.tarball);
    const [alg, want] = meta.dist.integrity.split("-");
    if (createHash(alg).update(tgz).digest("base64") !== want) throw new Error(`${name}@${version}: integrity mismatch`);
    const file = join(work, `${name.replace("/", "_")}-${version}.tgz`);
    await writeFile(file, tgz);
    npmCache.set(`${name}@${version}`, file);
  }
  await mkdir(dest, { recursive: true });
  execFileSync("tar", ["-xzf", npmCache.get(`${name}@${version}`), "-C", dest, "--strip-components=1"]);
}

const shasums = new Map();
async function nodeShasums(base) {
  if (!shasums.has(base)) shasums.set(base, (await download(`${base}/SHASUMS256.txt`)).toString("utf8"));
  return shasums.get(base);
}

/** Fetch the official Node.js binary (and licence) for a target into bin/. */
async function nodeRuntime(nodeName, dest) {
  const isWin = nodeName.startsWith("win-");
  const musl = nodeName.endsWith("-musl");
  const base = musl
    ? `https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}`
    : `https://nodejs.org/dist/v${NODE_VERSION}`;
  const stem = `node-v${NODE_VERSION}-${nodeName}`;
  const file = `${stem}.${isWin ? "zip" : "tar.gz"}`;
  const archive = await download(`${base}/${file}`);
  const line = (await nodeShasums(base)).split("\n").find((l) => l.trim().endsWith(`  ${file}`));
  if (!line || line.split(/\s+/)[0] !== sha256(archive)) throw new Error(`${file}: checksum mismatch`);
  const tmp = join(work, stem);
  await mkdir(tmp, { recursive: true });
  await writeFile(join(tmp, file), archive);
  await mkdir(join(dest, "bin"), { recursive: true });
  if (isWin) {
    execFileSync("unzip", ["-q", "-o", join(tmp, file), `${stem}/node.exe`, `${stem}/LICENSE`, "-d", tmp]);
    await copyFile(join(tmp, stem, "node.exe"), join(dest, "bin", "node.exe"));
  } else {
    execFileSync("tar", ["-xzf", join(tmp, file), "-C", tmp, `${stem}/bin/node`, `${stem}/LICENSE`]);
    await copyFile(join(tmp, stem, "bin", "node"), join(dest, "bin", "node"));
    await chmod(join(dest, "bin", "node"), 0o755);
  }
  await copyFile(join(tmp, stem, "LICENSE"), join(dest, "LICENSE-node"));
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const manifest = { version: VERSION, node: NODE_VERSION, built: new Date().toISOString(), targets: {} };

for (const t of targets) {
  const [nodeName, ndcName] = TARGETS[t];
  const name = `telix-${VERSION}-${t}`;
  const dir = join(work, "out", name);
  log(`· ${t}`);
  try {
    if (args["node-binary"]) {
      await mkdir(join(dir, "bin"), { recursive: true });
      const bin = join(dir, "bin", t.startsWith("win32") ? "node.exe" : "node");
      await copyFile(String(args["node-binary"]), bin);
      await chmod(bin, 0o755);
    } else {
      await nodeRuntime(nodeName, dir);
    }
    await copyFile(bundle, join(dir, "telix.mjs"));
    const nm = join(dir, "node_modules");
    await npmPackage("node-datachannel", NDC_VERSION, join(nm, "node-datachannel"));
    await npmPackage(`@node-datachannel/${ndcName}`, NDC_VERSION, join(nm, "@node-datachannel", ndcName));
    await npmPackage("detect-libc", LIBC_VERSION, join(nm, "detect-libc"));
    // Only the compiled JS is needed at run time; drop sources, maps and docs.
    for (const junk of ["src", "dist/types", "API.md", "BULDING.md", "CMakeLists.txt"]) {
      await rm(join(nm, "node-datachannel", junk), { recursive: true, force: true });
    }
    execFileSync("find", [nm, "-name", "*.map", "-delete"]);
    await writeFile(join(dir, "telix-app.json"),
      JSON.stringify({ version: VERSION, target: t, node: NODE_VERSION, nodeDatachannel: NDC_VERSION }, null, 2) + "\n");

    const tarball = `${name}.tar.gz`;
    execFileSync("tar", ["-czf", join(OUT, tarball), "-C", join(work, "out"), name]);
    const buf = await readFile(join(OUT, tarball));
    manifest.targets[t] = { file: tarball, sha256: sha256(buf), size: buf.length };
    log(`  ${tarball}  ${(buf.length / 1048576).toFixed(1)} MB`);
  } catch (err) {
    log(`  skipped: ${err.message}`);
  }
}

if (!Object.keys(manifest.targets).length) throw new Error("nothing was built");
await writeFile(join(OUT, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
await writeFile(join(OUT, "SHA256SUMS"),
  Object.values(manifest.targets).map((f) => `${f.sha256}  ${f.file}`).join("\n") + "\n");
// The installers live with the downloads too, so one upload has everything.
for (const f of ["install.sh", "install.ps1"]) {
  await cp(join(ROOT, "install", f), join(OUT, f)).catch(() => {});
}
await rm(work, { recursive: true, force: true });
log(`\n${Object.keys(manifest.targets).length}/${targets.length} targets in ${OUT}`);

#!/usr/bin/env node
// Build the downloadable "telix" program for every platform, as one file each.
//
//   cd node && npm install && node build.mjs                 all targets → ../dist/
//   node build.mjs --targets darwin-arm64,win32-x64          just some
//
// Each target is compiled with `deno compile`: Deno's runtime (denort, from Deno's GitHub
// releases, checked against its published SHA-256), the CLI + node + client code, and that
// platform's WebRTC library (node-datachannel), all in one executable. The archive
// telix-<version>-<target>.tar.gz holds one folder with:
//   telix (telix.exe)          the program
//   telix-app.json             version and target; marks an installed copy
//   LICENSE-deno               Deno's licence (we redistribute its runtime)
// plus dist/latest.json (what "telix node update" and the installers read) and SHA256SUMS.
//
// Deno has no musl (Alpine) targets, so those builds are left out for now.
// Building needs Node.js 22+ and network access to registry.npmjs.org and github.com.
// Upload everything in dist/ to the download location (https://dl.telix.tech by default).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const require = createRequire(import.meta.url);

// target → [Deno target triple, node-datachannel prebuild package]
const TARGETS = {
  "darwin-arm64": ["aarch64-apple-darwin", "darwin-arm64"],
  "darwin-x64":   ["x86_64-apple-darwin", "darwin-x64"],
  "linux-x64":    ["x86_64-unknown-linux-gnu", "linux-x64-gnu"],
  "linux-arm64":  ["aarch64-unknown-linux-gnu", "linux-arm64-gnu"],
  "win32-x64":    ["x86_64-pc-windows-msvc", "win32-x64-msvc"],
  "win32-arm64":  ["aarch64-pc-windows-msvc", "win32-arm64-msvc"],
};

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") ? true : all[i + 1] ?? true]);
  return acc;
}, []));

const pkg = JSON.parse(await readFile(join(HERE, "package.json"), "utf8"));
const lock = JSON.parse(await readFile(join(HERE, "package-lock.json"), "utf8"));
const VERSION = pkg.version;
const OUT = join(ROOT, String(args.out ?? "dist"));
const targets = args.targets ? String(args.targets).split(",") : Object.keys(TARGETS);
for (const t of targets) if (!TARGETS[t]) throw new Error(`unknown target ${t}; known: ${Object.keys(TARGETS).join(", ")}`);

const DENO = require.resolve("deno/bin.cjs");            // the deno CLI, a dev dependency
const DENO_VERSION = require("deno/package.json").version;
const lockVersion = (name) => {
  const v = lock.packages?.[`node_modules/${name}`]?.version;
  if (!v) throw new Error(`${name} isn't in node/package-lock.json; run npm install in node/`);
  return v;
};
// What the node needs at run time, besides its own code (see package.json "dependencies").
const RUNTIME_PACKAGES = ["node-datachannel", "detect-libc", "undici",
  "multicast-dns", "dns-packet", "@leichtgewicht/ip-codec", "thunky"].map((n) => [n, lockVersion(n)]);
const NDC_VERSION = lockVersion("node-datachannel");

const log = (...a) => console.log(...a);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

const work = await mkdtemp(join(tmpdir(), "telix-build-"));
log(`telix ${VERSION}: Deno ${DENO_VERSION}, node-datachannel ${NDC_VERSION}`);

const npmCache = new Map();
/** Unpack an npm package (checked against the registry's integrity hash) into dest. */
async function npmPackage(name, version, dest) {
  const key = `${name}@${version}`;
  if (!npmCache.has(key)) {
    const meta = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`).then((r) => {
      if (!r.ok) throw new Error(`${key}: HTTP ${r.status}`);
      return r.json();
    });
    const tgz = await download(meta.dist.tarball);
    const [alg, want] = meta.dist.integrity.split("-");
    if (createHash(alg).update(tgz).digest("base64") !== want) throw new Error(`${key}: integrity mismatch`);
    const file = join(work, `${name.replace("/", "_")}-${version}.tgz`);
    await writeFile(file, tgz);
    npmCache.set(key, file);
  }
  await mkdir(dest, { recursive: true });
  execFileSync("tar", ["-xzf", npmCache.get(key), "-C", dest, "--strip-components=1"]);
}

/** Deno's runtime for a target, from its GitHub release, checked against the published SHA-256. */
async function denort(triple) {
  const base = `https://github.com/denoland/deno/releases/download/v${DENO_VERSION}`;
  const name = `denort-${triple}.zip`;
  const zip = await download(`${base}/${name}`);
  // Usually "<hash>  <file>"; the Windows ones are PowerShell's "Hash : <HASH>" layout.
  const want = (await download(`${base}/${name}.sha256sum`)).toString("utf8").match(/\b[0-9a-f]{64}\b/i)?.[0]?.toLowerCase();
  if (sha256(zip) !== want) throw new Error(`${name}: checksum mismatch`);
  const dir = join(work, "denort", triple);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), zip);
  execFileSync("unzip", ["-q", "-o", join(dir, name), "-d", dir]);
  return join(dir, triple.includes("windows") ? "denort.exe" : "denort");
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const manifest = { version: VERSION, deno: DENO_VERSION, built: new Date().toISOString(), targets: {} };

for (const t of targets) {
  const [triple, ndcName] = TARGETS[t];
  const name = `telix-${VERSION}-${t}`;
  log(`· ${t}`);
  try {
    // A source tree for this platform only: the code, plus node_modules with just its WebRTC library.
    const src = join(work, "src", t);
    await mkdir(join(src, "node"), { recursive: true });
    await cp(join(ROOT, "client"), join(src, "client"), { recursive: true });
    for (const f of ["cli.mjs", "telix-node.mjs", "doh.mjs", "bonjour.mjs", "mcp.mjs", "package.json"]) {
      await copyFile(join(HERE, f), join(src, "node", f));
    }
    const nm = join(src, "node", "node_modules");
    for (const [n, v] of RUNTIME_PACKAGES) await npmPackage(n, v, join(nm, n));
    await npmPackage(`@node-datachannel/${ndcName}`, NDC_VERSION, join(nm, "@node-datachannel", ndcName));
    // Only the compiled JS is needed at run time; drop sources, maps and docs.
    for (const junk of ["src", "dist/types", "API.md", "BULDING.md", "CMakeLists.txt"]) {
      await rm(join(nm, "node-datachannel", junk), { recursive: true, force: true });
    }
    for (const junk of ["docs", "types"]) await rm(join(nm, "undici", junk), { recursive: true, force: true });
    execFileSync("find", [nm, "-name", "*.map", "-delete"]);

    const dir = join(work, "out", name);
    await mkdir(dir, { recursive: true });
    const exe = join(dir, t.startsWith("win32") ? "telix.exe" : "telix");
    execFileSync(process.execPath, [DENO, "compile", "-A", "--no-check", "--quiet",
      "--target", triple, "--output", exe, join(src, "node", "cli.mjs")],
      { cwd: join(src, "node"), env: { ...process.env, DENO_NO_UPDATE_CHECK: "1", DENORT_BIN: await denort(triple) }, stdio: ["ignore", "ignore", "inherit"] });
    if (!t.startsWith("win32")) await chmod(exe, 0o755);
    await copyFile(require.resolve("deno/LICENSE"), join(dir, "LICENSE-deno"));
    await writeFile(join(dir, "telix-app.json"),
      JSON.stringify({ version: VERSION, target: t, deno: DENO_VERSION, nodeDatachannel: NDC_VERSION }, null, 2) + "\n");

    const tarball = `${name}.tar.gz`;
    // macOS's tar adds Apple metadata (xattrs) that Linux's tar warns about; leave it out.
    const noApple = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
    execFileSync("tar", ["-czf", join(OUT, tarball), ...noApple, "-C", join(work, "out"), name],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } });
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

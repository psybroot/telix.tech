#!/usr/bin/env node
// telix: the command-line tool installed on every device.
//
//   telix node install [options]   set this device up as an always-on node (and pair it)
//   telix node uninstall [--forget] stop it and remove the background service
//   telix node status              is it installed, running, linked and paired?
//   telix node update [--check]    get the latest version and restart
//   telix node restart             restart the background service
//   telix node logs                show the node's recent log lines
//   telix node run [--join LINK]   run the node in this terminal (what the service runs)
//   telix node nearby              Telix nodes on this network (Bonjour)
//   telix node pair <name>         ask a nearby node to add this one to its devices
//   telix node pair --accept CODE  accept such a request here, with the code the other one shows
//   telix node mcp on|off|status   let AI apps on this computer use your devices (MCP, off by default)
//   telix node mcp                 the MCP server itself (stdio), for Claude Desktop / Claude Code
//   telix node audit [verify|export] list, check or export the record of MCP calls
//   telix fl start|join|off         federated learning with Flower across your devices
//   telix version | help
//
// Works the same from an installed copy (~/.telix/app) and from a git checkout
// (node node/cli.mjs node install), so the admin Mac can test it straight from the repo.

import { spawn, spawnSync } from "node:child_process";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rm, symlink, unlink, writeFile, lstat } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_URL = "https://telix.tech";
const DEFAULT_DL = "https://dl.telix.tech";
const LABEL = "tech.telix.node";       // macOS launchd label
const UNIT = "telix-node";             // Linux systemd unit
const TASK = "Telix node";             // Windows scheduled task

const platform = process.platform;
const isWin = platform === "win32";
const isMac = platform === "darwin";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const SCRIPT = fileURLToPath(import.meta.url);
const EXE = process.execPath;
// The downloads are Deno-compiled: the executable is the whole program, and its code lives
// inside it. From a git checkout, this script runs under Node.js (or `deno run`).
const COMPILED = typeof globalThis.Deno !== "undefined" && /deno-compile/.test(import.meta.url);
/** The command line that runs this telix. */
const SELF = COMPILED ? [EXE]
  : typeof globalThis.Deno !== "undefined" ? [EXE, "run", "-A", SCRIPT]
  : [EXE, SCRIPT];
/** Where this copy lives: the installed version folder, or node/ in a checkout. */
const APP_DIR = COMPILED ? dirname(EXE) : dirname(SCRIPT);
// Installed copies carry telix-app.json next to the script; a git checkout doesn't.
const APP_INFO = readJson(join(APP_DIR, "telix-app.json"));
const VERSION = APP_INFO?.version ?? readJson(join(dirname(SCRIPT), "package.json"))?.version ?? "dev";

const DATA_DIR = process.env.TELIX_DATA_DIR ?? join(homedir(), ".telix");
const CONFIG_FILE = join(DATA_DIR, "config.json");
const PENDING_JOIN = join(DATA_DIR, "pending-join");
const APP_ROOT = isWin
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Telix", "app")
  : join(DATA_DIR, "app");
const LOG_FILE = isWin
  ? join(dirname(APP_ROOT), "node.log")
  : isMac ? join(homedir(), "Library", "Logs", "Telix", "node.log") : null;  // Linux: the journal

// ---------------------------------------------------------------- helpers

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { ok: r.status === 0, code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

function must(cmd, args, what) {
  const r = run(cmd, args);
  if (!r.ok) throw new Error(`${what} failed: ${r.err || r.out || `exit ${r.code}`}`);
  return r;
}

/** Run a PowerShell script without any quoting trouble. */
function ps(script) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]);
}
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

const say = (...a) => console.log(...a);
const fail = (msg) => { console.error(`telix: ${msg}`); process.exit(1); };

/** This device's friendly name: the Mac's Computer Name ("My Mac"), else the host name
 *  without any network suffix (mymac.lan, mymac.local → mymac). */
function defaultName() {
  if (isMac) {
    const r = run("scutil", ["--get", "ComputerName"]);
    if (r.ok && r.out) return r.out;
  }
  if (isWin && process.env.COMPUTERNAME) return process.env.COMPUTERNAME;
  return hostname().split(".")[0] || hostname();
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { opts._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const next = argv[i + 1];
    if (inline !== undefined) opts[k] = inline;
    else if (next !== undefined && !next.startsWith("--")) { opts[k] = next; i++; }
    else opts[k] = true;
  }
  return opts;
}

async function loadConfig() {
  return readJson(CONFIG_FILE) ?? {};
}

async function saveConfig(cfg) {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

/** Settings in config.json become TELIX_* defaults; real environment variables win. */
function applyConfig(cfg) {
  const env = {
    TELIX_URL: cfg.url ?? DEFAULT_URL,
    TELIX_NAME: cfg.name,
    TELIX_DROP_DIR: cfg.dropDir,
    TELIX_AI: cfg.ai,
    TELIX_AI_CONTACTS: cfg.aiContacts || cfg.aiFriends ? "1" : undefined,   // aiFriends: the name before Dec 2026
    ...(cfg.env ?? {}),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && process.env[k] === undefined) process.env[k] = String(v);
  }
}

async function health() {
  const port = Number(process.env.TELIX_HTTP_PORT ?? (await loadConfig()).env?.TELIX_HTTP_PORT ?? 7070);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return await r.json();
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** linux-x64, linux-x64-musl, darwin-arm64, win32-x64 … the name of a download. */
function target() {
  let t = `${platform}-${process.arch}`;
  // Deno builds are glibc only; from a checkout, Node.js can tell glibc from musl (Alpine).
  if (platform === "linux" && !COMPILED && !process.report?.getReport?.().header?.glibcVersionRuntime) t += "-musl";
  return t;
}

// ---------------------------------------------------------------- service backends
// Each backend: install(cmd), uninstall(), restart(), state() → { installed, running, detail }

/** What the service runs: this telix, "node run". */
function serviceCommand() {
  return { argv: [...SELF, "node", "run"], cwd: APP_DIR };
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const mac = {
  plist: join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`),
  domain: () => `gui/${process.getuid()}`,
  async install({ argv, cwd }) {
    await mkdir(dirname(this.plist), { recursive: true });
    await mkdir(dirname(LOG_FILE), { recursive: true });
    await writeFile(this.plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by "telix node install". Remove with "telix node uninstall". -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`);
    // Replace any older copy. bootout returns before launchd has finished removing it, and
    // bootstrapping while it's still there fails, so wait for it to go, then retry a few times.
    const target = `${this.domain()}/${LABEL}`;
    if (run("launchctl", ["bootout", target]).ok) {
      for (let i = 0; i < 20 && run("launchctl", ["print", target]).ok; i++) await sleep(250);
    }
    let r;
    for (let i = 0; i < 5; i++) {
      r = run("launchctl", ["bootstrap", this.domain(), this.plist]);
      if (r.ok) return;
      await sleep(1000);
    }
    // Last resort for older macOS; "load" can print an error yet exit 0, so check the result.
    run("launchctl", ["load", "-w", this.plist]);
    if (!run("launchctl", ["print", target]).ok) {
      throw new Error(`starting the launch agent failed: ${r.err || r.out || "launchctl bootstrap refused"}`);
    }
  },
  async uninstall() {
    run("launchctl", ["bootout", `${this.domain()}/${LABEL}`]);
    await rm(this.plist, { force: true });
  },
  restart() { must("launchctl", ["kickstart", "-k", `${this.domain()}/${LABEL}`], "restarting the node"); },
  state() {
    const installed = existsSync(this.plist);
    const r = run("launchctl", ["print", `${this.domain()}/${LABEL}`]);
    const running = r.ok && /state = running/.test(r.out);
    const pid = r.out.match(/\bpid = (\d+)/)?.[1];
    return { installed, running, detail: `launch agent ${this.plist}${pid ? `, pid ${pid}` : ""}` };
  },
  logs() { return LOG_FILE; },
};

const linux = {
  user: !isRoot,
  get file() {
    return this.user
      ? join(homedir(), ".config", "systemd", "user", `${UNIT}.service`)
      : `/etc/systemd/system/${UNIT}.service`;
  },
  sc(...args) { return run("systemctl", [...(this.user ? ["--user"] : []), ...args]); },
  async install({ argv, cwd }) {
    if (!existsSync("/run/systemd/system") || !run("systemctl", ["--version"]).ok) {
      throw new Error("this system has no systemd. Run \"telix node run\" under your own process manager instead.");
    }
    const q = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, `# Written by "telix node install". Remove with "telix node uninstall".
[Unit]
Description=Telix node
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${argv.map(q).join(" ")}
WorkingDirectory=${cwd}
Restart=always
RestartSec=5
Environment=${q(`TELIX_DATA_DIR=${DATA_DIR}`)}

[Install]
WantedBy=${this.user ? "default.target" : "multi-user.target"}
`);
    const d = this.sc("daemon-reload");
    if (!d.ok) throw new Error(`systemctl daemon-reload failed: ${d.err}${this.user ? " (is there a user session? Try logging in directly, not with su)" : ""}`);
    const e = this.sc("enable", UNIT);
    if (!e.ok) throw new Error(`enabling the service failed: ${e.err}`);
    this.sc("restart", UNIT);
    if (this.user) {
      // Keep it running after you log out, and start it at boot without a login.
      // Already on (e.g. turned on by an admin): nothing to do.
      const on = run("loginctl", ["show-user", process.env.USER ?? "", "-p", "Linger", "--value"]);
      const l = on.ok && String(on.out ?? "").trim() === "yes" ? on : run("loginctl", ["enable-linger", process.env.USER ?? ""]);
      if (!l.ok) say(`note: couldn't turn on lingering (${l.err || "loginctl failed"}); the node runs only while you're logged in.\n      Fix with: sudo loginctl enable-linger ${process.env.USER}`);
    }
  },
  async uninstall() {
    this.sc("disable", "--now", UNIT);
    await rm(this.file, { force: true });
    this.sc("daemon-reload");
  },
  restart() {
    const r = this.sc("restart", UNIT);
    if (!r.ok) throw new Error(`restarting the node failed: ${r.err}`);
  },
  state() {
    const installed = existsSync(this.file);
    const running = this.sc("is-active", UNIT).out === "active";
    const pid = this.sc("show", "-p", "MainPID", "--value", UNIT).out;
    return { installed, running, detail: `${this.user ? "user" : "system"} service ${this.file}${running && pid !== "0" ? `, pid ${pid}` : ""}` };
  },
  logs() { return null; },
};

const win = {
  launcher: join(dirname(APP_ROOT), "run-node.cmd"),
  async install({ argv, cwd }) {
    await mkdir(dirname(this.launcher), { recursive: true });
    // cmd does the log redirect; conhost --headless keeps any window from appearing.
    await writeFile(this.launcher,
      `@echo off\r\nrem Written by "telix node install".\r\ncd /d "${cwd}"\r\n${argv.map((a) => `"${a}"`).join(" ")} >> "${LOG_FILE}" 2>&1\r\n`);
    const r = ps(`
$ErrorActionPreference = 'Stop'
$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless "' + ${psq(this.launcher)} + '"')
$t = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Stop-ScheduledTask -TaskName ${psq(TASK)} -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName ${psq(TASK)} -Description 'Telix node: written by "telix node install"' -Action $a -Trigger $t -Settings $s -Force | Out-Null
Start-ScheduledTask -TaskName ${psq(TASK)}
`);
    if (!r.ok) throw new Error(`creating the scheduled task failed: ${r.err || r.out}`);
  },
  async uninstall() {
    ps(`Stop-ScheduledTask -TaskName ${psq(TASK)} -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName ${psq(TASK)} -Confirm:$false -ErrorAction SilentlyContinue`);
    await rm(this.launcher, { force: true });
  },
  restart() {
    const r = ps(`Stop-ScheduledTask -TaskName ${psq(TASK)}; Start-Sleep 2; Start-ScheduledTask -TaskName ${psq(TASK)}`);
    if (!r.ok) throw new Error(`restarting the node failed: ${r.err}`);
  },
  state() {
    const r = ps(`(Get-ScheduledTask -TaskName ${psq(TASK)} -ErrorAction SilentlyContinue).State`);
    const st = r.out;
    return { installed: Boolean(st), running: st === "Running", detail: `scheduled task "${TASK}"${st ? ` (${st})` : ""}` };
  },
  logs() { return LOG_FILE; },
};

function backend() {
  if (isMac) return mac;
  if (isWin) return win;
  if (platform === "linux") return linux;
  fail(`no background service support for ${platform} yet; use "telix node run"`);
}

// ---------------------------------------------------------------- installed copy: shims and PATH

/** Put a stable "telix" command on the PATH that points at this version. */
async function installShim() {
  const binDir = join(APP_ROOT, "bin");
  await mkdir(binDir, { recursive: true });
  if (isWin) {
    await writeFile(join(binDir, "telix.cmd"), `@echo off\r\n${SELF.map((a) => `"${a}"`).join(" ")} %*\r\n`);
    const r = ps(`
$bin = ${psq(binDir)}
$p = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($p -split ';') -contains $bin)) {
  [Environment]::SetEnvironmentVariable('Path', ((@($p, $bin) | Where-Object { $_ }) -join ';'), 'User')
  'added'
}`);
    return r.out === "added" ? `${binDir} was added to your PATH; open a new terminal to use "telix".` : null;
  }
  const shim = join(binDir, "telix");
  await writeFile(shim, `#!/bin/sh\n# Written by "telix node install".\nexec ${SELF.map((a) => `"${a}"`).join(" ")} "$@"\n`);
  await chmod(shim, 0o755);
  const linkDir = isRoot ? "/usr/local/bin" : join(homedir(), ".local", "bin");
  const link = join(linkDir, "telix");
  await mkdir(linkDir, { recursive: true });
  try {
    const st = await lstat(link).catch(() => null);
    if (st?.isSymbolicLink()) await unlink(link);
    if (!st || st.isSymbolicLink()) await symlink(shim, link);
  } catch (err) {
    return `couldn't link ${link} (${err.message}); run ${shim} directly.`;
  }
  const onPath = (process.env.PATH ?? "").split(":").includes(linkDir);
  return onPath ? null : await addToPath(linkDir);
}

/** Put ~/.local/bin on the PATH of future login shells, in the file the user's shell reads. */
async function addToPath(dir) {
  const home = homedir();
  const shell = (process.env.SHELL ?? "").split("/").pop();
  const first = (...names) => names.map((n) => join(home, n)).find((f) => existsSync(f));
  // zsh (the macOS default) reads ~/.zprofile at login. bash reads the first of
  // ~/.bash_profile, ~/.bash_login, ~/.profile, so never create a new ~/.bash_profile
  // (that would stop it reading ~/.profile). Anything else: ~/.profile.
  const file = shell === "zsh" ? join(home, ".zprofile")
    : shell === "bash" ? first(".bash_profile", ".bash_login", ".profile") ?? join(home, ".profile")
    : join(home, ".profile");
  const shown = file.replace(home, "~");
  const d = dir.replace(home, "~");
  try {
    const text = existsSync(file) ? await readFile(file, "utf8") : "";
    // Debian and Ubuntu's ~/.profile already adds ~/.local/bin when it exists.
    if (/\.local\/bin/.test(text)) return `"telix" is in ${d}, which ${shown} puts on your PATH: open a new terminal (or log in again) to use it.`;
    await writeFile(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}# Added by "telix node install"\nexport PATH="$HOME/.local/bin:$PATH"\n`);
    return `${d} was added to your PATH in ${shown}; open a new terminal to use "telix".`;
  } catch (err) {
    return `add ${d} to your PATH to use "telix" (couldn't update ${shown}: ${err.message}).`;
  }
}

/** Keep the running version and the one before it; remove older ones. */
async function pruneVersions() {
  if (!APP_INFO) return;
  const dir = join(APP_ROOT, "versions");
  const current = APP_DIR;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const others = entries.filter((e) => e.isDirectory() && join(dir, e.name) !== current)
    .map((e) => e.name).sort(compareVersions);
  for (const name of others.slice(0, -1)) {
    await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});  // in use on Windows: next time
  }
}

function compareVersions(a, b) {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0), pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

// ---------------------------------------------------------------- commands

async function cmdRun(opts) {
  const cfg = await loadConfig();
  applyConfig(cfg);
  // Two copies with the same key would knock each other off the bridge in turn.
  const running = await health();
  if (running) {
    fail(`this node is already running (${running.name}, ${running.links} links). ` +
      `It's probably the background service: see "telix node status", or stop it with "telix node uninstall".`);
  }
  let join = typeof opts.join === "string" ? opts.join : null;
  if (!join && existsSync(PENDING_JOIN)) {
    // A pairing link saved by "telix node install": use it once.
    join = (await readFile(PENDING_JOIN, "utf8")).trim() || null;
    await rm(PENDING_JOIN, { force: true });
  }
  const argv = [];
  if (join) argv.push("--join", join);
  if (opts.invite) argv.push("--invite", ...(opts.invite === true ? [] : [String(opts.invite)]));
  process.env.TELIX_VERSION ??= APP_INFO?.version ?? VERSION;
  process.argv = [process.argv[0], SCRIPT, ...argv];
  await import("./telix-node.mjs");   // starts the node; it runs until stopped
}

async function cmdInstall(opts) {
  const cfg = await loadConfig();
  if (typeof opts.url === "string") cfg.url = opts.url;
  if (typeof opts.name === "string") cfg.name = opts.name;
  if (typeof opts["drop-dir"] === "string") cfg.dropDir = resolve(opts["drop-dir"].replace(/^~(?=$|[\\/])/, homedir()));
  if (cfg.aiFriends) { cfg.aiContacts = true; delete cfg.aiFriends; }   // renamed Dec 2026
  if (opts["ai-contacts"]) cfg.aiContacts = true;
  if (opts["no-ai-contacts"]) delete cfg.aiContacts;
  if (typeof opts.ai === "string") cfg.ai = opts.ai;
  if (typeof opts.dl === "string") cfg.dl = opts.dl;
  cfg.name ??= defaultName();
  await saveConfig(cfg);

  if (typeof opts.join === "string") {
    await writeFile(PENDING_JOIN, opts.join.trim() + "\n", { mode: 0o600 });
  }

  const quiet = Boolean(opts.quiet);
  if (!quiet) say(`Setting up "${cfg.name}" as a Telix node…`);
  await backend().install(serviceCommand());
  let note = null;
  if (APP_INFO) note = await installShim();
  await pruneVersions();
  if (quiet) return;

  // Wait for it to come up (and for the pairing, if a link was given).
  const before = Date.now();
  let h = null;
  while (Date.now() - before < (opts.join ? 45_000 : 20_000)) {
    await sleep(1500);
    h = await health();
    if (h && (!opts.join || h.devices > 1)) break;
  }
  say("");
  if (!h) {
    say("Installed, but the node isn't answering yet.");
    say(`Check with "telix node status" in a minute, or read the log: telix node logs`);
  } else {
    say(`Installed and running: ${h.name}, ${h.role}, ${h.links} link${h.links === 1 ? "" : "s"}, AI ${h.ai}.`);
    if (h.devices > 1) say(`Paired with your devices (${h.devices - 1} other${h.devices === 2 ? "" : "s"}).`);
    else if (opts.join) say(`Not paired yet. The link may have expired (they last 15 minutes): make a new one and run\n  telix node install --join "<link>"`);
    else say(`Not paired with your devices yet. On telix.tech: My devices → + Add a device, then run\n  telix node install --join "<link>"`);
  }
  if (note) say(`\nNote: ${note}`);
  say(`\nIt starts by itself at login and restarts if it stops. Settings: ${CONFIG_FILE}`);
}

async function cmdUninstall(opts) {
  await backend().uninstall();
  say("The node is stopped and won't start at login any more.");
  if (APP_INFO) {
    if (isWin) {
      ps(`$bin = ${psq(join(APP_ROOT, "bin"))}
$p = [Environment]::GetEnvironmentVariable('Path', 'User')
[Environment]::SetEnvironmentVariable('Path', (($p -split ';') | Where-Object { $_ -and $_ -ne $bin }) -join ';', 'User')`);
    } else {
      const link = join(isRoot ? "/usr/local/bin" : join(homedir(), ".local", "bin"), "telix");
      if ((await lstat(link).catch(() => null))?.isSymbolicLink()) await unlink(link);
    }
    // The program files can't delete themselves while running on Windows; a detached helper does it.
    if (isWin) {
      run("cmd.exe", ["/d", "/c", `start "" /b cmd /d /c "timeout /t 3 >nul & rmdir /s /q "${APP_ROOT}""`]);
    } else {
      await rm(APP_ROOT, { recursive: true, force: true });
    }
    say("The telix program is removed.");
  }
  if (opts.forget) {
    await rm(DATA_DIR, { recursive: true, force: true });
    say(`Its key and pairing (${DATA_DIR}) are deleted: remove it from My devices on telix.tech too.`);
  } else {
    say(`Its key and pairing stay in ${DATA_DIR}, so reinstalling brings it back as the same device.\n(Use "telix node uninstall --forget" to delete them too.)`);
  }
}

async function cmdStatus() {
  const b = backend();
  const st = b.state();
  const h = await health();
  const cfg = await loadConfig();
  say(`telix ${APP_INFO?.version ?? `${VERSION} (git checkout)`} · ${target()}`);
  say(`service:  ${st.installed ? (st.running ? "running" : "installed, not running") : "not installed"} (${st.detail})`);
  if (h) {
    say(`node:     ${h.name} · ${h.role}${h.reachable ? " (public)" : ""} · ${h.links} link${h.links === 1 ? "" : "s"} · up ${Math.round(h.uptimeSec / 60)} min`);
    // Names come from the pairing state on disk (the same list your other devices show).
    const state = readJson(join(DATA_DIR, "state.json"));
    const others = (state?.devices ?? []).filter((d) => d.id !== h.peerId && d.name !== h.name).map((d) => d.name);
    const names = others.length ? `: ${others.join(", ")}` : "";
    say(`devices:  ${h.devices > 1 ? `paired with ${h.devices - 1} other${h.devices === 2 ? "" : "s"}${names}` : "not paired yet (telix node install --join \"<link>\")"}`);
    const contacts = (state?.contacts ?? state?.friends ?? []).map((c) => c.name);
    if (contacts.length) say(`contacts: ${contacts.join(", ")}`);
    say(`ai:       ${h.ai}`);
    say(`clock:    ${h.clock?.ok ? "ok" : "OFF, turn on automatic time"}`);
  } else {
    say(`node:     not answering on 127.0.0.1:${process.env.TELIX_HTTP_PORT ?? 7070}`);
  }
  say(`drops:    ${cfg.dropDir ?? join(homedir(), "Telix Drops")}`);
  if (h) say(`mcp:      ${h.mcp === "on" ? "on (telix node mcp status)" : "off (telix node mcp on)"}`);
  say(`log:      ${b.logs() ?? `journalctl ${linux.user ? "--user " : ""}-u ${UNIT}`}`);
  if (!h) process.exitCode = 1;
}

/** Ask the running node something on its status port, with this user's control token. */
async function control(method, path, body) {
  const port = Number(process.env.TELIX_HTTP_PORT ?? (await loadConfig()).env?.TELIX_HTTP_PORT ?? 7070);
  const token = (await readFile(join(DATA_DIR, "control-token"), "utf8").catch(() => "")).trim();
  if (!token || !(await health())) fail("the node isn't running here; start it with  telix node install");
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    fail(`couldn't reach the node: ${err.message}`);
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 404 && !j.error) fail("this node has Bonjour off (TELIX_BONJOUR=off) or runs an older telix without it; update it with  telix node update");
  if (!r.ok) fail(j.error ?? `HTTP ${r.status}`);
  return j;
}

async function cmdNearby() {
  const { nearby, lan, port } = await control("GET", "/nearby");
  if (!lan) say(`Note: this node couldn't open its LAN port ${port}, so it can't pair or signal over the local network.`);
  if (!nearby.length) {
    say("No other Telix nodes found on this network yet.");
    say("They need Telix 0.3.0 or later with Bonjour on, and UDP 5353 (mDNS) and TCP 7071 allowed through any firewall.");
    return;
  }
  const w = Math.max(4, ...nearby.map((p) => p.name.length));
  say(`${"NAME".padEnd(w)}  ID      ADDRESS          ROLE    VERSION  `);
  for (const p of nearby.sort((a, b) => a.name.localeCompare(b.name))) {
    const tag = p.mine ? (p.linked ? "your device · direct thread" : "your device") : "not paired";
    say(`${p.name.padEnd(w)}  ${p.id.slice(0, 6)}  ${p.address.padEnd(15)}  ${p.role.padEnd(6)}  ${(p.version || "?").padEnd(7)}  ${tag}`);
  }
}

async function cmdPair(opts) {
  if (opts.accept !== undefined) {
    if (opts.accept === true) fail("give the 6-digit code the other device shows: telix node pair --accept 123456");
    const r = await control("POST", "/pair/accept", { code: String(opts.accept) });
    say(`Accepted: "${r.name}" is joining your devices. It says "Paired" when done.`);
    return;
  }
  const to = opts._.slice(2).join(" ");
  if (!to || opts.pending) {
    const { pending } = await control("GET", "/pair/pending");
    if (!pending.length) {
      say("No pairing requests waiting here.");
      say("To pair: on the new device run  telix node pair <this node's name>  (see telix node nearby),");
      say("then here run  telix node pair --accept <the code it shows>.");
      return;
    }
    say("Waiting to be accepted (run  telix node pair --accept <code shown on that device>):");
    for (const p of pending) say(`  ${p.name} (${p.id.slice(0, 6)}), ${p.secAgo} s ago`);
    return;
  }
  const r = await control("POST", "/pair", { to });
  say(`Asked ${r.to} to add this device to its devices.`);
  say("");
  say(`  Code: ${r.code.slice(0, 3)} ${r.code.slice(3)}`);
  say("");
  say(`On ${r.to}, run:  telix node pair --accept ${r.code}`);
  say("Only accept there if this is your device. Waiting up to 2 minutes…");
  let last = "";
  for (;;) {
    await sleep(2_000);
    const s = await control("GET", "/pair/outgoing");
    if (s.status !== last && s.status === "joining") say("Accepted; pairing over the mesh…");
    last = s.status;
    if (s.status === "paired") { say(`Paired: this device is now one of your devices, with ${s.name}.`); return; }
    if (s.status === "failed") fail(s.error ?? "pairing failed");
    if (s.status === "none") fail("the node restarted; try again");
  }
}

async function cmdRestart() {
  backend().restart();
  say("Restarted.");
}

async function cmdLogs(opts) {
  const n = String(Number(opts.n ?? opts.lines) || 50);
  if (platform === "linux") {
    spawnSync("journalctl", [...(linux.user ? ["--user"] : []), "-u", UNIT, "-n", n, "--no-pager"], { stdio: "inherit" });
    return;
  }
  const text = await readFile(LOG_FILE, "utf8").catch(() => null);
  if (text === null) fail(`no log yet at ${LOG_FILE}`);
  say(text.trimEnd().split(/\r?\n/).slice(-Number(n)).join("\n"));
}

async function cmdUpdate(opts) {
  if (!APP_INFO) {
    fail("this is a git checkout: update with  git pull && (cd node && npm install)  then  telix node restart");
  }
  const cfg = await loadConfig();
  const dl = (process.env.TELIX_DL ?? cfg.dl ?? DEFAULT_DL).replace(/\/$/, "");
  const manifest = await fetch(`${dl}/latest.json`, { signal: AbortSignal.timeout(15_000) })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .catch((err) => fail(`couldn't check for updates at ${dl}: ${err.message}`));
  const t = target();
  const file = manifest.targets?.[t];
  if (!file) fail(`no download for ${t} in version ${manifest.version}`);
  if (compareVersions(manifest.version, APP_INFO.version) <= 0) {
    say(`Up to date (${APP_INFO.version}).`);
    return;
  }
  say(`Version ${manifest.version} is available (you have ${APP_INFO.version}).`);
  if (opts.check) return;

  const url = new URL(file.file, `${dl}/`).href;
  say(`Downloading ${url}…`);
  const buf = Buffer.from(await fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); }));
  const sum = createHash("sha256").update(buf).digest("hex");
  if (sum !== file.sha256) fail(`checksum mismatch for ${file.file}; not installing`);

  const dest = join(APP_ROOT, "versions", manifest.version);
  const archive = join(tmpdir(), `telix-${manifest.version}-${t}.tar.gz`);
  await writeFile(archive, buf);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  // Archives hold one top folder (telix-<version>-<target>/); drop it while unpacking.
  must(isWin ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar",
    ["-xzf", archive, "-C", dest, "--strip-components=1"], "unpacking the update");
  await rm(archive, { force: true });

  // The new version re-registers the service with its own paths and restarts it.
  const newExe = join(dest, isWin ? "telix.exe" : "telix");
  const r = spawnSync(newExe, ["node", "install", "--quiet"], { stdio: "inherit" });
  if (r.status !== 0) fail("the new version couldn't install itself; the old one is still in place");
  say(`Updated to ${manifest.version} and restarted.`);
}

// ---------------------------------------------------------------- MCP

/** "telix node mcp": an MCP server on stdin/stdout for AI apps on this computer.
 *  "telix node mcp on|off|status|audit": manage it. */
async function cmdMcp(opts) {
  const mcp = await import("./mcp.mjs");
  const sub = opts._[2];
  const cfg = await loadConfig();
  const port = Number(process.env.TELIX_HTTP_PORT ?? cfg.env?.TELIX_HTTP_PORT ?? 7070);
  const command = isWin ? join(APP_ROOT, "bin", "telix.cmd") : join(APP_ROOT, "bin", "telix");
  if (!sub) return mcp.runStdio({ dataDir: DATA_DIR, port });   // stdout is the protocol: print nothing else

  if (sub === "on" || sub === "off") {
    const p = await mcp.setEnabled(DATA_DIR, sub === "on");
    if (sub === "off") return say("MCP is off. AI apps on this computer can no longer use your Telix devices.");
    const tools = Object.entries(p.tools).filter(([, v]) => v).map(([k]) => k);
    say(`MCP is on. Tools allowed: ${tools.join(", ")}.
Policy: ${mcp.policyPath(DATA_DIR)} (edit it to allow or block tools; changes apply on the next call).
Every call is logged to ${mcp.auditPath(DATA_DIR)}.

Claude Desktop: Settings → Developer → Edit Config, and add:
  "mcpServers": { "telix": { "command": ${JSON.stringify(command)}, "args": ["node", "mcp"] } }
Claude Code:
  claude mcp add telix -- ${JSON.stringify(command)} node mcp
Other apps (HTTP): http://127.0.0.1:${port}/mcp with the header
  Authorization: Bearer <the token in ${mcp.tokenPath(DATA_DIR)}>`);
    if (!(await health())) say(`\nThe node isn't running yet; start it with "telix node install".`);
    return;
  }
  if (sub === "status") {
    const p = mcp.readPolicy(DATA_DIR);
    if (p.problem) say(`MCP: off (${p.problem})`);
    else say(`MCP: ${p.enabled ? "on" : "off"}`);
    if (p.enabled) {
      say(`tools:    ${Object.entries(p.tools).filter(([, v]) => v).map(([k]) => k).join(", ")}`);
      say(`send to:  ${p.sendTo === "devices+contacts" ? "your devices and contacts" : "your devices only"}`);
      say(`files:    ${p.tools.send_file ? (p.fileRoots.length ? p.fileRoots.join(", ") : "no folders allowed yet") : "sending off"}`);
      say(`limits:   ${p.toolTimeoutSec} s per AI answer, ${p.maxCallsPerMinute} calls a minute`);
    }
    const v = await mcp.verifyAudit(mcp.auditPath(DATA_DIR));
    say(`audit:    ${v.entries} call${v.entries === 1 ? "" : "s"} logged${v.entries ? (v.ok ? ", chain intact" : `, CHAIN BROKEN at ${v.brokenAt} (${v.reason})`) : ""} (telix node audit)`);
    return;
  }
  fail(`unknown "telix node mcp ${sub}" (use on, off or status)`);
}

/** "telix node audit [verify|export]": the record of every MCP call. */
async function cmdAudit(opts) {
  const mcp = await import("./mcp.mjs");
  const file = mcp.auditPath(DATA_DIR);
  const sub = opts._[2] ?? "list";
  const v = await mcp.verifyAudit(file);
  const verdict = v.ok
    ? `${v.entries} entr${v.entries === 1 ? "y" : "ies"}, chain intact${v.trimmed ? " (months older than the retention period were deleted)" : ""}.`
    : `CHAIN BROKEN at ${v.brokenAt}: ${v.reason}.`;
  if (!v.ok) process.exitCode = 1;
  if (sub === "verify") return say(verdict);
  if (sub === "export") {
    // Everything (or --from/--to, YYYY-MM-DD) as JSON lines on stdout, for an auditor.
    const from = typeof opts.from === "string" ? opts.from : "";
    const to = typeof opts.to === "string" ? opts.to : "9999";
    for (const r of await mcp.readAudit(file)) {
      const ts = JSON.parse(r.raw).ts ?? "";
      if (ts >= from && ts.slice(0, to.length) <= to) process.stdout.write(r.raw + "\n");
    }
    return console.error(verdict);
  }
  if (sub !== "list") fail(`unknown "telix node audit ${sub}" (use verify or export)`);
  const rows = await mcp.readAudit(file);
  if (!rows.length) return say("No MCP calls logged yet.");
  for (const r of rows.slice(-Number(opts.lines ?? 20))) {
    const e = JSON.parse(r.raw);
    say(`${e.ts}  #${e.seq}  ${e.ok ? "ok     " : "refused"}  ${e.tool}${e.args?.to ? ` → ${e.args.to}` : ""}${e.error ? `  (${e.error})` : ""}`);
  }
  say(`\n${verdict}`);
}


// ---------------------------------------------------------------- federated learning (Flower)
// "telix fl": train one model across your devices with Flower (flower.ai), each device on
// its own data. Flower's coordinator (the SuperLink) runs on one device and listens on
// localhost only; your other devices reach it through an encrypted Telix tunnel, so no
// port is opened on any router. See flower/README.md.

const FL_DIR = join(DATA_DIR, "fl");
const FL_PORT = 8000;          // the SuperLink (Flower 1.45+ serves everything on one port)
const FL_LOCAL_PORT = 18000;   // where a joining device reaches it, through Telix

/** The Python that runs Flower: --python, else our own venv (made on first use). */
async function flPython(opts) {
  const bin = (py, name) => join(dirname(py), isWin ? `${name}.exe` : name);
  const has = (py) => run(py, ["-c", "import flwr, numpy, sklearn"]).ok;
  if (opts.python) {
    if (!has(opts.python)) fail(`${opts.python} can't import flwr, numpy and scikit-learn; install them there (pip install flwr scikit-learn)`);
    return { python: opts.python, bin: (n) => bin(opts.python, n) };
  }
  const venv = join(FL_DIR, "venv");
  const py = isWin ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
  if (!existsSync(py) || !has(py)) {
    const sys = ["python3", "python", ...(isWin ? ["py"] : [])].find((p) => run(p, ["--version"]).ok);
    if (!sys) fail("Flower needs Python 3.10 or later; install it from python.org (or your package manager) and run this again");
    say(`Setting up Flower in ${venv} (once; a few minutes)…`);
    const mk = run(sys, ["-m", "venv", venv]);
    if (!mk.ok) fail(`couldn't make a Python environment: ${mk.err}${isWin || isMac ? "" : "\n(on Debian or Ubuntu: sudo apt install python3-venv)"}`);
    const pip = spawnSync(py, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "flwr>=1.45", "numpy>=1.26", "scikit-learn>=1.3"], { stdio: "inherit" });
    if (pip.status !== 0 || !has(py)) fail("installing Flower failed (see above)");
  }
  return { python: py, bin: (n) => bin(py, n) };
}

/** Make sure the node runs with this tunnel setting; restart it (once) if not. */
async function flTunnel(kind, entry) {
  let h = await health();
  for (let i = 0; !h && i < 10; i++) { await sleep(1000); h = await health(); }
  if (!h) fail("the Telix node isn't running here; set it up first with  telix node install");
  const have = h.tunnels?.[kind]?.map(String) ?? null;
  if (have?.includes(String(entry))) return h;
  const cfg = await loadConfig();
  const envKey = kind === "expose" ? "TELIX_EXPOSE" : "TELIX_FORWARD";
  const list = (cfg.env?.[envKey] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.includes(String(entry))) list.push(String(entry));
  cfg.env = { ...(cfg.env ?? {}), [envKey]: list.join(",") };
  cfg.fl = { ...(cfg.fl ?? {}), [kind]: String(entry) };
  await saveConfig(cfg);
  const b = backend();
  if (!b.state().installed) fail(`added ${envKey}=${list.join(",")} to ${CONFIG_FILE}; restart your node (telix node run) and run this again`);
  say(kind === "expose" ? `Letting your devices reach port ${entry} here (restarting the node)…` : `Adding a tunnel ${entry} (restarting the node)…`);
  b.restart();
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    const n = await health();
    if (n?.tunnels?.[kind]?.map(String).includes(String(entry)) && n.links > 0) return n;
  }
  fail("the node didn't come back with the tunnel; see  telix node logs");
}

/** Run a Flower process, showing only the lines that matter (all of them with --verbose). */
function flSpawn(cmd, args, { env, verbose, show = () => false, onLine } = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, FLWR_TELEMETRY_ENABLED: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  const each = (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      buf = buf.slice(i + 1);
      onLine?.(line);
      if (verbose || show(line)) say(line);
    }
  };
  p.stdout.on("data", each);
  p.stderr.on("data", each);
  return p;
}

/** Flower's real errors, not uvicorn's "uvicorn.error" logger name on every line. */
const flErrors = (l) => /^ERROR|Traceback|Exception:/.test(l);

const portOpen = (port) => new Promise((resolve) => {
  const s = netConnect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
});

const freePort = () => new Promise((resolve) => {
  const srv = createNetServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const flParts = (opts) => {
  const m = String(opts.part ?? "").match(/^(\d+)\/(\d+)$/);
  if (!m || Number(m[1]) >= Number(m[2]) || Number(m[2]) < 2) return null;
  return { id: Number(m[1]), of: Number(m[2]) };
};

/** telix fl start: the coordinator. Starts Flower, trains with this device as part 0, waits
 *  for the others (telix fl join), prints how much better they did together, and stops. */
async function cmdFlStart(opts) {
  const devices = Number(opts.devices ?? 3);
  const rounds = Number(opts.rounds ?? 10);
  const port = Number(opts.port ?? FL_PORT);
  if (!(devices >= 2 && devices <= 10)) fail("--devices: between 2 and 10 (this one included)");
  const h = await flTunnel("expose", port);
  const fl = await flPython(opts);

  const app = join(FL_DIR, "app");
  const { FL_APP } = await import("./fl-app.mjs");
  for (const [f, text] of Object.entries(FL_APP)) {
    await mkdir(dirname(join(app, f)), { recursive: true });
    await writeFile(join(app, f), text);
  }
  const home = join(FL_DIR, "flwr");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "config.toml"),
    `[superlink]\ndefault = "telix"\n\n[superlink.telix]\naddress = "127.0.0.1:${port}"\ninsecure = true\n`);
  const env = { FLWR_HOME: home };
  const kids = [];
  const stop = () => kids.forEach((k) => k.kill());
  process.on("exit", stop);
  process.on("SIGINT", () => { stop(); process.exit(130); });

  if (await portOpen(port)) fail(`port ${port} is already in use here (another Flower SuperLink?); pick another with --port`);
  // Flower's own connections stay on this machine (--insecure is about localhost only);
  // everything between devices goes through Telix, encrypted end to end.
  kids.push(flSpawn(fl.bin("flower-superlink"), ["--insecure", "--host", "127.0.0.1", "--port", String(port), "--database", ":flwr-in-memory:"],
    { env, verbose: opts.verbose, show: flErrors }));
  for (let i = 0; i < 60 && !(await portOpen(port)); i++) await sleep(500);
  if (!(await portOpen(port))) fail("Flower's SuperLink didn't start (run again with --verbose)");
  kids.push(flSpawn(fl.bin("flower-supernode"), ["--insecure", "--superlink", `127.0.0.1:${port}`, "--port", String(await freePort()),
    "--node-config", `partition-id=0 num-partitions=${devices}`], { env, verbose: opts.verbose, show: flErrors }));

  const name = /\s/.test(h.name) ? `"${h.name}"` : h.name;
  say(`Flower is running on ${h.name}, which trains as device 0 of ${devices}.`);
  say(`On each of your other ${devices - 1} device${devices === 2 ? "" : "s"}, run one of:`);
  for (let k = 1; k < devices; k++) say(`  telix fl join ${name} --part ${k}/${devices}`);
  say("");

  let result = null;
  const runner = flSpawn(fl.bin("flwr"), ["run", app, "telix", "--stream", "--run-config", `min-devices=${devices} num-server-rounds=${rounds}`], {
    env, verbose: opts.verbose,
    show: (l) => !/^(INFO|WARNING|DEBUG) ?:/.test(l) && !/^\s*$/.test(l) && !/^TELIX_FL_RESULT/.test(l) || /\[ROUND \d+\/\d+\]/.test(l),
    onLine: (l) => { const m = l.match(/^TELIX_FL_RESULT (.*)$/); if (m) result = JSON.parse(m[1]); },
  });
  const code = await new Promise((r) => runner.on("exit", r));
  stop();
  if (!result) fail(`the training run didn't finish (exit ${code}); run again with --verbose`);
  process.exit(0);
}

/** telix fl join <device>: train here, with the coordinator on another of your devices. */
async function cmdFlJoin(opts) {
  const to = opts._.slice(2).join(" ");
  const part = flParts(opts);
  if (!to || !part) fail('usage: telix fl join <device running "telix fl start"> --part 1/3   (its own number, then how many devices)');
  const port = Number(opts.port ?? FL_PORT);
  const local = Number(opts["local-port"] ?? FL_LOCAL_PORT);
  const state = readJson(join(DATA_DIR, "state.json"));
  if (state?.devices && !state.devices.some((d) => d.name === to)) {
    fail(`no device called "${to}" in your devices (${state.devices.map((d) => d.name).join(", ")})`);
  }
  await flTunnel("forward", `${local}=${to}:${port}`);
  const fl = await flPython(opts);
  say(`Training here as device ${part.id} of ${part.of}, with Flower on ${to} (through Telix). Ctrl+C stops.`);
  let trained = 0, failures = 0;
  const p = flSpawn(fl.bin("flower-supernode"), ["--insecure", "--superlink", `127.0.0.1:${local}`, "--port", String(await freePort()),
    "--node-config", `partition-id=${part.id} num-partitions=${part.of}`],
  { env: { FLWR_HOME: join(FL_DIR, "flwr") }, verbose: opts.verbose, show: flErrors,
    onLine: (l) => {
      if (/Receiving: train message/.test(l)) say(`Round ${++trained}: training on this device's own digits; sending back only the weights.`);
      if (/Connection attempt failed/.test(l)) failures++; else if (/Sent successfully|Received successfully/.test(l)) failures = 0;
      // Once we've trained, Flower on the coordinator going away means the run is over.
      if (trained && failures >= 3) { say(`Flower on ${to} has finished. Done.`); p.kill(); }
      else if (!trained && failures === 3) say(`Waiting for Flower on ${to} (run "telix fl start" there)…`);
    } });
  process.on("SIGINT", () => { p.kill(); process.exit(130); });
  await new Promise((r) => p.on("exit", r));
  process.exit(0);
}

/** telix fl off: remove the tunnels "telix fl" added, and restart the node. */
async function cmdFlOff() {
  const cfg = await loadConfig();
  if (!cfg.fl) return say("telix fl hasn't changed this node's settings.");
  for (const [kind, entry] of Object.entries(cfg.fl)) {
    const key = kind === "expose" ? "TELIX_EXPOSE" : "TELIX_FORWARD";
    const rest = (cfg.env?.[key] ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== entry);
    if (rest.length) cfg.env[key] = rest.join(","); else delete cfg.env?.[key];
  }
  delete cfg.fl;
  await saveConfig(cfg);
  if (backend().state().installed) { backend().restart(); say("Removed the Flower tunnel and restarted the node."); }
  else say("Removed the Flower tunnel; restart your node to apply it.");
}

function usage() {
  say(`telix ${APP_INFO?.version ?? VERSION}

Usage:
  telix node install [options]     set this device up as an always-on Telix node
      --join "<link>"              pair it with your devices (My devices → + Add a device)
      --name <name>                the name your devices see (default: this computer's name)
      --drop-dir <folder>          where Drops land (default: ~/Telix Drops)
      --ai-contacts                let contacts use this device's AI too
      --ai on|off|auto             offer this device's Ollama AI (default auto)
  telix node uninstall [--forget]  stop and remove it (--forget also deletes its key and pairing)
  telix node status                show whether it's running, linked and paired
  telix node update [--check]      update to the latest version
  telix node restart               restart it
  telix node logs [--lines N]      show its recent log
  telix node run [--join "<link>"] run it in this terminal instead (Ctrl+C stops it)
  telix node nearby                Telix nodes on this network (Bonjour)
  telix node pair <name>           ask a nearby node to add this one to its devices
  telix node pair --accept <code>  on that node: accept, with the code this one shows
  telix node pair --pending        requests waiting here
  telix node mcp on|off            let AI apps on this computer use your devices (off by default)
  telix node mcp status            show what's allowed
  telix node audit [verify|export] list, check or export the record of MCP calls
  telix node mcp                   the MCP server itself (stdio), for Claude Desktop / Claude Code
  telix fl start [--devices 3]     federated learning: run Flower here and train with your devices
  telix fl join <device> --part 1/3  train here too, with Flower on that device (through Telix)
  telix fl off                     remove the tunnel "telix fl" added
  telix version`);
}

// ---------------------------------------------------------------- main

const opts = parseArgs(process.argv.slice(2));
const [group, cmd] = opts._;
const commands = {
  run: cmdRun, install: cmdInstall, uninstall: cmdUninstall, status: cmdStatus,
  update: cmdUpdate, restart: cmdRestart, logs: cmdLogs, nearby: cmdNearby, pair: cmdPair,
  mcp: cmdMcp, audit: cmdAudit,
};

if (group === "version" || opts.version) {
  say(APP_INFO?.version ?? VERSION);
} else if (group === "fl" && { start: cmdFlStart, join: cmdFlJoin, off: cmdFlOff }[cmd]) {
  ({ start: cmdFlStart, join: cmdFlJoin, off: cmdFlOff })[cmd](opts).catch((err) => fail(err.message));
} else if (group === "node" && commands[cmd]) {
  commands[cmd](opts).catch((err) => fail(err.message));
} else {
  usage();
  if (group && group !== "help" && !opts.help) process.exitCode = 2;
}

// DNS over HTTPS for the native node.
//
// Every name the node looks up (the bridge, STUN/TURN servers) is resolved
// through an encrypted DoH request, so the local network or ISP's DNS can't
// see which servers it talks to, or point it somewhere else. Answers are
// cached for their TTL, so the extra round trip happens once per name.
//
// Browsers aren't touched: visitors keep whatever DNS their browser uses.

import dns from "node:dns";
import net from "node:net";
import { Agent, setGlobalDispatcher } from "undici";

// IP-literal endpoints: no DNS needed to reach the DoH server itself.
export const DEFAULT_ENDPOINTS = ["https://1.1.1.1/dns-query", "https://1.0.0.1/dns-query"];
const MIN_TTL = 60;
const MAX_TTL = 3600;
const TIMEOUT_MS = 5000;

export function createResolver({ endpoints = DEFAULT_ENDPOINTS, strict = false, log = () => {} } = {}) {
  const cache = new Map(); // `${name}|${type}` -> { addrs, expires }
  const pending = new Map();
  const stats = { doh: 0, cached: 0, fallback: 0 };

  async function query(name, type) {
    const key = `${name}|${type}`;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) { stats.cached++; return hit.addrs; }
    if (pending.has(key)) return pending.get(key);
    const p = (async () => {
      let lastErr;
      for (const ep of endpoints) {
        try {
          const url = `${ep}?name=${encodeURIComponent(name)}&type=${type}`;
          const r = await fetch(url, {
            headers: { accept: "application/dns-json" },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const j = await r.json();
          if (j.Status !== 0 && j.Status !== 3) throw new Error(`DNS status ${j.Status}`); // 3 = no such name
          const want = type === "A" ? 1 : 28;
          const answers = (j.Answer ?? []).filter((a) => a.type === want && net.isIP(a.data));
          const ttl = Math.min(MAX_TTL, Math.max(MIN_TTL, Math.min(...answers.map((a) => a.TTL ?? MIN_TTL), MAX_TTL)));
          const addrs = answers.map((a) => a.data);
          cache.set(key, { addrs, expires: Date.now() + ttl * 1000 });
          stats.doh++;
          return addrs;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr ?? new Error("no DoH endpoint answered");
    })().finally(() => pending.delete(key));
    pending.set(key, p);
    return p;
  }

  /** All addresses for a name, IPv4 first: [{ address, family }]. */
  async function resolve(name) {
    if (net.isIP(name)) return [{ address: name, family: net.isIP(name) }];
    if (name === "localhost" || name.endsWith(".localhost")) return [{ address: "127.0.0.1", family: 4 }];
    try {
      const [v4, v6] = await Promise.all([query(name, "A").catch(() => []), query(name, "AAAA").catch(() => [])]);
      const all = [...v4.map((a) => ({ address: a, family: 4 })), ...v6.map((a) => ({ address: a, family: 6 }))];
      if (all.length) return all;
      throw Object.assign(new Error(`DoH: no address for ${name}`), { code: "ENOTFOUND" });
    } catch (err) {
      if (strict) throw err;
      stats.fallback++;
      log(`doh: ${name} via system DNS (${err.message})`);
      return new Promise((res, rej) => dns.lookup(name, { all: true }, (e, a) => (e ? rej(e) : res(a))));
    }
  }

  /** Drop-in replacement for dns.lookup, as used by net/tls/undici. */
  function lookup(hostname, options, callback) {
    if (typeof options === "function") { callback = options; options = {}; }
    if (typeof options === "number") options = { family: options };
    resolve(hostname).then((list) => {
      const fam = options?.family === 4 || options?.family === 6 ? options.family : 0;
      const pick = fam ? list.filter((a) => a.family === fam) : list;
      if (!pick.length) {
        return callback(Object.assign(new Error(`no IPv${fam} address for ${hostname}`), { code: "ENOTFOUND" }));
      }
      if (options?.all) callback(null, pick);
      else callback(null, pick[0].address, pick[0].family);
    }, (err) => callback(err));
  }

  return { resolve, lookup, stats, cache };
}

/** Route all of this process's fetch() and WebSocket connections through DoH. */
export function installDoH(options = {}) {
  const resolver = createResolver(options);
  setGlobalDispatcher(new Agent({ connect: { lookup: resolver.lookup } }));
  return resolver;
}

/** Replace STUN/TURN hostnames with DoH-resolved IPs, since WebRTC's own
 *  resolver uses system DNS. TLS-based "turns:" URLs keep their hostname. */
export async function resolveIceServers(iceServers, resolver) {
  const out = [];
  for (const s of iceServers ?? []) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    const mapped = await Promise.all(urls.map(async (u) => {
      const m = typeof u === "string" && u.match(/^(stun|turn):([^:?]+)(.*)$/);
      if (!m || net.isIP(m[2])) return u;
      try {
        const [first] = (await resolver.resolve(m[2])).filter((a) => a.family === 4);
        return first ? `${m[1]}:${first.address}${m[3]}` : u;
      } catch {
        return u;
      }
    }));
    out.push({ ...s, urls: Array.isArray(s.urls) ? mapped : mapped[0] });
  }
  return out;
}

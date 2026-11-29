// End-to-end protection for messages that hop through other nodes.
//
// Identity: a node's ID is SHA-256(its ECDSA P-256 public key)[0..16], so any
// key can be checked against the ID it claims. Each session a node also makes
// an ECDH key and signs it with its identity key: that signed "card" lets
// anyone encrypt to it, and nobody can swap in a different key.
//
// Messages: AES-256-GCM with a key derived (ECDH + HKDF) from the two nodes'
// cards. Sender and recipient IDs are bound in as additional data, so relays
// can't read, alter, re-address or forge a message; they only see who is
// talking to whom, roughly how much, and when.

import { b64u, fromB64u } from "./kademlia.js";

const subtle = crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };
const ECDH = { name: "ECDH", namedCurve: "P-256" };

export const MAX_AGE_MS = 5 * 60_000; // reject messages older than this (replays)

export async function idFromSpki(spki) {
  return b64u(new Uint8Array(await subtle.digest("SHA-256", spki)).slice(0, 16));
}

/** One per node session: identity signer + fresh ECDH key + verifier/key caches. */
export class E2E {
  /** @param {{ id: string, privateKey: CryptoKey, spki: Uint8Array }} identity */
  static async create(identity) {
    const e = new E2E();
    e.id = identity.id;
    e.signKey = identity.privateKey;
    e.spki = b64u(identity.spki);
    e.dh = await subtle.generateKey(ECDH, false, ["deriveBits"]);
    const dh = b64u(await subtle.exportKey("raw", e.dh.publicKey));
    const ts = Date.now();
    const sig = await e.sign(`telix-card|${e.id}|${dh}|${ts}`);
    e.card = { spki: e.spki, dh, ts, sig };
    e.verifiers = new Map(); // id -> CryptoKey (ECDSA verify)
    e.peers = new Map();     // id -> { dh, ts, key: AES-GCM CryptoKey }
    e.seen = new Map();      // message id -> expiry (replay protection)
    return e;
  }

  async sign(text) {
    return b64u(await subtle.sign(SIGN, this.signKey, enc.encode(text)));
  }

  /** Verify a signature by `id`, using a public key that must hash to `id`. */
  async verify(id, spki, text, sig) {
    try {
      let key = this.verifiers.get(id);
      if (!key) {
        const raw = fromB64u(spki);
        if ((await idFromSpki(raw)) !== id) return false;
        key = await subtle.importKey("spki", raw, ECDSA, false, ["verify"]);
        this.verifiers.set(id, key);
      }
      return await subtle.verify(SIGN, key, fromB64u(sig), enc.encode(text));
    } catch {
      return false;
    }
  }

  /** Check a peer's card and derive the shared message key. Returns the peer or null. */
  async acceptCard(id, card) {
    if (!card || typeof card.dh !== "string" || typeof card.ts !== "number") return null;
    const known = this.peers.get(id);
    if (known && known.dh === card.dh) return known;
    if (known && known.ts > card.ts) return known; // ignore older cards
    if (!(await this.verify(id, card.spki, `telix-card|${id}|${card.dh}|${card.ts}`, card.sig))) return null;
    try {
      const theirs = await subtle.importKey("raw", fromB64u(card.dh), ECDH, false, []);
      const bits = await subtle.deriveBits({ name: "ECDH", public: theirs }, this.dh.privateKey, 256);
      const hkdf = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      const key = await subtle.deriveKey(
        {
          name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32),
          info: enc.encode(`telix-e2e-v1|${[this.id, id].sort().join("|")}`),
        },
        hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
      );
      const peer = { dh: card.dh, ts: card.ts, key };
      this.peers.set(id, peer);
      return peer;
    } catch {
      return null;
    }
  }

  async seal(peer, to, mid, data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const pt = enc.encode(JSON.stringify({ ts: Date.now(), data }));
    const ct = await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(`${this.id}>${to}|${mid}`) }, peer.key, pt);
    return { iv: b64u(iv), ct: b64u(ct) };
  }

  /** Returns the data, or undefined if it was tampered with, stale or replayed. */
  async open(peer, from, mid, iv, ct) {
    try {
      const pt = await subtle.decrypt(
        { name: "AES-GCM", iv: fromB64u(iv), additionalData: enc.encode(`${from}>${this.id}|${mid}`) },
        peer.key, fromB64u(ct));
      const { ts, data } = JSON.parse(dec.decode(pt));
      const now = Date.now();
      if (Math.abs(now - ts) > MAX_AGE_MS) return undefined;
      const tag = `${from}|${mid}`;
      if (this.seen.has(tag)) return undefined;
      this.seen.set(tag, now + 2 * MAX_AGE_MS);
      if (this.seen.size > 5_000) {
        for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
      }
      return data;
    } catch {
      return undefined;
    }
  }
}

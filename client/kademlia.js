// Kademlia building blocks: 128-bit IDs, XOR distance, k-buckets.
// Environment-neutral (browser, Node, workers).

export const ID_BITS = 128;
const ID_BYTES = ID_BITS / 8;
const FULL = (1n << BigInt(ID_BITS)) - 1n;

/** base64url without padding. Works in slices so large buffers don't overflow
 *  the argument limit of String.fromCharCode (Safari caps it at 65,536). */
export function b64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64u(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const cache = new Map();

/** Peer ID (base64url of 16 bytes) → BigInt. */
export function idToBigInt(id) {
  let n = cache.get(id);
  if (n === undefined) {
    n = 0n;
    for (const b of fromB64u(id)) n = (n << 8n) | BigInt(b);
    if (cache.size > 50_000) cache.clear();
    cache.set(id, n);
  }
  return n;
}

export function bigIntToId(n) {
  const bytes = new Uint8Array(ID_BYTES);
  for (let i = ID_BYTES - 1; i >= 0; i--) {
    bytes[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return b64u(bytes);
}

export function randomId() {
  return b64u(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
}

export const distance = (a, b) => idToBigInt(a) ^ idToBigInt(b);

/** Number of leading bits `other` shares with `self` (0..127); -1 if equal. */
export function bucketIndex(self, other) {
  const d = distance(self, other);
  return d === 0n ? -1 : ID_BITS - d.toString(2).length;
}

/** A random ID that lands in bucket `i` of `self` (shares exactly i prefix bits). */
export function randomIdInBucket(self, i) {
  const s = idToBigInt(self);
  const bit = BigInt(ID_BITS - 1 - i);
  const low = (1n << bit) - 1n;
  const high = FULL ^ ((1n << (bit + 1n)) - 1n);
  const r = idToBigInt(randomId());
  return bigIntToId((s & high) | ((s ^ (1n << bit)) & (1n << bit)) | (r & low));
}

export function sortByDistance(ids, target) {
  const t = idToBigInt(target);
  return ids
    .map((id) => [id, idToBigInt(id) ^ t])
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([id]) => id);
}

/** k-buckets: at most k peers per shared-prefix length. */
export class RoutingTable {
  constructor(self, k) {
    this.self = self;
    this.k = k;
    this.buckets = Array.from({ length: ID_BITS }, () => []);
  }

  bucketFor(id) {
    const i = bucketIndex(this.self, id);
    return i < 0 ? null : this.buckets[i];
  }

  has(id) {
    return this.bucketFor(id)?.includes(id) ?? false;
  }

  wouldFit(id) {
    const b = this.bucketFor(id);
    return !!b && (b.includes(id) || b.length < this.k);
  }

  add(id) {
    if (!this.wouldFit(id)) return false;
    const b = this.bucketFor(id);
    if (!b.includes(id)) b.push(id);
    return true;
  }

  remove(id) {
    const b = this.bucketFor(id);
    const j = b ? b.indexOf(id) : -1;
    if (j >= 0) b.splice(j, 1);
  }

  /** Deepest bucket that has anyone in it (-1 if empty). */
  deepest() {
    for (let i = ID_BITS - 1; i >= 0; i--) if (this.buckets[i].length) return i;
    return -1;
  }

  get size() {
    return this.buckets.reduce((n, b) => n + b.length, 0);
  }
}

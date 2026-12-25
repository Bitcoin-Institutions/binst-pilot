/** TEST NETWORKS ONLY: a small BIP-340 signer. Not constant time, never use it with real keys. */
import { concatHex, sha256, stringToHex, type Hex } from "viem";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
type Pt = [bigint, bigint] | null;
const G: Pt = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function inv(a: bigint): bigint {
  let [r0, r1, s0, s1] = [mod(a, P), P, 1n, 0n];
  while (r1) { const q = r0 / r1; [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1]; }
  return mod(s0, P);
}
function add(a: Pt, b: Pt): Pt {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0] && a[1] !== b[1]) return null;
  const l = a[0] === b[0] ? mod(3n * a[0] * a[0] * inv(2n * a[1]), P) : mod((b[1] - a[1]) * inv(b[0] - a[0]), P);
  const x = mod(l * l - a[0] - b[0], P);
  return [x, mod(l * (a[0] - x) - a[1], P)];
}
function mul(k: bigint, p: Pt = G): Pt {
  let r: Pt = null;
  for (; k; k >>= 1n) { if (k & 1n) r = add(r, p); p = add(p, p); }
  return r;
}
const h32 = (x: bigint): Hex => `0x${x.toString(16).padStart(64, "0")}`;
const tagged = (name: string, ...parts: Hex[]): bigint => {
  const t = sha256(stringToHex(name));
  return BigInt(sha256(concatHex([t, t, ...parts])));
};

export interface Sig { rx: bigint; s: bigint; ry: bigint }

export class Key {
  readonly pub: Hex;
  private readonly d: bigint;
  constructor(seed: string) {
    const d = mod(BigInt(sha256(stringToHex(seed))), N);
    const p = mul(d)!;
    this.d = p[1] & 1n ? N - d : d;
    this.pub = h32(p[0]);
  }
  sign(m: Hex): Sig {
    const k0 = mod(tagged("BIP0340/nonce", h32(this.d ^ tagged("BIP0340/aux", h32(0n))), this.pub, m), N);
    const R = mul(k0)!;
    const k = R[1] & 1n ? N - k0 : k0;
    const e = mod(tagged("BIP0340/challenge", h32(R[0]), this.pub, m), N);
    return { rx: R[0], s: mod(k + e * this.d, N), ry: R[1] & 1n ? P - R[1] : R[1] };
  }
}

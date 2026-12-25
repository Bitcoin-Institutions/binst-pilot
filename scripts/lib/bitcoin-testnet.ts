/**
 * The little Bitcoin that the Rootstock testnet run needs: one test address, one
 * transaction, one proof. TEST NETWORKS ONLY: it makes `tb1` addresses and refuses
 * an explorer that is not on testnet3.
 */
import { bytesToHex, concatHex, encodeAbiParameters, hexToBytes, ripemd160, sha256, type Hex } from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { flip } from "./multichain.js";

export const TESTNET3_GENESIS = "000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943";
export const TESTNET3 = `bip122:${TESTNET3_GENESIS.slice(0, 32)}`;

export const dsha = (h: Hex): Hex => sha256(sha256(h));
const le = (n: bigint, size: number): Hex => {
  let s = "";
  for (let i = 0; i < size; i++) s += ((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0");
  return `0x${s}`;
};
const push = (h: Hex): Hex => concatHex([le(BigInt((h.length - 2) / 2), 1), h]);

// ── Address (P2WPKH, bech32) ─────────────────────────────────────

const CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let c = 1;
  for (const v of values) {
    const top = c >>> 25;
    c = ((c & 0x1ffffff) << 5) ^ v;
    gen.forEach((g, i) => { if ((top >>> i) & 1) c ^= g; });
  }
  return c >>> 0;
}

export function compressed(privateKey: Hex): Hex {
  const p = privateKeyToAccount(privateKey).publicKey; // 0x04, x, y
  const odd = parseInt(p.slice(-1), 16) & 1;
  return `0x${odd ? "03" : "02"}${p.slice(4, 68)}`;
}
const keyHash = (privateKey: Hex): Hex => ripemd160(sha256(compressed(privateKey)));

export function testAddress(privateKey: Hex, prefix = "tb"): string {
  const data = [0]; // witness version 0
  let acc = 0;
  let bits = 0;
  for (const byte of hexToBytes(keyHash(privateKey))) {
    acc = ((acc << 8) | byte) & 0xffff;
    for (bits += 8; bits >= 5; ) data.push((acc >>> (bits -= 5)) & 31); // 160 bits: nothing left over
  }
  const codes = [...prefix].map((c) => c.charCodeAt(0));
  const sum = polymod([...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map((i) => (sum >>> (5 * (5 - i))) & 31);
  return `${prefix}1${[...data, ...check].map((d) => CHARS[d]).join("")}`;
}

// ── Transaction ──────────────────────────────────────────────────

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function der(r: Hex, s: Hex): Hex {
  const low = BigInt(s) > N / 2n ? N - BigInt(s) : BigInt(s);
  const int = (n: bigint): Hex => {
    let h = n.toString(16);
    if (h.length % 2) h = `0${h}`;
    if (parseInt(h.slice(0, 2), 16) & 0x80) h = `00${h}`;
    return concatHex(["0x02", push(`0x${h}`)]);
  };
  return concatHex(["0x30", push(concatHex([int(BigInt(r)), int(low)]))]);
}

export interface Output { txid: string; vout: number; value: number } // txid as explorers show it
export interface SignedTx { txid: string; raw: Hex; signed: Hex; vsize: number }

/**
 * Spends one P2WPKH output back to the same key at output 0, with `script` (the
 * registration commitment) at output 1. `raw` has no witness: the contract reads it.
 */
export async function spendSeal(privateKey: Hex, seal: Output, script: Uint8Array, fee: number): Promise<SignedTx> {
  const back = seal.value - fee;
  if (!Number.isSafeInteger(back) || back < 546) throw new Error("The output is too small to pay this fee");
  const hash = keyHash(privateKey);
  const version: Hex = "0x02000000";
  const sequence: Hex = "0xfdffffff"; // can be replaced by a higher fee
  const lock: Hex = "0x00000000";
  const outpoint = concatHex([flip(`0x${seal.txid}`), le(BigInt(seal.vout), 4)]);
  const outputs = concatHex([
    le(BigInt(back), 8), push(concatHex(["0x0014", hash])),
    le(0n, 8), push(bytesToHex(script)),
  ]);
  // BIP-143, SIGHASH_ALL
  const digest = dsha(concatHex([
    version, dsha(outpoint), dsha(sequence), outpoint,
    concatHex(["0x1976a914", hash, "0x88ac"]), le(BigInt(seal.value), 8), sequence,
    dsha(outputs), lock, "0x01000000",
  ]));
  const { r, s } = await sign({ hash: digest, privateKey });
  const input = concatHex(["0x01", outpoint, "0x00", sequence]);
  const raw = concatHex([version, input, "0x02", outputs, lock]);
  const witness = concatHex(["0x02", push(concatHex([der(r, s), "0x01"])), push(compressed(privateKey))]);
  const signed = concatHex([version, "0x0001", input, "0x02", outputs, witness, lock]);
  const size = (h: Hex) => (h.length - 2) / 2;
  return { txid: flip(dsha(raw)).slice(2), raw, signed, vsize: Math.ceil((size(raw) * 3 + size(signed)) / 4) };
}

// ── Proof for RootstockBitcoinVerifier ───────────────────────────

/** Merkle path in display order, checked against the block's own root. */
export function rootstockProof(txids: string[], txid: string, blockHash: string, root: string): Hex {
  const index = txids.indexOf(txid);
  if (index < 0) throw new Error("The transaction is not in that block");
  const siblings: Hex[] = [];
  let level = txids.map((t): Hex => `0x${t}`);
  for (let i = index; level.length > 1; i >>= 1) {
    if (level.length % 2) level = [...level, level[level.length - 1]];
    siblings.push(level[i ^ 1]);
    level = level.flatMap((h, k): Hex[] => (k % 2 ? [] : [flip(dsha(concatHex([flip(h), flip(level[k + 1])])))]));
  }
  if (level[0] !== `0x${root}`) throw new Error("The explorer's list does not match the block");
  return encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "bytes32[]" }],
    [`0x${blockHash}`, BigInt(index), siblings],
  );
}

// ── Explorer (Esplora interface) ─────────────────────────────────

export interface Bitcoin {
  genesis(): Promise<string>;
  outputs(address: string): Promise<(Output & { confirmed: boolean })[]>;
  /** Satoshis per virtual byte for a normal confirmation. */
  feeRate(): Promise<number>;
  send(signed: Hex): Promise<void>;
  /** Null when the explorer does not know the transaction. */
  status(txid: string): Promise<{ block: { hash: string; root: string; txids: string[] } | null } | null>;
}

export class ExplorerError extends Error {}

export function esplora(base: string): Bitcoin {
  const call = async (path: string, init?: RequestInit): Promise<{ code: number; text: string }> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(20_000) });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        return { code: res.status, text: (await res.text()).trim() };
      } catch (e) {
        if (attempt === 4) throw new ExplorerError(`${new URL(base).host} did not answer: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  };
  const get = async (path: string) => {
    const { code, text } = await call(path);
    if (code !== 200) throw new ExplorerError(`${new URL(base).host}${path}: HTTP ${code}`);
    return text;
  };
  return {
    genesis: () => get("/block-height/0"),
    async outputs(address) {
      const list = JSON.parse(await get(`/address/${address}/utxo`));
      return list.map((u: any) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.status.confirmed }));
    },
    async feeRate() {
      // Explorers differ here, and testnet fees are guesses anyway: fall back to a low one.
      for (const [path, key] of [["/v1/fees/recommended", "hourFee"], ["/fee-estimates", "6"]]) {
        try {
          const rate = Number(JSON.parse((await call(path)).text)[key]);
          if (rate > 0) return rate;
        } catch { /* next one */ }
      }
      return 2;
    },
    async send(signed) {
      const { code, text } = await call("/tx", { method: "POST", body: signed.slice(2) });
      if (code !== 200) throw new ExplorerError(`The transaction was refused: ${text}`);
    },
    async status(txid) {
      const { code, text } = await call(`/tx/${txid}`);
      if (code === 404) return null;
      if (code !== 200) throw new ExplorerError(`Transaction: HTTP ${code}`);
      const s = JSON.parse(text).status;
      if (!s.confirmed) return { block: null };
      const block = JSON.parse(await get(`/block/${s.block_hash}`));
      const txids = JSON.parse(await get(`/block/${s.block_hash}/txids`));
      return { block: { hash: s.block_hash, root: block.merkle_root, txids } };
    },
  };
}

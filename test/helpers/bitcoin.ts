/** TEST ONLY: a toy Bitcoin that both simulated L2s read. No proof of work. */
import { bytesToHex, concatHex, encodeAbiParameters, hexToBytes, sha256, stringToHex, type Hex } from "viem";
import { commitmentScript, flip } from "../../scripts/lib/multichain.js";

export const dsha = (h: Hex): Hex => sha256(sha256(h));
const le = (n: bigint, len: number): Hex =>
  `0x${Array.from({ length: len }, (_, i) => ((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("")}`;

/** A transaction without witness that spends `spend` and may carry commitments. */
export function makeTx(spend: { txid: Hex; vout: number }, commits: Hex[] = [], salt = 0): Hex {
  const p2tr: Hex = concatHex(["0x225120", sha256(stringToHex(`holder${salt}`))]);
  const out = (value: bigint, script: Hex) => concatHex([le(value, 8), script]);
  const outs = [
    out(10_000n, p2tr), // output 0: the instance inscription goes back to its holder
    out(546n, p2tr), //    output 1: the registration inscription
    ...commits.map((c) => out(0n, concatHex(["0x26", bytesToHex(commitmentScript(c))]))),
  ];
  return concatHex([
    "0x02000000",
    "0x02", // input 0: the seal; input 1: the commit output of the inscription
    spend.txid, le(BigInt(spend.vout), 4), "0x00", "0xfdffffff",
    sha256(stringToHex(`fee${salt}`)), "0x00000000", "0x00", "0xfdffffff",
    le(BigInt(outs.length), 1), ...outs,
    "0x00000000",
  ]);
}

export interface Block { height: number; hash: Hex; header: Hex; root: Hex; txids: Hex[] }

function siblings(txids: Hex[], index: number): { root: Hex; path: Hex[] } {
  let row = txids;
  const path: Hex[] = [];
  while (row.length > 1) {
    if (row.length % 2) row = [...row, row[row.length - 1]];
    path.push(row[index ^ 1]);
    row = Array.from({ length: row.length / 2 }, (_, i) => dsha(concatHex([row[2 * i], row[2 * i + 1]])));
    index >>= 1;
  }
  return { root: row[0], path };
}

export class ToyBitcoin {
  blocks: Block[] = [];
  readonly start: number;
  constructor(start: number) {
    this.start = start;
  }

  mine(txs: Hex[] = [], fillers = 5): Block {
    const height = this.start + this.blocks.length;
    const filler = Array.from({ length: fillers }, (_, i) => sha256(stringToHex(`f${height}/${i}/${txs.length}`)));
    const txids = [filler[0], ...txs.map(dsha), ...filler.slice(1)];
    const { root } = siblings(txids, 0);
    const prev = this.blocks.at(-1)?.hash ?? sha256("0x00");
    const header = concatHex(["0x00000020", prev, root, le(BigInt(height), 4), "0xffff7f20", "0x00000000"]);
    const block = { height, hash: dsha(header), header, root, txids };
    this.blocks.push(block);
    return block;
  }

  private find(tx: Hex) {
    const id = dsha(tx);
    const b = this.blocks.find((x) => x.txids.includes(id));
    if (!b) throw new Error("tx not mined");
    const index = b.txids.indexOf(id);
    return { b, index, path: siblings(b.txids, index).path };
  }

  citreaProof(tx: Hex): Hex {
    const { b, index, path } = this.find(tx);
    return encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }, { type: "bytes" }, { type: "uint256" }],
      [BigInt(b.height), b.header, concatHex(path), BigInt(index)],
    );
  }

  rootstockProof(tx: Hex): Hex {
    const { b, index, path } = this.find(tx);
    return encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "bytes32[]" }],
      [flip(b.hash), BigInt(index), path.map(flip)],
    );
  }
}

export const merkleDepth = (b: Block) => Math.ceil(Math.log2(b.txids.length));
export const size = (h: Hex) => hexToBytes(h).length;

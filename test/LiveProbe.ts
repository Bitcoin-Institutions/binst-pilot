/** The live Rootstock check: its embedded contracts match the source, and its probe gives the right answers. */
import hre from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { decodeAbiParameters, encodeDeployData, sha256, stringToHex, type Hex } from "viem";
import { flip } from "../scripts/lib/multichain.js";
import { ToyBitcoin, makeTx } from "./helpers/bitcoin.js";

describe("Live Rootstock check", function () {
  it("embeds the contracts as compiled now", async function () {
    const { bytecode } = await hre.artifacts.readArtifact("LiveProbe");
    const script = readFileSync(new URL("../scripts/check-rootstock-bridge.mjs", import.meta.url), "utf8");
    const text = script.match(/const PROBE = `([^`]*)`/)![1];
    const embedded = `0x${brotliDecompressSync(Buffer.from(text, "base64")).toString("hex")}`;
    assert.ok(embedded === bytecode, "Run: node scripts/check-rootstock-bridge.mjs --embed");
  });

  it("reports a followed spend, an early one and a foreign one", async function () {
    const { viem }: any = await hre.network.connect({ network: "simRootstock" } as any);
    const client = await viem.getPublicClient();
    const bridge = await viem.deployContract("MockRootstockBridge");
    const btc = new ToyBitcoin(1000);
    const seal = { txid: sha256(stringToHex("any output")), vout: 3 };
    const tx = makeTx(seal);
    for (const txs of [[tx], [], []]) {
      const b = btc.mine(txs);
      await bridge.write.addBlock([flip(b.hash), flip(b.root)]);
    }
    const { abi, bytecode } = await hre.artifacts.readArtifact("LiveProbe");
    const flags = async (confirmations: bigint, vout: number) => {
      const args = [bridge.address, confirmations, seal.txid, vout, tx, btc.rootstockProof(tx)];
      const { data } = await client.call({ data: encodeDeployData({ abi, bytecode: bytecode as Hex, args } as any) });
      return decodeAbiParameters([{ type: "uint256" }], data)[0];
    };
    assert.equal(await flags(3n, 3), 5n); // accepted, and followed once
    assert.equal(await flags(4n, 3), 0n); // one confirmation short
    assert.equal(await flags(3n, 2), 1n); // confirmed, but it spends another output
  });
});

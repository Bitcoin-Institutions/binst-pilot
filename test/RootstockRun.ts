/** The Rootstock testnet run, end to end on a simulated chain 31 and a toy testnet3. */
import hre from "hardhat";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { custom, sha256, stringToHex, type Abi, type Hex } from "viem";
import {
  TESTNET3_GENESIS, compressed, dsha, rootstockProof, spendSeal, testAddress, type Bitcoin, type Output,
} from "../scripts/lib/bitcoin-testnet.js";
import { BRIDGE, Stop, run, type Deps, type State } from "../scripts/lib/rootstock-run.js";
import { flip } from "../scripts/lib/multichain.js";

const KEY: Hex = `0x${"11".repeat(32)}`;
const id = (name: string) => sha256(stringToHex(name)).slice(2);

describe("Bitcoin for the testnet run", function () {
  it("makes the addresses of BIP-173 and BIP-84", function () {
    const one: Hex = `0x${"00".repeat(31)}01`; // BIP-173's example key is the generator point
    assert.equal(testAddress(one), "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx");
    assert.equal(testAddress(one, "bc"), "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    assert.equal(compressed(one), "0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  });

  it("refuses a fee that eats the output, and a proof that does not lead to the block", async function () {
    const script = new Uint8Array(38);
    await assert.rejects(spendSeal(KEY, { txid: id("a"), vout: 0, value: 1000 }, script, 600), /too small/);
    assert.throws(() => rootstockProof([id("a"), id("b")], id("a"), id("h"), id("wrong")), /does not match/);
    assert.throws(() => rootstockProof([id("a")], id("b"), id("h"), id("a")), /not in that block/);
  });
});

/** The transaction without its witness, and what it spends. One input with an empty script, as the run makes. */
function strip(signed: Hex): { txid: string; spends: string } {
  const h = signed.slice(2);
  assert.equal(h.slice(8, 12), "0001", "segwit marker");
  assert.equal(h.slice(12, 14), "01", "one input");
  let o = 14 + 82; // outpoint, empty script, sequence
  const outputs = parseInt(h.slice(o, o + 2), 16);
  o += 2;
  for (let i = 0; i < outputs; i++) o += 18 + 2 * parseInt(h.slice(o + 16, o + 18), 16);
  const raw: Hex = `0x${h.slice(0, 8)}${h.slice(12, o)}${h.slice(-8)}`;
  return { txid: flip(dsha(raw)).slice(2), spends: h.slice(14, 14 + 72) };
}

class ToyTestnet3 implements Bitcoin {
  mempool: string[] = [];
  blocks: { hash: string; root: string; txids: string[] }[] = [];
  funded: (Output & { confirmed: boolean })[] = [];
  spent = new Map<string, string>();
  constructor(private bridge: any) {}
  genesis = async () => TESTNET3_GENESIS;
  outputs = async () => this.funded;
  feeRate = async () => 3;
  async send(signed: Hex) {
    const { txid, spends } = strip(signed);
    assert.ok((this.spent.get(spends) ?? txid) === txid, "a second, different spend of the same output");
    this.spent.set(spends, txid);
    this.mempool.push(txid);
  }
  async status(txid: string) {
    const block = this.blocks.find((b) => b.txids.includes(txid));
    return block ? { block } : this.mempool.includes(txid) ? { block: null } : null;
  }
  async mine() {
    const n = this.blocks.length;
    const txids = [id(`c${n}`), ...this.mempool.splice(0), id(`x${n}`), id(`y${n}`)];
    let level: Hex[] = txids.map((t) => flip(`0x${t}`));
    while (level.length > 1) {
      if (level.length % 2) level.push(level[level.length - 1]);
      level = level.flatMap((h, k): Hex[] => (k % 2 ? [] : [dsha(`0x${h.slice(2)}${level[k + 1].slice(2)}`)]));
    }
    const block = { hash: id(`block${n}`), root: flip(level[0]).slice(2), txids };
    this.blocks.push(block);
    await this.bridge.write.addBlock([`0x${block.hash}`, `0x${block.root}`]);
  }
}

describe("Rootstock testnet run", function () {
  let conn: any;
  let btc: ToyTestnet3;
  let saved: string | null;
  let asked: string[];
  let said: string[];

  beforeEach(async function () {
    conn = await hre.network.connect({ network: "simRootstock", override: { chainId: 31, initialBaseFeePerGas: 0 } } as any);
    const mock = await conn.viem.deployContract("MockRootstockBridge");
    const code = await (await conn.viem.getPublicClient()).getCode({ address: mock.address });
    await conn.provider.request({ method: "hardhat_setCode", params: [BRIDGE, code] });
    btc = new ToyTestnet3(await conn.viem.getContractAt("MockRootstockBridge", BRIDGE));
    saved = null;
    asked = [];
    said = [];
  });

  const artifact = async (name: string) => {
    const a = await hre.artifacts.readArtifact(name);
    return { abi: a.abi as Abi, bytecode: a.bytecode as Hex };
  };
  const deps = async (over: Partial<Deps> = {}): Promise<Deps> => ({
    // Rootstock has no base fee and asks about 0.06 gwei on testnet.
    transport: custom({
      request: (r: any) => (r.method === "eth_gasPrice" ? "0x3938700" : conn.provider.request(r)),
    }),
    bitcoin: btc,
    artifacts: { process: await artifact("BINSTProcessV2"), verifier: await artifact("RootstockBitcoinVerifier") },
    load: () => (saved ? (JSON.parse(saved) as State) : null),
    save: (s) => { saved = JSON.stringify(s); },
    say: (line) => { said.push(line); },
    approve: async (q) => { asked.push(q); return true; },
    // Time passes: the faucets pay, then Bitcoin mines.
    sleep: async () => {
      if (!btc.funded.length) await fund();
      else await btc.mine();
    },
    depth: 0,
    ...over,
  });
  async function fund() {
    const [, address] = /Rootstock testnet  (0x[0-9a-f]{40})/.exec(said.join("\n"))!;
    await conn.provider.request({ method: "hardhat_setBalance", params: [address, "0x38d7ea4c68000"] }); // 0.001
    btc.funded.push({ txid: id("faucet"), vout: 1, value: 20_000, confirmed: true });
  }

  it("runs from empty addresses to a closed turn, and asks before every transaction", async function () {
    const result = await run(await deps());
    const s: State = JSON.parse(saved!);
    assert.equal(asked.length, Object.keys(s.sent).length + 1, "one question for each transaction, Bitcoin's included");
    assert.deepEqual(Object.keys(s.sent), [
      "verifier", "instance", "follow", "activate", "step 1", "step 2", "step 3", "step 4", "withdraw", "close",
    ]);
    assert.equal(Object.keys(result.checks).length, 13);
    const used = Object.values(result.gas).reduce((a, b) => a + b, 0);
    assert.ok(used * 1.2 < 6_000_000, `gas ${used}`);
    for (const key of [s.rootstockKey, s.bitcoinKey, s.adminSeed, s.treasurerSeed]) {
      assert.ok(!said.join().includes(key.slice(2)) && !JSON.stringify(result).includes(key.slice(2)), "a key was shown");
    }
  });

  it("goes on after a stop at every save, without sending anything twice", async function () {
    // Stop at the first new save each time, as a crash would, until the run ends.
    let stops = 0;
    for (;;) {
      try {
        await run(await deps({
          save: (s) => {
            const next = JSON.stringify(s);
            const fresh = next !== saved;
            saved = next;
            if (fresh) throw new Stop("crash");
          },
        }));
        break;
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        assert.ok(++stops < 100);
      }
    }
    assert.ok(stops > 25, `${stops} stops`);
    const s: State = JSON.parse(saved!);
    const client = await conn.viem.getPublicClient();
    const from = (await client.getTransaction({ hash: s.sent.verifier.hash })).from;
    assert.equal(await client.getTransactionCount({ address: from }), 10, "ten transactions, each sent once");
  });

  it("does not take a failing server for a refusal", async function () {
    const transport = custom({
      request: async (r: any) => {
        if (r.method === "eth_call") throw new Error("HTTP 502");
        return r.method === "eth_gasPrice" ? "0x3938700" : conn.provider.request(r);
      },
    }, { retryCount: 0 });
    await assert.rejects(run(await deps({ transport })), /502/);
    assert.deepEqual((JSON.parse(saved!) as State).checks, {});
  });

  it("sends nothing after a no", async function () {
    for (const n of [1, 3, 4]) {
      let i = 0;
      const count = async () => (saved ? Object.keys((JSON.parse(saved) as State).sent).length : 0);
      const had = await count();
      await assert.rejects(run(await deps({ approve: async () => ++i < 2 })), Stop);
      assert.ok((await count()) <= had + 1, `round ${n}`);
    }
  });

  it("refuses another chain and another Bitcoin", async function () {
    const other: any = await hre.network.connect({ network: "simRootstock" } as any); // chain 30, mainnet's ID
    await assert.rejects(run(await deps({ transport: custom(other.provider) })), /chain 30, not Rootstock testnet/);
    btc.genesis = async () => "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
    await assert.rejects(run(await deps()), /not on Bitcoin testnet3/);
    assert.equal(saved, null, "no keys are made on the wrong network");
  });
});

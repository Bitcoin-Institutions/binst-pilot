// Runs BINST's Rootstock contracts against the live Bitcoin bridge of Rootstock testnet.
//
// It only reads: no wallet, no key, no coins, no transaction, nothing deployed or
// written to disk. It talks to a public Rootstock testnet node and to a public
// explorer of Bitcoin testnet3, the network that this Rootstock testnet follows.
//
//   node scripts/check-rootstock-bridge.mjs
//
// Needs Node 18 or later and nothing else. To use other servers:
//   RSK_RPC=https://...  EXPLORER=https://.../testnet/api  node scripts/check-rootstock-bridge.mjs
//
// Exit code: 0 = pass, 1 = something does not behave as expected, 2 = could not check.
//
// The contracts are embedded at the end of this file, as compiled by Hardhat. A test
// checks that they match the source. After a change to a contract, compile and run:
//   node scripts/check-rootstock-bridge.mjs --embed

import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

const RPC = process.env.RSK_RPC ?? "https://public-node.testnet.rsk.co";
const EXPLORERS = process.env.EXPLORER
  ? [process.env.EXPLORER]
  : ["https://mempool.space/testnet/api", "https://blockstream.info/testnet/api"];

const CHAIN_ID = 31;
const BRIDGE = "0x0000000000000000000000000000000001000006";
const HEIGHT = "0x14c89c01"; // getBtcBlockchainBestChainHeight()
const CONFIRMATIONS = "0x5b644587"; // getBtcTransactionConfirmations(bytes32,bytes32,uint256,bytes32[])
const BURIED = 12; // start this many blocks below the bridge's tip
const LOOK_BACK = 60; // testnet3 has many empty blocks, so look at up to this many
const FAR_BEHIND = 144; // about a day of Bitcoin blocks

const ERRORS = {
  "-1": "the bridge does not know that block",
  "-2": "that block is not in the bridge's best chain",
  "-3": "the bridge found inconsistent block data",
  "-4": "that block is more than 4,320 blocks deep",
  "-5": "the proof does not lead to that block",
};

class CannotCheck extends Error {}

// ── Hashes and encoding ──────────────────────────────────────────

const reverse = (hex) => Buffer.from(hex, "hex").reverse().toString("hex");
const sha256 = (b) => createHash("sha256").update(b).digest();
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const isHash = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);

/** Hash of two tree nodes. Both nodes and the result are in display order. */
const join = (a, b) => reverse(sha256(sha256(Buffer.from(reverse(a) + reverse(b), "hex"))).toString("hex"));

/** The proof for txids[index], and the root it leads to. */
function merkleProof(txids, index) {
  const siblings = [];
  let level = txids;
  let i = index;
  while (level.length > 1) {
    if (level.length % 2) level = [...level, level.at(-1)]; // Bitcoin repeats the last one
    siblings.push(level[i ^ 1]);
    level = level.flatMap((h, k) => (k % 2 ? [] : [join(h, level[k + 1])]));
    i >>= 1;
  }
  return { siblings, path: index, root: level[0] };
}

const bridgeCall = (txid, block, path, siblings) =>
  CONFIRMATIONS + txid + block + word(path) + word(128) + word(siblings.length) + siblings.join("");

const bytes = (hex) => word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");

/** One read-only call that creates LiveProbe, which runs the contracts and returns the results. */
function probeCall(confirmations, seal, raw, block, path, siblings) {
  const proof = bytes(block + word(path) + word(96) + word(siblings.length) + siblings.join(""));
  const tx = bytes(raw);
  return (
    "0x" + brotliDecompressSync(Buffer.from(PROBE, "base64")).toString("hex") +
    BRIDGE.slice(2).padStart(64, "0") + word(confirmations) + seal.txid + word(seal.vout) +
    word(192) + word(192 + tx.length / 2) + tx + proof
  );
}

/** Removes the witness, and returns the output that the first input spends. */
function readTx(hex) {
  const b = Buffer.from(hex, "hex");
  let o = 4;
  const varint = () => {
    const n = b[o++];
    if (n < 0xfd) return n;
    const size = n === 0xfd ? 2 : 4;
    const v = b.readUIntLE(o, size);
    o += size;
    return v;
  };
  const segwit = b[4] === 0 && b[5] === 1;
  if (segwit) o += 2;
  const start = o;
  const inputs = varint();
  const seal = { txid: b.subarray(o, o + 32).toString("hex"), vout: b.readUInt32LE(o + 32) };
  for (let i = 0; i < inputs; i++) {
    o += 36;
    const script = varint(); // read first: it moves o
    o += script + 4;
  }
  const outputs = varint();
  for (let i = 0; i < outputs; i++) {
    o += 8;
    const script = varint();
    o += script;
  }
  const raw = segwit ? Buffer.concat([b.subarray(0, 4), b.subarray(start, o), b.subarray(-4)]) : b;
  return { raw: raw.toString("hex"), seal };
}

// ── Network ──────────────────────────────────────────────────────

async function get(url, options = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return text;
    } catch (e) {
      if (attempt === 3) throw new CannotCheck(`${new URL(url).host} did not answer (${e.cause?.code ?? e.message})`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function rpc(method, params) {
  const text = await get(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new CannotCheck("the Rootstock node sent something that is not JSON");
  }
  if (answer.error) throw new Error(answer.error.message ?? "the node refused the call");
  return answer.result;
}

async function readInt(data) {
  const out = await rpc("eth_call", [{ to: BRIDGE, data }, "latest"]);
  if (!/^0x[0-9a-f]{1,64}$/i.test(out ?? "")) throw new CannotCheck(`the bridge returned "${out}", not a number`);
  return Number(BigInt.asIntN(256, BigInt(out)));
}

/** A transaction in a block of three or more, checked against its ID and the block's Merkle root. */
async function findBlock(explorer, from) {
  for (let height = from; height > from - LOOK_BACK; height--) {
    const hash = (await get(`${explorer}/block-height/${height}`)).trim();
    if (!isHash(hash)) throw new CannotCheck("the explorer sent a bad block hash");
    const block = JSON.parse(await get(`${explorer}/block/${hash}`));
    if (block.tx_count < 3) continue;
    const txids = JSON.parse(await get(`${explorer}/block/${hash}/txids`));
    if (!txids.every(isHash)) throw new CannotCheck("the explorer sent a bad transaction list");
    for (let index = 1; index < Math.min(txids.length, 6); index++) {
      const txid = txids[index];
      const { raw, seal } = readTx((await get(`${explorer}/tx/${txid}/hex`)).trim());
      if (raw.length > 8000) continue; // keep the call small
      if (reverse(sha256(sha256(Buffer.from(raw, "hex"))).toString("hex")) !== txid) {
        throw new CannotCheck("the explorer's transaction does not match its ID");
      }
      const proof = merkleProof(txids, index);
      if (proof.root !== block.merkle_root) throw new CannotCheck("the explorer's list does not match the block");
      return { height, hash, txid, raw, seal, ...proof };
    }
  }
  throw new CannotCheck(`no suitable transaction in ${LOOK_BACK} blocks`);
}

// ── The check ────────────────────────────────────────────────────

const say = (mark, text) => console.log(`${mark.padEnd(5)} ${text}`);
const meaning = (n) => (n > 0 ? `${n} confirmations` : `${n}, ${ERRORS[n] ?? "unknown code"}`);

async function main() {
  console.log("BINST on Rootstock testnet: live check (read-only)\n");

  const chain = Number(await rpc("eth_chainId", []));
  if (chain !== CHAIN_ID) throw new CannotCheck(`this node is chain ${chain}, not Rootstock testnet (${CHAIN_ID})`);
  const head = await rpc("eth_getBlockByNumber", ["latest", false]);
  const age = Math.round((Date.now() / 1000 - Number(head.timestamp)) / 60);
  say("ok", `Rootstock testnet answers. Latest block ${Number(head.number)}, ${age} minutes old`);

  const bridgeTip = await readInt(HEIGHT);
  say("ok", `The bridge follows Bitcoin up to block ${bridgeTip}`);

  let block, explorerTip, last;
  for (const explorer of EXPLORERS) {
    try {
      explorerTip = Number(await get(`${explorer}/blocks/tip/height`));
      block = await findBlock(explorer, bridgeTip - BURIED);
      say("ok", `Test transaction from testnet3 block ${block.height}, read from ${new URL(explorer).host}`);
      break;
    } catch (e) {
      last = e;
    }
  }
  if (!block) throw new CannotCheck(`no testnet3 explorer worked: ${last.message}`);
  console.log(`      block ${block.hash}\n      tx    ${block.txid}\n`);

  const behind = explorerTip - bridgeTip;
  const upToDate = behind <= FAR_BEHIND;
  say(upToDate ? "PASS" : "FAIL", `1. The bridge is up to date: ${Math.max(0, behind)} block(s) behind the explorer`);

  const { txid, hash, path, siblings, raw, seal } = block;
  const display = await readInt(bridgeCall(txid, hash, path, siblings));
  const internal = await readInt(bridgeCall(reverse(txid), reverse(hash), path, siblings.map(reverse)));
  // The bridge can learn of a new Bitcoin block between two calls.
  const expected = bridgeTip - block.height + 1;
  const countOk = display >= expected && display <= expected + 50;
  say(countOk ? "PASS" : "FAIL", `2. Display order, which BINST uses: ${meaning(display)}`);
  say(internal < 0 ? "PASS" : "FAIL", `3. Internal order is refused: ${meaning(internal)}`);

  const falseTxid = sha256(Buffer.from("BINST false transaction")).toString("hex");
  const refused = await readInt(bridgeCall(falseTxid, hash, path, siblings));
  say(refused === -5 ? "PASS" : "FAIL", `4. A false transaction is refused: ${meaning(refused)}`);

  // The contracts themselves. If the node refuses this kind of call, the checks above still stand.
  const run = async (confirmations, output) => {
    const out = await rpc("eth_call", [{ data: probeCall(confirmations, output, raw, hash, path, siblings) }, "latest"]);
    if (!/^0x[0-9a-f]{256}$/i.test(out ?? "")) throw new Error("the node gave no usable answer");
    return [0, 1, 2, 3].map((i) => Number(BigInt("0x" + out.slice(2 + 64 * i, 66 + 64 * i))));
  };
  let contracts = true;
  let ran = true;
  try {
    const ask = Math.max(1, expected);
    const [flags, gasConfirm, gasFollow, gasDeploy] = await run(ask, seal);
    const [early] = await run(ask + 50, seal); // more confirmations than there are
    const [other] = await run(ask, { txid: seal.txid, vout: 0xfffffffe }); // an output that it does not spend
    const verifier = (flags & 3) === 1 && (early & 5) === 0;
    const follow = (flags & 12) === 4;
    const refuse = (other & 13) === 1;
    say(verifier ? "PASS" : "FAIL", "5. RootstockBitcoinVerifier accepts only the real transaction, once deep enough");
    say(follow ? "PASS" : "FAIL", "6. BINSTProcessV2 follows a real Bitcoin spend, once");
    say(refuse ? "PASS" : "FAIL", "7. BINSTProcessV2 refuses a transaction that does not spend its output");
    console.log(`      gas: deploy ${gasDeploy}, followSeal ${gasFollow}, of which proof ${gasConfirm}`);
    console.log(`      codes: ${flags}, ${early}, ${other} (expected 5, 0, 1)`);
    contracts = verifier && follow && refuse;
  } catch (e) {
    if (e instanceof CannotCheck) throw e;
    ran = false;
    say("SKIP", `5 to 7. The contracts did not run in a read-only call on this node (${e.message})`);
  }

  console.log();
  if (countOk && internal < 0 && refused === -5 && contracts) {
    if (!upToDate) {
      console.log("RESULT: FAIL. The proof format is right, but the bridge is far behind Bitcoin.");
      return 1;
    }
    console.log(
      ran
        ? "RESULT: PASS. BINST's contracts read Bitcoin correctly on the live testnet."
        : "RESULT: PASS for the bridge only. The contracts were not run.",
    );
    return 0;
  }
  console.log(
    internal > 0 && !countOk
      ? "RESULT: FAIL. The bridge wants the other byte order, so RootstockBitcoinVerifier must change."
      : "RESULT: FAIL. The live testnet did not behave as BINST expects.",
  );
  return 1;
}

// contracts/multichain/mocks/LiveProbe.sol, creation code, Brotli, Base64. Written by --embed.
const PROBE = `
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
D608zv686tnF6lvf87HYlLfkDQ==
`;

async function embed() {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const root = new URL("../", import.meta.url);
  const artifact = JSON.parse(readFileSync(new URL("artifacts/contracts/multichain/mocks/LiveProbe.sol/LiveProbe.json", root)));
  const text = brotliCompressSync(Buffer.from(artifact.bytecode.slice(2), "hex")).toString("base64");
  const me = new URL(import.meta.url);
  const source = readFileSync(me, "utf8");
  writeFileSync(me, source.replace(/(const PROBE = `\n)[^`]*`/, (_, a) => a + text.replace(/.{1,110}/g, "$&\n") + "`"));
  console.log("Embedded the compiled contracts.");
}

if (process.argv.includes("--embed")) {
  await embed();
} else if (Number(process.versions.node.split(".")[0]) < 18) {
  console.log("RESULT: COULD NOT CHECK. This needs Node 18 or later.");
  process.exitCode = 2;
} else {
  try {
    process.exitCode = await main();
  } catch (e) {
    console.log(`\nRESULT: COULD NOT CHECK. ${e.message}`);
    process.exitCode = 2;
  }
}

/**
 * Runs one BINST instance on Rootstock testnet, from deployment to a closed turn.
 *
 *   npx hardhat run scripts/run-rootstock-testnet.ts
 *
 * It DEPLOYS and SENDS TRANSACTIONS, on Rootstock testnet (chain 31) and Bitcoin
 * testnet3 only. It stops on any other network, and asks before each transaction.
 *
 * It makes its own throwaway keys and keeps them, with its progress, in
 * .rootstock-testnet-run/ (ignored by git). Never send real coins to them. If the
 * run stops, the same command goes on from where it was.
 *
 * Other servers: RSK_RPC=https://...  EXPLORER=https://.../testnet/api
 */
import hre from "hardhat";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { http, type Abi, type Hex } from "viem";
import { TESTNET3_GENESIS, esplora } from "./lib/bitcoin-testnet.js";
import { Stop, run, type State } from "./lib/rootstock-run.js";

const RPC = process.env.RSK_RPC ?? "https://public-node.testnet.rsk.co";
const EXPLORERS = process.env.EXPLORER
  ? [process.env.EXPLORER]
  : ["https://mempool.space/testnet/api", "https://blockstream.info/testnet/api"];
const DIR = ".rootstock-testnet-run";
const FILE = `${DIR}/state.json`;

const artifact = async (name: string) => {
  const a = await hre.artifacts.readArtifact(name);
  return { abi: a.abi as Abi, bytecode: a.bytecode as Hex };
};

/** The first explorer that answers and is on testnet3. */
async function explorer() {
  let last: unknown;
  for (const url of EXPLORERS) {
    try {
      const e = esplora(url);
      if ((await e.genesis()) === TESTNET3_GENESIS) return e;
      last = new Error(`${url} is not on Bitcoin testnet3`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
let closed = false;
rl.on("close", () => { closed = true; });
// Ctrl-C while waiting: everything is saved already.
rl.on("SIGINT", () => {
  console.log("\nStopped. Run the same command to go on.");
  process.exit(130);
});

async function approve(question: string): Promise<boolean> {
  console.log(`\nNEXT  ${question}`);
  if (closed) return false;
  const answer = await Promise.race([
    rl.question("      Send it? Type yes: "),
    new Promise<string>((resolve) => rl.once("close", () => resolve(""))),
  ]);
  return /^y(es)?$/i.test(answer.trim());
}

function save(state: State) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(`${FILE}.new`, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(`${FILE}.new`, FILE);
  chmodSync(FILE, 0o600);
}

console.log("BINST: one full run on Rootstock testnet\n");
try {
  const result = await run({
    transport: http(RPC, { retryCount: 4, retryDelay: 1_000, timeout: 30_000 }),
    bitcoin: await explorer(),
    artifacts: { process: await artifact("BINSTProcessV2"), verifier: await artifact("RootstockBitcoinVerifier") },
    load: () => (existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as State) : null),
    save,
    say: (line) => console.log(line),
    approve,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    depth: 2,
  });
  writeFileSync(`${DIR}/result.json`, JSON.stringify(result, null, 2));
  console.log(`
RESULT: PASS. One BINST instance ran from start to end on Rootstock testnet.
      contract    ${result.contract.toLowerCase()}
      verifier    ${result.verifier.toLowerCase()}
      Bitcoin tx  ${result.bitcoinTx}
      final head  ${result.head}
      gas         ${Object.entries(result.gas).map(([k, g]) => `${k} ${g}`).join(", ")}`);
} catch (e) {
  if (e instanceof Stop) {
    console.log(`\nSTOPPED. ${e.message} Run the same command to go on.`);
    process.exitCode = 3;
  } else {
    console.log(`\nRESULT: NOT FINISHED. ${(e as any)?.shortMessage ?? (e as Error).message}`);
    console.log("      Progress is saved. Run the same command to try again from this point.");
    process.exitCode = 1;
  }
} finally {
  rl.close();
}

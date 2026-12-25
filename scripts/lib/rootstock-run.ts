/**
 * One full run of BINSTProcessV2 on Rootstock testnet: deploy, registration on
 * Bitcoin testnet3, four signed steps, close. See scripts/run-rootstock-testnet.ts.
 *
 * Every transaction is signed and saved before it is sent, so a run that stops can
 * go on from the same point and never sends a different transaction for one action.
 */
import {
  createPublicClient, defineChain, encodeDeployData, encodeFunctionData, formatEther, keccak256, sha256,
  stringToHex, type Abi, type Hex, type Transport,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TESTNET3, TESTNET3_GENESIS, rootstockProof, spendSeal, testAddress, type Bitcoin, type Output } from "./bitcoin-testnet.js";
import {
  ZERO32, btcNetworkOf, chainRefOf, commitmentScript, flip, fromBody, headAfter, instanceIdOf, registrationDigest,
  startHeadOf, stepIdOf, stepsHashOf, type L2RegistrationBody, type StepDef,
} from "./multichain.js";
import { Key } from "./test-signer.js";

export const CHAIN_ID = 31;
export const BRIDGE = "0x0000000000000000000000000000000001000006";
const CONFIRMATIONS = 10;
const MIN_SATS = 5_000;
const MAX_FEE_RATE = 50; // sat/vB
const MAX_GAS_PRICE = 1_000_000_000n; // 1 gwei; Rootstock testnet asks about 0.06
const GAS_BUDGET = 6_000_000n; // the whole run needs less, see the test
const PAYMENT = 1_000n; // wei, comes back with `withdraw`
const DONE = 1;

export interface State {
  rootstockKey: Hex;
  bitcoinKey: Hex;
  adminSeed: Hex;
  treasurerSeed: Hex;
  seal?: Output;
  /** Signed Rootstock transactions, by action. */
  sent: Record<string, { raw: Hex; hash: Hex }>;
  registration?: { body: L2RegistrationBody; txid: string; raw: Hex; signed: Hex };
  checks: Record<string, string>;
  gas: Record<string, number>;
}

export interface Deps {
  transport: Transport;
  bitcoin: Bitcoin;
  artifacts: { process: { abi: Abi; bytecode: Hex }; verifier: { abi: Abi; bytecode: Hex } };
  load(): State | null;
  save(state: State): void;
  say(line: string): void;
  /** Must return true only on the person's explicit yes. */
  approve(question: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  /** Blocks to wait on top of each Rootstock transaction: the public node is several machines, and some lag. */
  depth: number;
}

export interface Result {
  chain: number; contract: Hex; verifier: Hex; bitcoinTx: string; head: Hex; checks: Record<string, string>; gas: Record<string, number>;
}

/** The run ended on purpose. Nothing is lost: run it again to go on. */
export class Stop extends Error {}

export const newState = (): State => ({
  rootstockKey: generatePrivateKey(), bitcoinKey: generatePrivateKey(),
  adminSeed: generatePrivateKey(), treasurerSeed: generatePrivateKey(), sent: {}, checks: {}, gas: {},
});

export async function run(d: Deps): Promise<Result> {
  const chain = defineChain({
    id: CHAIN_ID, name: "Rootstock testnet", nativeCurrency: { name: "tRBTC", symbol: "tRBTC", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
  const l2 = createPublicClient({ chain, transport: d.transport, pollingInterval: 5_000 });

  // ── The right networks, before anything else ───────────────────
  const id = await l2.getChainId();
  if (id !== CHAIN_ID) throw new Error(`This node is chain ${id}, not Rootstock testnet (${CHAIN_ID})`);
  if ((await d.bitcoin.genesis()) !== TESTNET3_GENESIS) throw new Error("This explorer is not on Bitcoin testnet3");
  const l2Genesis = (await l2.getBlock({ blockNumber: 0n })).hash;

  const s = d.load() ?? newState();
  d.save(s);
  const account = privateKeyToAccount(s.rootstockKey);
  const me = account.address.toLowerCase() as Hex; // Rootstock has its own checksum, so show none
  const btcAddress = testAddress(s.bitcoinKey);
  const admin = new Key(s.adminSeed);
  const treasurer = new Key(s.treasurerSeed);
  const passed = (name: string, text: string) => {
    s.checks[name] = text;
    d.save(s);
    d.say(`PASS  ${text}`);
  };

  // ── Test coins ─────────────────────────────────────────────────
  const gasPrice = async () => {
    const p = ((await l2.getGasPrice()) * 11n) / 10n;
    if (p > MAX_GAS_PRICE) throw new Error(`The gas price is ${p} wei, far above what this testnet normally asks`);
    return p > 0n ? p : 1n;
  };
  if (!s.sent.verifier) {
    const need = (await gasPrice()) * GAS_BUDGET;
    let shown = "";
    for (;;) {
      const balance = await l2.getBalance({ address: me });
      const outputs = await d.bitcoin.outputs(btcAddress);
      const best = outputs.filter((o) => o.confirmed && o.value >= MIN_SATS).sort((a, b) => b.value - a.value)[0];
      if (balance >= need && best) {
        s.seal = { txid: best.txid, vout: best.vout, value: best.value };
        d.save(s);
        break;
      }
      const waiting = outputs.some((o) => !o.confirmed) ? " (a payment is waiting for its first confirmation)" : "";
      const now = [
        "Waiting for test coins:",
        `  Rootstock testnet  ${me}`,
        `      has ${formatEther(balance)} tRBTC, needs ${formatEther(need)}`,
        `  Bitcoin testnet3   ${btcAddress}`,
        `      ${best ? `has ${best.value} satoshis, enough` : `needs one payment of ${MIN_SATS} satoshis or more, from testnet3 and not testnet4${waiting}`}`,
      ].join("\n");
      if (now !== shown) d.say(now);
      shown = now;
      await d.sleep(30_000);
    }
  }
  const seal = s.seal!;

  // ── Rootstock transactions ─────────────────────────────────────
  async function send(name: string, what: string, tx: { to?: Hex; data: Hex; value?: bigint }) {
    if (!s.sent[name]) {
      const price = await gasPrice();
      const gas = ((await l2.estimateGas({ account: me, ...tx })) * 12n) / 10n;
      if (!(await d.approve(`${what}\n      Rootstock testnet, at most ${formatEther(gas * price + (tx.value ?? 0n))} tRBTC`))) {
        throw new Stop("You said no, so nothing was sent.");
      }
      const nonce = await l2.getTransactionCount({ address: me });
      const raw = await account.signTransaction({ type: "legacy", chainId: CHAIN_ID, nonce, gas, gasPrice: price, ...tx });
      s.sent[name] = { raw, hash: keccak256(raw) };
      d.save(s);
    }
    return settle(name);
  }
  /** Waits until a signed transaction is mined, and sends it if the node does not have it. */
  async function settle(name: string) {
    const { raw, hash } = s.sent[name];
    const find = async () => {
      const got = await l2.getTransactionReceipt({ hash }).catch(() => null);
      return got && (await l2.getBlockNumber({ cacheTime: 0 })) >= got.blockNumber + BigInt(d.depth) ? got : null;
    };
    let receipt = await find();
    for (let i = 0; !receipt; i++) {
      // Sending the same signed transaction again is harmless, and covers a node that lost it.
      if (i === 6) d.say(`      waiting for Rootstock: ${name}, ${hash}`);
      if (i % 12 === 0) {
        try {
          await l2.sendRawTransaction({ serializedTransaction: raw });
        } catch (e) {
          const known = await l2.getTransaction({ hash }).catch(() => null);
          if (!known && !(await find()) && i >= 36) throw new Error(`Could not send "${name}": ${short(e)}`);
        }
      }
      await d.sleep(5_000);
      receipt = await find();
    }
    if (receipt.status !== "success") throw new Error(`"${name}" was mined but failed: ${hash}`);
    s.gas[name] = Number(receipt.gasUsed);
    d.save(s);
    return receipt;
  }

  const steps: StepDef[] = [
    { name: "Submit", actionType: "upload", signer: ZERO32 },
    { name: "Pay fee", actionType: "payment", signer: treasurer.pub },
    { name: "Review", actionType: "approval", signer: ZERO32 },
    { name: "Sign off", actionType: "signature", signer: ZERO32 },
  ];
  // No inscription exists in this run: a plain output plays the seal, which is all the contract checks.
  const instance = `${seal.txid}i0`;

  const v = d.artifacts.verifier;
  const verifier = (await send("verifier", "Deploy RootstockBitcoinVerifier", {
    data: encodeDeployData({ abi: v.abi, bytecode: v.bytecode, args: [BRIDGE, BigInt(CONFIRMATIONS)] }),
  })).contractAddress!;
  const { abi, bytecode } = d.artifacts.process;
  const contract = (await send("instance", "Deploy BINSTProcessV2, one instance with four steps", {
    data: encodeDeployData({
      abi, bytecode,
      args: [{
        instanceInscriptionId: instance, templateInscriptionId: instance, sealTxid: flip(`0x${seal.txid}`), sealVout: seal.vout,
        adminKey: admin.pub, l2Genesis, btcNetwork: btcNetworkOf(TESTNET3), verifier, startTurn: 0n, startRegistration: ZERO32,
      }, steps],
    }),
  })).contractAddress!;
  d.say(`      contract ${contract.toLowerCase()}`);

  const read = <T>(functionName: string, args: unknown[] = []) =>
    l2.readContract({ address: contract, abi, functionName, args }) as Promise<T>;
  const call = (functionName: string, args: unknown[], value = 0n) => ({
    to: contract, data: encodeFunctionData({ abi, functionName, args }), value,
  });
  /** A read-only call that the contract must refuse, for the stated reason. */
  async function refused(name: string, text: string, tx: { to: Hex; data: Hex; value: bigint }, reason: string) {
    if (s.checks[name]) return;
    for (let attempt = 1; ; attempt++) {
      try {
        await l2.call({ account: me, ...tx });
        break;
      } catch (e) {
        const all = messages(e);
        if (all.includes(reason) || all.includes(stringToHex(reason).slice(2))) return passed(name, text);
        if (/revert/i.test(all)) throw new Error(`${text}: refused, but not with "${reason}": ${short(e)}`);
        if (attempt === 4) throw e; // the node failed, not the contract
        await d.sleep(2_000);
      }
    }
    throw new Error(`FAIL  ${text}: the contract accepted it`);
  }
  const sigFor = async (key: Key, data: string, value: bigint) =>
    key.sign(await read<Hex>("executeDigest", [DONE, sha256(stringToHex(data)), value]));
  const keyOf = (i: number) => (steps[i].signer === ZERO32 ? admin : treasurer);

  // ── Bitcoin names this contract ────────────────────────────────
  const code = await l2.getCode({ address: contract });
  const instanceId = instanceIdOf(instance);
  const start = startHeadOf(instanceId, stepsHashOf(steps));
  const chainRef = chainRefOf(BigInt(CHAIN_ID), l2Genesis);
  if (!s.registration) {
    await refused("early", "No step runs before Bitcoin names this contract",
      call("executeStep", [DONE, "{}", admin.sign(ZERO32)]), "Not this chain's turn");
    const body: L2RegistrationBody = {
      v: 0, type: "l2_registration", instance, turn: 1, chain: `eip155:${CHAIN_ID}`, l2_genesis: l2Genesis.slice(2),
      bitcoin: TESTNET3, contract: contract.toLowerCase(), code_hash: keccak256(code!).slice(2),
      steps_hash: stepsHashOf(steps).slice(2), from_step: 0, seq: 0, head: start.slice(2),
    };
    const digest = registrationDigest(fromBody(body));
    if ((await read<Hex>("registrationDigest", [fromBody(body)])) !== digest) throw new Error("The contract computes another digest");
    if ((await read<Hex>("head")) !== start) throw new Error("The contract starts from another head");
    const rate = Math.min(Math.max(Math.ceil(await d.bitcoin.feeRate()), 2), MAX_FEE_RATE);
    const script = commitmentScript(digest);
    const { vsize } = await spendSeal(s.bitcoinKey, seal, script, 0);
    const fee = Math.min(rate * (vsize + 1), seal.value - 1_000);
    const tx = await spendSeal(s.bitcoinKey, seal, script, fee);
    if (!(await d.approve(`Register the contract on Bitcoin: spend ${seal.txid}:${seal.vout}\n      Bitcoin testnet3, fee ${fee} satoshis`))) {
      throw new Stop("You said no, so nothing was sent.");
    }
    s.registration = { body, txid: tx.txid, raw: tx.raw, signed: tx.signed };
    d.save(s);
  }
  const reg = s.registration;
  const record = fromBody(reg.body);

  if (!s.sent.follow) {
    let shown = "";
    for (let i = 0; ; i++) {
      const at = await d.bitcoin.status(reg.txid);
      if (!at) {
        // Unknown to the explorer: not sent yet, or dropped. The same signed transaction again is harmless.
        await d.bitcoin.send(reg.signed).catch(async (e) => {
          if (!(await d.bitcoin.status(reg.txid))) throw e;
        });
      }
      let line = `Waiting for Bitcoin: ${reg.txid}\n      not in a block yet`;
      if (at?.block) {
        const proof = rootstockProof(at.block.txids, reg.txid, at.block.hash, at.block.root);
        const ready = await l2.readContract({
          address: verifier, abi: v.abi, functionName: "isConfirmed", args: [flip(`0x${reg.txid}`), proof],
        });
        if (ready) {
          const other = flip(`0x${"ab".repeat(32)}`);
          if (await l2.readContract({ address: verifier, abi: v.abi, functionName: "isConfirmed", args: [other, proof] })) {
            throw new Error("FAIL  The verifier accepted a false transaction");
          }
          passed("proof", "The live bridge confirms the registration, and refuses a false transaction with the same proof");
          await send("follow", "followSeal: show the contract that its Bitcoin output was spent", call("followSeal", [reg.raw, proof]));
          break;
        }
        line = `Waiting for Bitcoin: ${reg.txid}\n      in a block, waiting until the bridge counts ${CONFIRMATIONS} confirmations`;
      }
      if (line !== shown) d.say(line);
      shown = line;
      await d.sleep(60_000);
    }
  }
  await settle("follow");
  if (!s.sent.activate) {
    await refused("record", "A changed record does not start the turn",
      call("activate", [{ ...record, fromStep: 1n }]), "Not the registered record");
  }
  await send("activate", "activate: start turn 1 with the registered record", call("activate", [record]));

  // ── Four steps ─────────────────────────────────────────────────
  let head = start;
  for (let i = 0; i < steps.length; i++) {
    const data = JSON.stringify({ step: steps[i].name, test: true });
    const value = steps[i].actionType === "payment" ? PAYMENT : 0n;
    const name = `step ${i + 1}`;
    if (!s.sent[name]) {
      const wrong = keyOf(i) === admin ? treasurer : admin;
      await refused(`${name} signer`, `Step ${i + 1} refuses the wrong signer`,
        call("executeStep", [DONE, data, await sigFor(wrong, data, value)], value), "Bad signature");
      const sig = await sigFor(keyOf(i), data, value);
      await send(name, `Step ${i + 1} of 4, "${steps[i].name}"${value ? `, with a payment of ${value} wei` : ""}`,
        call("executeStep", [DONE, data, sig], value));
      if (i < steps.length - 1) {
        await refused(`${name} repeat`, `Step ${i + 1} does not run twice`, call("executeStep", [DONE, data, sig], value),
          // The next step may take no payment, which is checked before the signature.
          value ? "Step takes no payment" : "Bad signature");
      }
    } else await settle(name);
    head = headAfter(head, stepIdOf(instanceId, BigInt(i)), DONE, sha256(stringToHex(data)), keyOf(i).pub, value, chainRef, 1n);
  }
  if ((await read<Hex>("head")) !== head) throw new Error("FAIL  The contract's head differs from the one computed here");
  if (!(await read<boolean>("isCompleted"))) throw new Error("FAIL  The process is not completed");
  if (!s.checks.head) passed("head", "All four steps ran once, in order: the final head matches the one computed off-chain");

  // ── Money back, turn closed ────────────────────────────────────
  if (!s.sent.withdraw) {
    const sig = admin.sign(await read<Hex>("withdrawDigest", [me, PAYMENT]));
    await refused("theft", "The payment cannot go to another address with that signature",
      call("withdraw", [BRIDGE, PAYMENT, sig]), "Bad signature");
    await send("withdraw", "withdraw: send the payment back to the test address", call("withdraw", [me, PAYMENT, sig]));
  } else await settle("withdraw");
  if (!s.sent.close) {
    await send("close", "closeTurn: stop the contract, as before a hand-over",
      call("closeTurn", [admin.sign(await read<Hex>("closeDigest"))]));
  } else await settle("close");
  await refused("closed", "Nothing runs after the turn is closed",
    call("executeStep", [DONE, "{}", admin.sign(ZERO32)]), "Not this chain's turn");
  if (await read<boolean>("active")) throw new Error("FAIL  The contract still says it may write");
  if ((await l2.getBalance({ address: contract })) !== 0n) throw new Error("FAIL  Coins are left in the contract");

  return { chain: CHAIN_ID, contract, verifier, bitcoinTx: reg.txid, head, checks: s.checks, gas: s.gas };
}

const short = (e: unknown) => ((e as any)?.shortMessage ?? (e as Error)?.message ?? String(e)).split("\n")[0];
/** Every message and data field in an error and its causes. */
function messages(e: any): string {
  let all = "";
  for (let i = 0; e && i < 10; i++, e = e.cause) {
    all += ` ${e.message ?? ""} ${e.details ?? ""} ${typeof e.data === "string" ? e.data : JSON.stringify(e.data ?? "")}`;
  }
  return all;
}

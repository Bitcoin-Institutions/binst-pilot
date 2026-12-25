/**
 * One instance across two L2s. Two separate simulated chains (Citrea's and
 * Rootstock's chain IDs) read the same toy Bitcoin through mock system contracts.
 */
import hre from "hardhat";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { concatHex, keccak256, sha256, stringToHex, type Hex } from "viem";
import {
  ZERO32, btcNetworkOf, chainRefOf, flip, fromBody, instanceIdOf, registrationDigest, startHeadOf,
  stepIdOf, stepsHashOf, type L2RegistrationBody, type StepDef,
} from "../scripts/lib/multichain.js";
import { Key } from "../scripts/lib/test-signer.js";
import { ToyBitcoin, dsha, makeTx, merkleDepth } from "./helpers/bitcoin.js";

const admin = new Key("admin");
const treasurer = new Key("treasurer");
const stranger = new Key("stranger");

const BITCOIN = "bip122:000000000019d6689c085ae165831e93";
const INSTANCE = `${"ab".repeat(32)}i0`;
const TEMPLATE = `${"cd".repeat(32)}i0`;
const GENESIS_SEAL = { txid: sha256(stringToHex("instance reveal tx")), vout: 1 };
const STEPS: StepDef[] = [
  { name: "Submit", actionType: "upload", signer: ZERO32 },
  { name: "Pay fee", actionType: "payment", signer: treasurer.pub },
  { name: "Review", actionType: "approval", signer: ZERO32 },
  { name: "Sign off", actionType: "signature", signer: ZERO32 },
];
const DONE = 1;
const REJECTED = 2;

type Any = any;
interface Side { name: string; chainId: number; genesis: Hex; conn: Any; pub: Any; mock: Any; p: Any; proof: (tx: Hex) => Hex }

let btc: ToyBitcoin;
let citrea: Side;
let rootstock: Side;

const wait = async (s: Side, hash: Hex) => s.pub.waitForTransactionReceipt({ hash });
const reverts = (fn: () => Promise<unknown>, why: string) =>
  assert.rejects(fn, (e: Error) => {
    assert.match(`${e.message} ${JSON.stringify((e as Any).details ?? "")}`, new RegExp(why));
    return true;
  });

async function side(name: string, network: string, chainId: number): Promise<Side> {
  const conn: Any = await hre.network.connect({ network } as Any);
  const pub = await conn.viem.getPublicClient();
  assert.equal(await pub.getChainId(), chainId);
  const isCitrea = name === "citrea";
  const mock = isCitrea
    ? await conn.viem.deployContract("MockCitreaLightClient", [BigInt(btc.start)])
    : await conn.viem.deployContract("MockRootstockBridge");
  const verifier = isCitrea
    ? await conn.viem.deployContract("CitreaBitcoinVerifier", [mock.address, 5n])
    : await conn.viem.deployContract("RootstockBitcoinVerifier", [mock.address, 6n]);
  const genesis = sha256(stringToHex(`${name} genesis`));
  const p = await conn.viem.deployContract("BINSTProcessV2", [
    {
      instanceInscriptionId: INSTANCE, templateInscriptionId: TEMPLATE,
      sealTxid: GENESIS_SEAL.txid, sealVout: GENESIS_SEAL.vout, adminKey: admin.pub,
      l2Genesis: genesis, btcNetwork: btcNetworkOf(BITCOIN), verifier: verifier.address,
      startTurn: 0n, startRegistration: ZERO32,
    },
    STEPS,
  ]);
  return {
    name, chainId, genesis, conn, pub, mock, p,
    proof: (tx) => (isCitrea ? btc.citreaProof(tx) : btc.rootstockProof(tx)),
  };
}

/** Mine a Bitcoin block and let both L2s see it. */
async function mine(txs: Hex[] = []) {
  const b = btc.mine(txs);
  await wait(citrea, await citrea.mock.write.addBlock([b.hash, BigInt(merkleDepth(b))]));
  await wait(rootstock, await rootstock.mock.write.addBlock([flip(b.hash), flip(b.root)]));
  return b;
}
async function confirm(tx: Hex) {
  await mine([tx]);
  for (let i = 0; i < 5; i++) await mine();
}

async function body(s: Side, over: Partial<L2RegistrationBody> = {}): Promise<L2RegistrationBody> {
  const code: Hex = await s.pub.getCode({ address: s.p.address });
  return {
    v: 0, type: "l2_registration", instance: INSTANCE, turn: 1, chain: `eip155:${s.chainId}`,
    l2_genesis: s.genesis.slice(2), bitcoin: BITCOIN, contract: s.p.address,
    code_hash: keccak256(code).slice(2), steps_hash: stepsHashOf(STEPS).slice(2),
    from_step: 0, seq: 0, head: startHeadOf(instanceIdOf(INSTANCE), stepsHashOf(STEPS)).slice(2), ...over,
  };
}

const follow = async (s: Side, tx: Hex) => wait(s, await s.p.write.followSeal([tx, s.proof(tx)]));
const activate = async (s: Side, b: L2RegistrationBody) => wait(s, await s.p.write.activate([fromBody(b)]));

async function signStep(s: Side, key: Key, status = DONE, data = "{}", value = 0n) {
  return key.sign(await s.p.read.executeDigest([status, sha256(stringToHex(data)), value]));
}
async function run(s: Side, key: Key = admin, status = DONE, data = "{}", value = 0n) {
  const sig = await signStep(s, key, status, data, value);
  await wait(s, await s.p.write.executeStep([status, data, sig], { value }));
  return sig;
}
const close = async (s: Side) => {
  const sig = admin.sign(await s.p.read.closeDigest());
  await wait(s, await s.p.write.closeTurn([sig]));
  return sig;
};
const state = async (s: Side) => ({
  from_step: Number(await s.p.read.nextStep()), seq: Number(await s.p.read.seq()),
  head: ((await s.p.read.head()) as Hex).slice(2),
});

/** Turn 1 on Citrea. */
async function openOnCitrea() {
  const b = await body(citrea);
  const reg = registrationDigest(fromBody(b));
  const tx = makeTx(GENESIS_SEAL, [reg], 1);
  await confirm(tx);
  await follow(citrea, tx);
  await activate(citrea, b);
  return { b, reg, tx };
}
/** Citrea closes, Bitcoin names Rootstock. Does not touch the Rootstock contract. */
async function handToRootstock(one: { reg: Hex; tx: Hex }) {
  const closeSig = await close(citrea);
  const b = await body(rootstock, { turn: 2, prev: one.reg.slice(2), ...(await state(citrea)) });
  const reg = registrationDigest(fromBody(b));
  const tx = makeTx({ txid: dsha(one.tx), vout: 0 }, [reg], 2);
  await confirm(tx);
  return { b, reg, tx, closeSig };
}

describe("BINSTProcessV2 (one instance, several L2s)", function () {
  beforeEach(async function () {
    btc = new ToyBitcoin(900_000);
    citrea = await side("citrea", "simCitrea", 4114);
    rootstock = await side("rootstock", "simRootstock", 30);
  });

  it("builds the same digests off-chain and in the contract", async function () {
    const id = instanceIdOf(INSTANCE);
    assert.equal(await citrea.p.read.instanceId(), id);
    assert.equal(await citrea.p.read.stepsHash(), stepsHashOf(STEPS));
    assert.equal(await citrea.p.read.head(), startHeadOf(id, stepsHashOf(STEPS)));
    assert.equal(await citrea.p.read.chainRef(), chainRefOf(4114n, citrea.genesis));
    assert.notEqual(await rootstock.p.read.chainRef(), await citrea.p.read.chainRef());
    assert.equal(await citrea.p.read.stepId([2n]), stepIdOf(id, 2n));
    assert.equal(await rootstock.p.read.stepId([2n]), stepIdOf(id, 2n), "same step ID on every chain");
    const r = fromBody(await body(citrea));
    assert.equal(await citrea.p.read.registrationDigest([r]), registrationDigest(r));
  });

  it("gives the digest published with the schema example", async function () {
    // Same body as BINST-protocol/schema/examples/l2_registration.json
    const example: L2RegistrationBody = {
      "v": 0,
      "type": "l2_registration",
      "instance": "07658e60f63ffcbb64acdd72dc15f286f43234f7c9dbacc0c2acd180b89aabcbi0",
      "turn": 2,
      "chain": "eip155:30",
      "l2_genesis": "a3bb16386ef8fcc279ff3d928cd92f4895a80f8bcf7c5a37b7907d617f2b09f4",
      "bitcoin": "bip122:000000000019d6689c085ae165831e93",
      "contract": "0x9876543210fedcba9876543210fedcba98765432",
      "code_hash": "f86893759d24c61687dcf6657546a0bd841307bdac3bf8789d3b1cf01f63a5c8",
      "steps_hash": "e3c4650e61b123bd7abd150784cf7c3270faaea7efe18519696668a3cc99244d",
      "from_step": 1,
      "seq": 1,
      "head": "f457907de95b77f1fa8dced5117e30db54f8596b71a4251154f076864abdaa17",
      "prev": "e3d4633c6e5aba9f3c9c798bcbe931a571315e05e88796d710426952e2a91bb5"
    };
    const r = fromBody(example);
    const want = "0xa97987202101a52b55acefb229cca0f8723c4e5d6c9106398b2e49232d7c9c15";
    assert.equal(registrationDigest(r), want);
    assert.equal(await citrea.p.read.registrationDigest([r]), want);
    assert.throws(() => fromBody({ ...example, prev: undefined }), /prev/);
    assert.throws(() => fromBody({ ...example, chain: "starknet:SN_MAIN" }), /Unsupported chain/);
    assert.throws(() => fromBody({ ...example, head: "AB".repeat(32) }), /head/);
  });

  it("nobody writes before Bitcoin names a chain", async function () {
    const sig = await signStep(citrea, admin);
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", sig]), "Not this chain's turn");
    await reverts(async () => citrea.p.write.activate([fromBody(await body(citrea))]), "No registration waiting");
  });

  it("runs every step once, in order, across Citrea, Rootstock and Citrea again", async function () {
    const one = await openOnCitrea();
    await run(citrea); // step 0
    const two = await handToRootstock(one);

    await follow(rootstock, one.tx); // the seal moved twice, so Rootstock follows both
    await follow(rootstock, two.tx);
    await activate(rootstock, two.b);
    await run(rootstock, treasurer, DONE, "paid", 1000n); // step 1
    await run(rootstock); // step 2
    await close(rootstock);

    const b3 = await body(citrea, { turn: 3, prev: two.reg.slice(2), ...(await state(rootstock)) });
    const tx3 = makeTx({ txid: dsha(two.tx), vout: 0 }, [registrationDigest(fromBody(b3))], 3);
    await confirm(tx3);
    await follow(citrea, two.tx);
    await follow(citrea, tx3);
    await activate(citrea, b3);
    await run(citrea); // step 3

    assert.equal(await citrea.p.read.isCompleted(), true);
    const ran = async (s: Side) =>
      Promise.all([0n, 1n, 2n, 3n].map(async (i) => Number((await s.p.read.stepStates([i]))[0])));
    assert.deepEqual(await ran(citrea), [DONE, 0, 0, DONE]);
    assert.deepEqual(await ran(rootstock), [0, DONE, DONE, 0]);
    const sig = admin.sign(ZERO32);
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", sig]), "Process already completed");
  });

  it("refuses a repeated step, a stranger and another step's signer", async function () {
    await openOnCitrea();
    const used = await run(citrea);
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", used]), "Bad signature");
    await reverts(async () => run(citrea, stranger), "Bad signature");
    await reverts(async () => run(citrea, admin), "Bad signature"); // step 1 names the treasurer
    await run(citrea, treasurer);
  });

  it("refuses changed evidence, status or amount", async function () {
    await openOnCitrea();
    const sig = await signStep(citrea, admin, DONE, "a");
    await reverts(() => citrea.p.write.executeStep([DONE, "b", sig]), "Bad signature");
    await reverts(() => citrea.p.write.executeStep([REJECTED, "a", sig]), "Bad signature");
    await reverts(() => citrea.p.write.executeStep([DONE, "a", sig], { value: 1n }), "Step takes no payment");
    await citrea.p.write.executeStep([DONE, "a", sig]);
    const pay = await signStep(citrea, treasurer, DONE, "p", 5n);
    await reverts(() => citrea.p.write.executeStep([DONE, "p", pay], { value: 4n }), "Bad signature");
  });

  it("records a rejection and leaves the step open", async function () {
    await openOnCitrea();
    const h0 = await citrea.p.read.head();
    const no = await run(citrea, admin, REJECTED, "missing page");
    assert.equal(await citrea.p.read.nextStep(), 0n);
    assert.equal(await citrea.p.read.seq(), 1n);
    assert.notEqual(await citrea.p.read.head(), h0);
    await reverts(() => citrea.p.write.executeStep([REJECTED, "missing page", no]), "Bad signature");
    await run(citrea);
    assert.equal(await citrea.p.read.nextStep(), 1n);
  });

  it("refuses the wrong chain, even when both contracts have the same address", async function () {
    assert.equal(citrea.p.address, rootstock.p.address, "same deployer and nonce on both chains");
    const b = await body(citrea);
    const tx = makeTx(GENESIS_SEAL, [registrationDigest(fromBody(b))], 1);
    await confirm(tx);
    await follow(rootstock, tx);
    await reverts(() => rootstock.p.write.activate([fromBody(b)]), "Other chain");
    await reverts(
      () => rootstock.p.write.activate([{ ...fromBody(b), chainRef: chainRefOf(30n, rootstock.genesis) }]),
      "Not the registered record",
    );
  });

  it("refuses a repeated hand-over", async function () {
    const one = await openOnCitrea();
    await reverts(() => activate(citrea, one.b), "No registration waiting");
    await reverts(() => follow(citrea, one.tx), "Does not spend the seal");
    await close(citrea);
    await reverts(() => activate(citrea, one.b), "No registration waiting");
  });

  it("refuses a record that skips back, forks the history or breaks the chain of records", async function () {
    const one = await openOnCitrea();
    await run(citrea);
    await close(citrea);
    const good = { turn: 2, prev: one.reg.slice(2), ...(await state(citrea)) };
    const cases: [Partial<L2RegistrationBody>, string][] = [
      [{ ...good, from_step: 0, seq: 0, head: one.b.head }, "Would repeat steps"],
      [{ ...good, head: "11".repeat(32) }, "Different history"],
      [{ ...good, prev: "22".repeat(32) }, "Broken registration chain"],
      [{ ...good, turn: 3 }, "Wrong turn"],
      [{ ...good, steps_hash: "33".repeat(32) }, "Other steps"],
      [{ ...good, code_hash: "44".repeat(32) }, "Other code"],
      [{ ...good, bitcoin: "bip122:00000000da84f2bafbbc53dee25a72ae" }, "Other Bitcoin network"],
      [{ ...good, contract: `0x${"55".repeat(20)}` }, "Other contract"],
      [{ ...good, instance: `${"66".repeat(32)}i0` }, "Other instance"],
    ];
    const snap = await citrea.conn.networkHelpers.takeSnapshot();
    const [btc0, rsk] = [btc.blocks.length, await rootstock.conn.networkHelpers.takeSnapshot()];
    for (const [over, why] of cases) {
      const b = await body(citrea, over);
      const tx = makeTx({ txid: dsha(one.tx), vout: 0 }, [registrationDigest(fromBody(b))], 2);
      await confirm(tx);
      await follow(citrea, tx);
      await reverts(() => activate(citrea, b), why);
      await snap.restore();
      await rsk.restore();
      btc.blocks.length = btc0;
    }
  });

  it("needs enough Bitcoin confirmations and a real proof", async function () {
    const b = await body(citrea);
    const tx = makeTx(GENESIS_SEAL, [registrationDigest(fromBody(b))], 1);
    await mine([tx]);
    for (let i = 0; i < 4; i++) await mine();
    await reverts(() => follow(citrea, tx), "Not confirmed on Bitcoin");
    await reverts(() => follow(rootstock, tx), "Not confirmed on Bitcoin");
    const other = makeTx(GENESIS_SEAL, [], 9);
    await reverts(() => citrea.p.write.followSeal([other, btc.citreaProof(tx)]), "Not confirmed on Bitcoin");
    await reverts(() => rootstock.p.write.followSeal([other, btc.rootstockProof(tx)]), "Not confirmed on Bitcoin");
    await mine();
    await follow(citrea, tx);
    await follow(rootstock, tx);
  });

  it("refuses malformed or unrelated Bitcoin transactions", async function () {
    const reg = registrationDigest(fromBody(await body(citrea)));
    const send = (tx: Hex) => citrea.p.write.followSeal([tx, "0x"]);
    const ok = makeTx(GENESIS_SEAL, [reg], 1);
    await reverts(() => send(makeTx({ txid: GENESIS_SEAL.txid, vout: 0 }, [reg])), "Does not spend the seal");
    await reverts(() => send(makeTx({ txid: sha256("0x99"), vout: 1 }, [reg])), "Does not spend the seal");
    await reverts(() => send(makeTx(GENESIS_SEAL, [reg, reg])), "two registrations");
    await reverts(() => send(concatHex([ok, "0x00"])), "trailing bytes");
    await reverts(() => send(ok.slice(0, -8) as Hex), "trailing bytes|truncated");
    await reverts(() => send(ok.slice(0, 200) as Hex), "tx truncated");
    await reverts(() => send(`0x${"00".repeat(64)}`), "tx too short");
    await reverts(() => send(`0x0200000000010${"1".repeat(200)}` as Hex), "witness form|varint|truncated");
  });

  it("reads a real Bitcoin transaction (block 170, the first payment)", async function () {
    const raw: Hex =
      "0x0100000001c997a5e56e104102fa209c6a852dd90660a20b2d9c352423edce25857fcd3704000000004847304402204e45e16932b8af514961a1d3a1a25fdf3f4f7732e9d624c6c61548ab5fb8cd410220181522ec8eca07de4860a4acdd12909d831cc56cbbac4622082221a8768d1d0901ffffffff0200ca9a3b00000000434104ae1a62fe09c5f51b13905f07f06b99a2f7159b2225f374cd378d71302fa28414e7aab37397f554a7df5f142c21c1b7303b8a0626f1baded5c72a704f7e6cd84cac00286bee0000000043410411db93e1dcdb8a016b49840f8c53bc1eb68a382e97b1482ecad7b148a6909a5cb2e0eaddfb84ccf9744464f82e160bfa9b8b64f9d4c03f999b8643f656b412a3ac00000000";
    assert.equal(flip(dsha(raw)), "0xf4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16");
    const p = await citrea.conn.viem.deployContract("BINSTProcessV2", [
      {
        instanceInscriptionId: INSTANCE, templateInscriptionId: TEMPLATE,
        sealTxid: flip("0x0437cd7f8525ceed2324359c2d0ba26006d92d856a9c20fa0241106ee5a597c9"), sealVout: 0,
        adminKey: admin.pub, l2Genesis: citrea.genesis, btcNetwork: btcNetworkOf(BITCOIN),
        verifier: await citrea.p.read.verifier(), startTurn: 0n, startRegistration: ZERO32,
      },
      STEPS,
    ]);
    const b = btc.mine([raw]);
    await citrea.mock.write.addBlock([b.hash, BigInt(merkleDepth(b))]);
    for (let i = 0; i < 5; i++) await mine();
    await p.write.followSeal([raw, btc.citreaProof(raw)]);
    assert.equal(await p.read.sealTxid(), dsha(raw));
    assert.equal(await p.read.turn(), 0n, "an ordinary payment is not a registration");
  });

  it("a move without a registration stops the writer", async function () {
    const one = await openOnCitrea();
    const move = makeTx({ txid: dsha(one.tx), vout: 0 }, [], 7);
    await confirm(move);
    await follow(citrea, move);
    assert.equal(await citrea.p.read.active(), false);
    assert.equal(await citrea.p.read.turn(), 1n);
    await reverts(() => activate(citrea, one.b), "No registration waiting");
  });

  it("source rollback: the other chain's step cannot run again on the old one", async function () {
    const one = await openOnCitrea();
    const s0 = await run(citrea); // step 0
    const beforeStep1 = await citrea.conn.networkHelpers.takeSnapshot();
    const s1 = await run(citrea, treasurer, DONE, "paid"); // step 1
    const head2 = await citrea.p.read.head();
    const two = await handToRootstock(one);
    await follow(rootstock, one.tx);
    await follow(rootstock, two.tx);
    await activate(rootstock, two.b);
    const s2 = await run(rootstock); // step 2 runs on Rootstock

    // Citrea loses step 1 and the closing. It believes it still holds turn 1.
    await beforeStep1.restore();
    assert.equal(await citrea.p.read.active(), true);
    assert.equal(await citrea.p.read.nextStep(), 1n);

    // Rootstock's signature is useless here, and so is any old one out of place.
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", s2]), "Bad signature");
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", s0]), "Bad signature");

    // Replaying Citrea's own signature only rebuilds the same history, and the
    // same closing signature closes it again.
    await citrea.p.write.executeStep([DONE, "paid", s1]);
    assert.equal(await citrea.p.read.head(), head2);
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", s2]), "Bad signature");
    await citrea.p.write.closeTurn([two.closeSig]);
    assert.equal(await citrea.p.read.active(), false);
  });

  it("source rollback: a signature made on a lost history is refused", async function () {
    await openOnCitrea();
    const start = await citrea.conn.networkHelpers.takeSnapshot();
    await run(citrea, admin, DONE, "version A");
    const onA = await signStep(citrea, treasurer);
    await start.restore();
    await run(citrea, admin, DONE, "version B"); // same step and position, other content
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", onA]), "Bad signature");
  });

  it("source rollback: anyone can stop the old chain with the Bitcoin proof", async function () {
    const one = await openOnCitrea();
    const open = await citrea.conn.networkHelpers.takeSnapshot();
    const two = await handToRootstock(one);
    await open.restore(); // Citrea forgets the closing AND the Bitcoin blocks it had seen
    for (const b of btc.blocks.slice(6)) await citrea.mock.write.addBlock([b.hash, BigInt(merkleDepth(b))]);
    assert.equal(await citrea.p.read.active(), true);
    await follow(citrea, two.tx);
    assert.equal(await citrea.p.read.active(), false);
    const sig = await signStep(citrea, admin);
    await reverts(() => citrea.p.write.executeStep([DONE, "{}", sig]), "Not this chain's turn");
  });

  it("KNOWN LIMIT: a signer who keeps signing for a finished turn can run a step twice", async function () {
    // The old chain cannot see the spend until someone proves it. This test
    // documents the gap; the signing rule in MULTICHAIN.md is what closes it.
    const one = await openOnCitrea();
    const open = await citrea.conn.networkHelpers.takeSnapshot();
    const two = await handToRootstock(one);
    await follow(rootstock, one.tx);
    await follow(rootstock, two.tx);
    await activate(rootstock, two.b);
    await run(rootstock);
    await open.restore();
    await run(citrea); // fresh signature for turn 1, before followSeal
    assert.equal(await citrea.p.read.nextStep(), 1n);
    assert.equal(await rootstock.p.read.nextStep(), 1n);
    assert.notEqual(await citrea.p.read.head(), await rootstock.p.read.head(), "readers can see the fork");
  });

  it("a mirror follows signed heads only, and never writes", async function () {
    const one = await openOnCitrea();
    await run(citrea);
    const s = await state(citrea);
    const args = [1n, BigInt(s.from_step), BigInt(s.seq), `0x${s.head}`] as const;
    const sync = async (key: Key, at: Side, a: readonly unknown[] = args) =>
      at.p.write.syncHead([...a, key.sign(await rootstock.p.read.syncDigest(a as Any))]);
    await reverts(() => sync(stranger, rootstock), "Bad signature");
    await sync(admin, rootstock);
    assert.deepEqual(await state(rootstock), s);
    await reverts(() => sync(admin, rootstock), "Old or invalid head");
    await reverts(() => sync(admin, citrea), "This chain is writing");
    await reverts(() => sync(admin, rootstock, [1n, 9n, 9n, ZERO32]), "Old or invalid head");
    await follow(rootstock, one.tx);
    await reverts(() => sync(admin, rootstock, [0n, 2n, 2n, ZERO32]), "Old turn");
    const sig = await signStep(rootstock, admin);
    await reverts(() => rootstock.p.write.executeStep([DONE, "{}", sig]), "Not this chain's turn");
  });

  it("a mirror told another history refuses the hand-over", async function () {
    const one = await openOnCitrea();
    await run(citrea);
    const lie = [1n, 1n, 1n, sha256("0x1e")] as const;
    await rootstock.p.write.syncHead([...lie, admin.sign(await rootstock.p.read.syncDigest(lie))]);
    const two = await handToRootstock(one);
    await follow(rootstock, one.tx);
    await follow(rootstock, two.tx);
    await reverts(() => activate(rootstock, two.b), "Different history");
  });

  it("a copy added later joins at the current seal", async function () {
    const one = await openOnCitrea();
    await run(citrea);
    await close(citrea);
    const config = {
      instanceInscriptionId: INSTANCE, templateInscriptionId: TEMPLATE, sealTxid: dsha(one.tx), sealVout: 0,
      adminKey: admin.pub, l2Genesis: rootstock.genesis, btcNetwork: btcNetworkOf(BITCOIN),
      verifier: await rootstock.p.read.verifier(), startTurn: 1n, startRegistration: one.reg,
    };
    await reverts(
      () => rootstock.conn.viem.deployContract("BINSTProcessV2", [{ ...config, startTurn: 0n }, STEPS]),
      "Turn and registration go together",
    );
    const late: Side = { ...rootstock, p: await rootstock.conn.viem.deployContract("BINSTProcessV2", [config, STEPS]) };
    const b = await body(late, { turn: 2, prev: one.reg.slice(2), ...(await state(citrea)) });
    const tx = makeTx({ txid: dsha(one.tx), vout: 0 }, [registrationDigest(fromBody(b))], 2);
    await confirm(tx);
    await follow(late, tx);
    await activate(late, b);
    await run(late, treasurer);
    assert.equal(await late.p.read.nextStep(), 2n);
  });

  it("pays out only with the admin's signature, once each", async function () {
    await openOnCitrea();
    await run(citrea);
    await run(citrea, treasurer, DONE, "fee", 1000n);
    assert.equal(await citrea.pub.getBalance({ address: citrea.p.address }), 1000n);
    const to: Hex = `0x${"77".repeat(20)}`;
    const m = await citrea.p.read.withdrawDigest([to, 600n]);
    await reverts(() => citrea.p.write.withdraw([to, 600n, treasurer.sign(m)]), "Bad signature");
    await reverts(() => citrea.p.write.withdraw([to, 601n, admin.sign(m)]), "Bad signature");
    await citrea.p.write.withdraw([to, 600n, admin.sign(m)]);
    assert.equal(await citrea.pub.getBalance({ address: to }), 600n);
    await reverts(() => citrea.p.write.withdraw([to, 600n, admin.sign(m)]), "Bad signature");
  });

  it("the factory deploys a working copy", async function () {
    const f = await citrea.conn.viem.deployContract("BINSTProcessV2Factory");
    const c = {
      instanceInscriptionId: INSTANCE, templateInscriptionId: TEMPLATE, sealTxid: GENESIS_SEAL.txid,
      sealVout: 1, adminKey: admin.pub, l2Genesis: citrea.genesis, btcNetwork: btcNetworkOf(BITCOIN),
      verifier: await citrea.p.read.verifier(), startTurn: 0n, startRegistration: ZERO32,
    };
    const { result } = await f.simulate.createInstance([c, STEPS]);
    await wait(citrea, await f.write.createInstance([c, STEPS]));
    const p = await citrea.conn.viem.getContractAt("BINSTProcessV2", result);
    assert.equal(await p.read.instanceId(), instanceIdOf(INSTANCE));
    await reverts(() => f.write.createInstance([{ ...c, verifier: `0x${"88".repeat(20)}` }, STEPS]), "Verifier is not a contract");
  });
});

/**
 * Off-chain half of BINSTProcessV2: builds the same digests as the contract, the
 * `l2_registration` inscription body, and the OP_RETURN that commits to it.
 *
 * Nothing here signs, broadcasts or talks to a network.
 */
import { encodeAbiParameters, hexToBytes, sha256, stringToHex, type Hex } from "viem";

const tag = (name: string): Hex => sha256(stringToHex(name));
const digest = (types: readonly string[], values: readonly unknown[]): Hex =>
  sha256(encodeAbiParameters(types.map((type) => ({ type })), values as unknown[]));

/** Reverse 32 bytes: explorers show txids reversed, contracts use the raw hash. */
export const flip = (h: Hex): Hex => `0x${h.slice(2).match(/../g)!.reverse().join("")}`;

export interface StepDef {
  name: string;
  actionType: string;
  signer: Hex; // x-only key, or 32 zero bytes for the admin key
}

export interface Registration {
  instanceId: Hex;
  turn: bigint;
  chainRef: Hex;
  btcNetwork: Hex;
  contractId: Hex;
  codeHash: Hex;
  stepsHash: Hex;
  fromStep: bigint;
  seq: bigint;
  head: Hex;
  prev: Hex;
}

/** JSON body of the `l2_registration` inscription (see BINST-protocol/schema). */
export interface L2RegistrationBody {
  v: 0;
  type: "l2_registration";
  instance: string; // "<txid>i<n>"
  turn: number;
  chain: string; // CAIP-2, e.g. "eip155:30"
  l2_genesis: string; // 64 hex
  bitcoin: string; // CAIP-2, e.g. "bip122:000000000019d6689c085ae165831e93"
  signet_challenge?: string; // hex, signets only: they share one genesis block
  contract: string; // 0x + 40 hex
  code_hash: string; // 64 hex
  steps_hash: string; // 64 hex
  from_step: number;
  seq: number;
  head: string; // 64 hex
  prev?: string; // digest of the previous registration; absent on turn 1
}

export const ZERO32: Hex = `0x${"00".repeat(32)}`;

export const instanceIdOf = (inscriptionId: string): Hex => sha256(stringToHex(inscriptionId));

export const btcNetworkOf = (caip2: string, signetChallenge?: string): Hex =>
  sha256(stringToHex(signetChallenge ? `${caip2}|${signetChallenge.toLowerCase()}` : caip2));

export const chainRefOf = (chainId: bigint, l2Genesis: Hex): Hex =>
  digest(["bytes32", "uint256", "bytes32"], [tag("BINST/chain/v1"), chainId, l2Genesis]);

export const stepsHashOf = (steps: readonly StepDef[]): Hex =>
  sha256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        {
          type: "tuple[]",
          components: [
            { name: "name", type: "string" },
            { name: "actionType", type: "string" },
            { name: "signer", type: "bytes32" },
          ],
        },
      ],
      [tag("BINST/steps/v1"), steps as StepDef[]],
    ),
  );

export const startHeadOf = (instanceId: Hex, stepsHash: Hex): Hex =>
  digest(["bytes32", "bytes32", "bytes32"], [tag("BINST/start/v1"), instanceId, stepsHash]);

export const stepIdOf = (instanceId: Hex, index: bigint): Hex =>
  digest(["bytes32", "bytes32", "uint64"], [tag("BINST/step-id/v1"), instanceId, index]);

export const registrationDigest = (r: Registration): Hex =>
  digest(
    ["bytes32", "bytes32", "uint64", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "uint64", "uint64", "bytes32", "bytes32"],
    [tag("BINST/registration/v1"), r.instanceId, r.turn, r.chainRef, r.btcNetwork, r.contractId, r.codeHash, r.stepsHash, r.fromStep, r.seq, r.head, r.prev],
  );

/** The head after a step result, as the contract computes it. */
export const headAfter = (
  head: Hex, stepId: Hex, status: number, dataHash: Hex, signer: Hex, value: bigint, chainRef: Hex, turn: bigint,
): Hex =>
  digest(
    ["bytes32", "bytes32", "bytes32", "uint8", "bytes32", "bytes32", "uint256", "bytes32", "uint64"],
    [tag("BINST/head/v1"), head, stepId, status, dataHash, signer, value, chainRef, turn],
  );

const hex32 = (name: string, s: string): Hex => {
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error(`${name}: expected 64 lowercase hex characters`);
  return `0x${s}`;
};

/** Turn an inscription body into the record the contract checks. */
export function fromBody(b: L2RegistrationBody): Registration {
  const evm = /^eip155:([1-9][0-9]*)$/.exec(b.chain);
  if (!evm) throw new Error(`Unsupported chain ${b.chain}: only eip155 chains have a contract today`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(b.contract)) throw new Error("contract: expected an EVM address");
  if ((b.turn === 1) !== (b.prev === undefined)) throw new Error("prev: required on every turn except the first");
  for (const k of ["turn", "from_step", "seq"] as const) {
    if (!Number.isSafeInteger(b[k]) || b[k] < 0) throw new Error(`${k}: expected a whole number`);
  }
  return {
    instanceId: instanceIdOf(b.instance),
    turn: BigInt(b.turn),
    chainRef: chainRefOf(BigInt(evm[1]), hex32("l2_genesis", b.l2_genesis)),
    btcNetwork: btcNetworkOf(b.bitcoin, b.signet_challenge),
    contractId: `0x${b.contract.slice(2).toLowerCase().padStart(64, "0")}`,
    codeHash: hex32("code_hash", b.code_hash),
    stepsHash: hex32("steps_hash", b.steps_hash),
    fromStep: BigInt(b.from_step),
    seq: BigInt(b.seq),
    head: hex32("head", b.head),
    prev: b.prev === undefined ? ZERO32 : hex32("prev", b.prev),
  };
}

/** Output script for the commitment: OP_RETURN, push 36, "BNS1", digest. */
export const commitmentScript = (registration: Hex): Uint8Array =>
  hexToBytes(`0x6a24424e5331${registration.slice(2)}`);

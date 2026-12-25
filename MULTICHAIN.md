# One instance on several L2s

Status: proposal, December 2026, not adopted. The 56 tests of this repository
pass in Hardhat 3, on simulated chains with stand-ins for the system contracts.
Not audited, not deployed, and not used by the web app.

It needs a `process_instance` inscription for each instance. The web app does not
create one today: an instance is identified by its contract.

A process instance can run some steps on Citrea and others on Rootstock (or any
EVM chain that can read Bitcoin). Each step runs once and in order. Bitcoin names
the chain that may write; no messaging service is needed.

## How it works

Deploy one `BINSTProcessV2` per chain, all for the same instance inscription.

1. **Register.** The holder spends the output that carries the instance
   inscription (the *seal*). The transaction returns the inscription at output 0, reveals an
   `l2_registration`, and carries its digest in an OP_RETURN.
2. **Follow.** Anyone calls `followSeal` with that transaction and a Bitcoin
   proof. The contract stops writing, whatever the transaction says.
3. **Activate.** Anyone calls `activate` with the record. It works only on the
   chain and contract that the record names.
4. **Run.** `executeStep` takes a BIP-340 signature by the key that the step
   names, or by the institution's admin key.
5. **Close.** Before a hand-over, the admin signs the final head and `closeTurn`
   stops this contract. Then go back to 1 for the next chain.

An output can be spent once, so Bitcoin can name only one chain per turn.
Contracts that are not writing are mirrors: `syncHead` takes a head signed by
the admin key.

A copy can be added later. Give it the current seal, the number of turns so far
(`startTurn`) and the digest of the last registration (`startRegistration`), and
it does not need the older Bitcoin proofs.

## Rules for whoever signs

The contracts depend on these. Tools should enforce them.

1. **Close first, then wait.** Spend the seal only after the closing is final on
   the L2. On Citrea, that means proven on Bitcoin.
2. **One turn at a time.** After the seal is spent, never sign a step for an
   earlier turn. The old chain cannot see the spend until someone calls
   `followSeal`. If it also rolled back, a new signature could run a step twice.
   The test marked `KNOWN LIMIT` shows this.
3. **Call `followSeal` on every chain** as soon as the spend is confirmed.
4. **Check the new contract before naming it:** seal, turn, last registration,
   admin key, verifier, steps and code. The record pins the code, steps and
   address, but the starting seal and turn are storage and are not part of the
   code hash.
5. **Keep the inscription at output 0** each time the seal moves. A move without
   a registration stops every contract until the next registration.
6. **Sign one history.** The admin key can lie to a mirror. A mirror that was
   told something else refuses the next hand-over.

## If something goes wrong

| What happens | What to do |
|---|---|
| The active L2 rolls back | Replay the same signed steps. They rebuild the same head |
| It rolls back after a hand-over | Call `followSeal` there. It stops |
| The active L2 stops for good | Register a new turn from the last final head |
| A mirror is ahead of that head | It refuses to go back. Deploy a new copy and register that one |
| Rootstock was not told within 4,320 Bitcoin blocks (about 30 days) | Its bridge no longer proves the transaction. Deploy a new copy that starts at the current seal |

## Choices made here

- **New contract, old one untouched.** `BINSTProcess` and its factory still work
  as before, so the current app is not affected.
- **A rejection stays open.** It is recorded and changes the head, and the step
  can be tried again with a new signature. That is close to today's behaviour.
- **Payments.** Only a completed `payment` step can carry coins, and the signer
  signs the exact amount. Zero is allowed, for payments made over Lightning or
  Cashu. `withdraw` needs the admin's signature.
- **Evidence.** The contract stores its SHA-256 and puts the text in the event.

## What to sign

`executeDigest`, `closeDigest`, `syncDigest` and `withdrawDigest` return the 32
bytes to sign with BIP-340. The contract also needs `ry`, the even y coordinate
of R, which anyone can compute from the signature. `scripts/lib/multichain.ts`
builds the registration digest. Its format is in BINST-protocol,
`schema/README.md`.

`btcNetwork` is `sha256` of the CAIP-2 name as text, such as
`bip122:000000000019d6689c085ae165831e93`. For a signet, add `|` and the
challenge in hex.

## Open before any testnet use

- **A complete run on a live network.** `followSeal` and the Rootstock verifier
  have run on Rootstock testnet in read-only calls, see below. Deployment by
  transaction, `activate`, `executeStep`, `closeTurn` and `syncHead` have run in
  the tests only. `scripts/run-rootstock-testnet.ts` does all of it except
  `syncHead` on Rootstock testnet. It has not been run there.
- **Citrea proof layout.** Taken from its documentation, not from a live call.
- **Wallet support.** The admin and step keys must sign a plain 32-byte digest
  with BIP-340. No wallet was tested.
- **Key changes.** The admin key is fixed per copy. A new key means new copies.
- **Building the Bitcoin transaction.** The testnet run builds one that carries the
  digest and spends a plain output. No tool yet moves an instance inscription and
  reveals the `l2_registration` with it.
- **An independent review.**

## Checked on live networks

| Date | Network | Result |
|---|---|---|
| 23 December 2026 | Rootstock testnet (31), which follows Bitcoin testnet3 | The bridge was at the same block as a public explorer (5,418,500). It takes hashes in display order, with the path as used here: a real transaction returned 14 confirmations, reversed hashes returned -1, a false transaction returned -5 |
| 24 December 2026 | Rootstock testnet (31) | `scripts/check-rootstock-bridge.mjs`, 7 of 7 checks. In one read-only call, `BINSTProcessV2` followed a real testnet3 transaction (block 5,418,594), refused it a second time, and refused it when it did not spend the seal. The verifier refused it while it had too few confirmations |

A hand-over between Citrea and Rootstock cannot be tested on public testnets yet.
Citrea testnet follows Bitcoin testnet4, and Rootstock testnet follows testnet3.
Rootstock Testnet2 (chain 34) follows testnet4 and is not open to the public.

## One full run on Rootstock testnet

```bash
npx hardhat run scripts/run-rootstock-testnet.ts
```

It deploys the verifier and one instance, registers it on Bitcoin testnet3, runs
four signed steps (one with a payment of 1,000 wei), withdraws the payment and
closes the turn: ten transactions on Rootstock and one on Bitcoin. Between them it
checks that the contract refuses a step before the registration, a changed record,
a wrong signer, a repeated step, a withdrawal to another address and a step after
the close. Those checks are read-only calls.

- It works only on Rootstock testnet (31) and Bitcoin testnet3.
- It asks before each transaction. Anything but `yes` stops it.
- It needs about 0.0004 tRBTC and one testnet3 output of 5,000 satoshis or more.
  Testnet4 uses the same addresses, and its coins do not work here.
- It makes throwaway keys in `.rootstock-testnet-run/`, which git ignores. If it
  stops, the same command goes on. Each transaction is saved before it is sent.
- It waits for 10 Bitcoin confirmations on Rootstock's bridge.

A plain output plays the seal, because the contract checks the output and not the
inscription. The run does not test an inscription.

## Gas, measured in the tests

The live check of 24 December used 2,897,000 gas to create a copy with one step and
78,000 for `followSeal`, at 13 confirmations.

| Call | Gas |
|---|---|
| Deploy one copy (4 steps) | 3,470,000 |
| `followSeal` | 74,000 to 173,000, plus the real cost of the system contract. On Rootstock that is 27,000, plus 315 per block of depth and 144 per level of the proof: about 60,000 at 100 blocks and 1,390,000 at 4,320 |
| `activate` | 50,000 |
| `executeStep` | 66,000 to 128,000 |
| `closeTurn` | 45,000 |
| `syncHead` | 68,000 |

## Files

| Path | What it is |
|---|---|
| `contracts/multichain/BINSTProcessV2.sol` | The instance contract |
| `contracts/multichain/BINSTProcessV2Factory.sol` | Deploys copies from a wallet |
| `contracts/multichain/BitcoinVerifiers.sol` | Bitcoin proofs on Citrea and Rootstock |
| `contracts/multichain/BitcoinTx.sol` | Reads a raw Bitcoin transaction |
| `contracts/multichain/Bip340.sol` | Schnorr signature check |
| `contracts/multichain/mocks/` | Test stand-ins for the two system contracts |
| `contracts/multichain/mocks/LiveProbe.sol` | Runs the contracts inside one read-only call |
| `scripts/check-rootstock-bridge.mjs` | Read-only check on the live Rootstock testnet |
| `scripts/run-rootstock-testnet.ts` | One full run on Rootstock testnet |
| `scripts/lib/rootstock-run.ts`, `bitcoin-testnet.ts`, `test-signer.ts` | Its parts, for test networks only |
| `scripts/lib/multichain.ts` | Digests and the OP_RETURN script |
| `test/BINSTProcessV2.ts` | Tests on two simulated chains |
| `test/LiveProbe.ts` | Tests of the live check |
| `test/RootstockRun.ts` | The testnet run on a simulated chain, with a stop at every save |

# BINST Pilot

Smart contracts and scripts of the BINST pilot. BINST records institutions and process definitions as Ordinals inscriptions on Bitcoin, and the execution of processes in contracts on an L2, currently the Citrea testnet. The [book](https://bitcoin-institutions.github.io/binst-pilot-docs/) describes the protocol, its assumptions and its limitations.

**Pilot software for test networks. Not audited. The contracts have no access control and must not hold value.**

## Contracts

### Current (`contracts/process/`)

| Contract | Purpose |
|---|---|
| `BINSTProcessFactory` | `createInstance(templateInscriptionId, stepNames, stepActionTypes)` creates an instance and indexes it by creator and by inscription ID |
| `BINSTProcess` | One instance: the inscription ID it cites, a copy of the steps, and a record for each step executed |

`BINSTProcessFactory` is deployed on Citrea testnet (chain 5115) at `0x6a1d2adbac8682773ed6700d2118c709c8ce5000`. Institutions and definitions have no contract. They exist on Bitcoin only.

### Known limitations

| Limitation | Consequence |
|---|---|
| `executeStep` and `executeStepWithPayment` accept calls from any address | Anyone can advance or complete any instance |
| `createInstance` accepts any inscription ID with any steps | An instance may misrepresent the definition it cites. Compare its steps with the inscription |
| `executeStepWithPayment` has no corresponding withdrawal | cBTC sent with a step is locked permanently |
| The same function checks neither the step's type nor the amount | A payment can be recorded for any step |
| A `Rejected` step can be executed again | The later record replaces the earlier one in storage. The events retain both |
| The fields for migration and the event `ProcessMigrated` are never used | An instance cannot be moved to another network |
| `getAllInstances` is unbounded | It may become too large to call |

The contracts are not upgradeable. A correction requires a new factory.

### Proposed, not adopted (`contracts/multichain/`)

`BINSTProcessV2` allows one instance to run on several L2s, one at a time. Bitcoin names the network that may write, and each step requires a signature. The contract also has a signed withdrawal. It is separate from the current contracts, has been tested on simulated networks only, and is not deployed. See [MULTICHAIN.md](MULTICHAIN.md).

### Superseded (`contracts/`)

`BINSTDeployer`, `Institution`, `ProcessTemplate` and `ProcessInstance` represented the whole hierarchy on the L2. They remain deployed on Citrea testnet and are kept for their tests, for `binst scan --discover` and for the example in [DA-PROOF.md](DA-PROOF.md).

## Scripts

| Script | Purpose | Contracts |
|---|---|---|
| `deploy-factory-citrea.ts` | Deploys the factory on Citrea testnet. Stops on any other chain | Current |
| `deploy-process-factory.ts` | Deploys the factory and a sample instance on a local node | Current |
| `bitcoin-awareness.ts` | Reads Citrea's Bitcoin light client and the stages of L2 blocks | None |
| `finality-monitor.ts` | Waits until an L2 block is committed or proven | None |
| `check-rootstock-bridge.mjs` | Runs the proposed contracts against the live Bitcoin bridge of Rootstock testnet, in read-only calls | Proposed |
| `run-rootstock-testnet.ts` | Deploys and runs one instance on Rootstock testnet. Asks before each transaction. Stops on any other chain | Proposed |
| `inscribe-binst.ts` | Prints `ord` commands that create inscriptions on testnet4 | None |
| `demo-flow.ts`, `test-protocol.ts`, `deploy-local.ts` | Demonstrations | Superseded |
| `taproot-vault.ts`, `psbt-transfer.ts` | Spending policy built by hand | Replaced by `binst-decoder::vault` in BINST-protocol |

## Use

```bash
npm install
npx hardhat compile
npx hardhat test          # 56 tests: 10 current contracts, 14 superseded, 32 proposed

npx hardhat run scripts/demo-flow.ts          # local; superseded contracts
npx tsx scripts/bitcoin-awareness.ts
WATCH_L2=<block> npx tsx scripts/finality-monitor.ts

cp .env.example .env      # a test key only; never commit this file
npx hardhat run scripts/deploy-factory-citrea.ts --network citreaTestnet
```

The contracts are compiled with Solidity 0.8.24 for the target `shanghai`. Citrea executes the rules of Ethereum's Prague upgrade with [documented differences](https://github.com/chainwayxyz/citrea/blob/nightly/docs/eth-mainnet-evm-differences.md) (23 December 2026), so the target is conservative.

## Stages of an L2 transaction

| Stage | Meaning | Query |
|---|---|---|
| Soft confirmation | Included by the sequencer | Transaction receipt |
| Committed | Covered by a commitment confirmed on Bitcoin | `citrea_getLastCommittedL2Height` |
| Proven | Covered by a batch proof that Citrea's full nodes accept | `citrea_getLastProvenL2Height` |

Bitcoin stores Citrea's proofs and does not verify them. Test networks permit mock proofs. See [L2 Data on Bitcoin](https://bitcoin-institutions.github.io/binst-pilot-docs/bitcoin/batch-proofs.html).

## Documents

| Document | Contents | State |
|---|---|---|
| [MULTICHAIN.md](MULTICHAIN.md) | One instance on several L2s: operation, signing rules, open points | Proposal, December 2026 |
| [DA-PROOF.md](DA-PROOF.md) | Worked example: locating the commitment to an instance on Bitcoin | Dated record, March 2026 |
| [MINISCRIPT.md](MINISCRIPT.md), [miniscript_revamp.md](miniscript_revamp.md) | Design of a spending policy | Historical. The policy is not in use |
| [plan.md](plan.md) | Plan of the first pilot | Historical |
| [`taproot-reader/`](taproot-reader/MOVED.md) | Former location of the Rust crates | Moved to [BINST-protocol](https://github.com/Bitcoin-Institutions/BINST-protocol) |

## Related repositories

[BINST](https://github.com/Bitcoin-Institutions/BINST) (overview), [BINST-protocol](https://github.com/Bitcoin-Institutions/BINST-protocol) (schema and tools), [binst-next](https://github.com/Bitcoin-Institutions/binst-next) (web application), [binst-pilot-docs](https://github.com/Bitcoin-Institutions/binst-pilot-docs) (book).

## Licence

MIT. See [LICENSE](LICENSE).

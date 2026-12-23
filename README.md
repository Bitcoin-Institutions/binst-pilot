# BINST Pilot — Bitcoin-Sovereign Institutional Processes

Proof-of-concept: institutional processes (KYC, compliance, approvals) where
**the Bitcoin key is the root of authority**. Identity lives on Bitcoin via
Ordinals inscriptions. Membership lives on Bitcoin via Runes. Complex logic
executes on an L2 (currently Citrea) as a **delegate** of the key holder —
portable to any future L2.

```
Bitcoin L1 (ROOT OF AUTHORITY)
├── Ordinals    → entities EXIST here  (inscriptions = identity)
├── Runes       → membership IS here   (tokens = roles)
└── ZK proofs   → computation PROVEN   (L2 batch proofs)

L2 — currently Citrea (PROCESSING DELEGATE)
└── Solidity    → complex logic executes on behalf of BTC key holder
```

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│               BITCOIN (L1) — ROOT OF AUTHORITY               │
│                                                             │
│  ┌───────────────────────┐    ┌──────────────────────────┐  │
│  │  ORDINAL INSCRIPTIONS  │    │        RUNES             │  │
│  │  metaprotocol: "binst" │    │  ACME•MEMBER (fungible)  │  │
│  │                        │    │                          │  │
│  │  Institution           │    │  Hold ≥1 = member        │  │
│  │   └─ ProcessTemplate   │    │  Visible in any Rune     │  │
│  │       └─ Instance      │    │  wallet or indexer       │  │
│  │           └─ StepEvent │    │                          │  │
│  │                        │    │                          │  │
│  │  UTXO owner = admin    │    │                          │  │
│  │  ★ AUTHORITATIVE ★    │    │                          │  │
│  └───────────────────────┘    └──────────────────────────┘  │
│                                                             │
│  Taproot vault: NUMS key path (unspendable) + script guard  │
│  Admin: CSV-delayed spend │ Committee: 2-of-3 immediate     │
└──────────────────────────┬──────────────────────────────────┘
                           │ ZK batch proofs
                           ▼
┌─────────────────────────────────────────────────────────────┐
│           L2 PROCESSING DELEGATE (currently Citrea)          │
│                                                             │
│  BINSTProcessFactory → BINSTProcess (one per instance)      │
│                                                             │
│  Contract is BOUND TO inscription ID.                       │
│  User can redeploy to any L2 — identity stays on Bitcoin.   │
│                                                             │
│  Cross-chain (planned): LayerZero V2 mirrors to other L2s.  │
│  Execution state verified trustlessly via Bitcoin DA proofs. │
└─────────────────────────────────────────────────────────────┘
```

### Authority model

The Bitcoin private key controls everything:

| Layer | What it controls | Can the user switch it? |
|-------|-----------------|------------------------|
| **Inscription UTXO** | Identity, metadata, provenance | No — this IS the identity |
| **Rune distribution** | Membership tokens | No — lives on Bitcoin L1 |
| **L2 contract** | Processing logic (workflows, payments) | **Yes** — redeploy to any L2 |
| **Mirror contracts** | Read-only identity/membership on other L2s | **Yes** — add/remove mirrors |

Losing the L2 is graceful (redeploy elsewhere). Losing the Bitcoin key is
catastrophic (committee multi-sig recovery required).

---

## Contracts (Solidity 0.8.24, Shanghai EVM)

### Current: "Thin L2, Fat L1" (`contracts/process/`)

| Contract | Description |
|----------|-------------|
| `BINSTProcessFactory` | Thin factory: `createInstance(templateInscriptionId, stepNames, stepActionTypes)` deploys a `BINSTProcess` and emits `InstanceCreated`. Indexes instances by user and by template inscription ID (convenience, not authoritative) |
| `BINSTProcess` | Self-contained process instance: stores the L1 `templateInscriptionId`, a copy of the step definitions, and per-step execution state |

`BINSTProcessFactory` is deployed on Citrea Testnet (chain 5115) at
`0x6a1d2adbac8682773ed6700d2118c709c8ce5000`. Institutions and process templates
live on Bitcoin L1 as inscriptions; only execution state lives on the L2.

#### Pilot limitations (not production-ready)

These contracts are a testnet pilot and have not been audited. Known gaps:

- **No access control on execution.** `executeStep` and `executeStepWithPayment`
  can be called by any address, for any instance. No Bitcoin key authorizes steps yet.
- **Payments are locked.** `executeStepWithPayment` accepts cBTC, but there is no
  withdrawal function, and it does not check that the current step's `actionType`
  is `payment`.
- **Templates are not validated.** `createInstance` accepts any
  `templateInscriptionId` with any step list. Compare an instance's steps against
  the L1 inscription body before trusting it; `getTemplateInstances` can contain
  instances that do not match their template.
- **Rejection does not stop a process.** A `Rejected` step can be executed again.
- **Migration is not implemented.** The LayerZero migration fields and the
  `ProcessMigrated` event are declared but never set or emitted.
- `getAllInstances` is unbounded.

Fixing the first two requires a redeploy of the factory.

### Proposed: one instance on several L2s (`contracts/multichain/`)

`BINSTProcessV2` closes the first two gaps above and lets one instance move
between L2s, with Bitcoin naming the chain that may write. It is a separate
contract, tested on simulated chains only and not deployed. See
[`MULTICHAIN.md`](./MULTICHAIN.md).

### Legacy (`contracts/`)

| Contract | Description |
|----------|-------------|
| `BINSTDeployer` | Factory/registry — creates institutions and deploys process templates |
| `Institution` | Institution entity — members, admin, Bitcoin identity (`inscriptionId`, `runeId`) |
| `ProcessTemplate` | Immutable workflow blueprint with named steps |
| `ProcessInstance` | Running execution with step-by-step state tracking |

The legacy set mirrors the L1 hierarchy on the L2. It is deployed and verified on
Citrea Testnet and kept for its tests and for `binst scan --discover`.

---

## Rust protocol crates (moved to `BINST-protocol`)

The Rust workspace that used to live in `taproot-reader/` is now
[`BINST-protocol`](https://github.com/Bitcoin-Institutions/BINST-protocol):

| Crate | Description |
|-------|-------------|
| `citrea-decoder` | Parses Citrea DA inscriptions (sequencer commitments, batch proofs) from raw tapscript witness |
| `binst-decoder` | Maps L2 storage slot diffs → BINST entities. Includes human-readable value decoding and **miniscript vault module** (BIP 379 policy → Taproot descriptor, WASM-exportable) |
| `binst-inscription` | Parses Ordinals envelopes for `binst` metaprotocol inscriptions; typed entity bodies |
| `binst-evm` | ABI encoding, JSON-RPC client and finality tiers for the BINST contracts |
| `binst-btc` | Native commit/reveal PSBT pipeline and mempool.space client |
| `cli` (`binst`) | Sovereign toolkit: `finality`, `instance`, `vault`, `factory`, `scan`. `binst scan` replaces `citrea-scanner` and supports `--discover` |

### Bitcoin identity (`BitcoinIdentity` struct)

Every entity carries a `BitcoinIdentity` where the Bitcoin pubkey is the root:

```rust
pub struct BitcoinIdentity {
    pub bitcoin_pubkey: [u8; 32],         // ROOT — controls inscription UTXO
    pub inscription_id: Option<String>,   // permanent identity on Bitcoin
    pub membership_rune_id: Option<String>, // membership token
    pub evm_address: Option<[u8; 20]>,    // current L2 delegate (can change)
    pub derivation_hint: Option<String>,
}
```

### JSON schema

The `binst` metaprotocol uses a [JSON Schema](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/schema/binst-metaprotocol.json)
defining four entity types: `institution`, `process_template`, `process_instance`, `step_execution`.
See [schema/README.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/schema/README.md) for examples.

---

## Scripts

| Script | Description |
|--------|-------------|
| `inscribe-binst.ts` | Generate `ord` commands to inscribe BINST entities on Bitcoin testnet4 |
| `taproot-vault.ts` | ~~Build Taproot leaf scripts~~ **Deprecated** — replaced by `binst-decoder::vault` (Rust miniscript). Kept as reference |
| `psbt-transfer.ts` | ~~PSBT assembly for vault transfers~~ **Deprecated** — replaced by wallet-native descriptor signing |
| `demo-flow.ts` | End-to-end demo: deploy institution → create process → execute steps |
| `bitcoin-awareness.ts` | Read Bitcoin Light Client, query finality RPCs |
| `finality-monitor.ts` | Poll Citrea RPCs until a watched L2 block is committed / ZK-proven |
| `test-protocol.ts` | Protocol test against live Citrea testnet |
| `deploy-factory-citrea.ts` | Deploy `BINSTProcessFactory` to Citrea Testnet (aborts unless chain 5115) |
| `deploy-process-factory.ts` | Deploy `BINSTProcessFactory` + a sample instance to a local Hardhat node (chain 31337) |
| `deploy-local.ts` | Deploy the legacy `BINSTDeployer` + a sample template to a local Hardhat node (chain 31337) |

### Wallet Compatibility

The miniscript vault descriptor (`tr(NUMS, {…})`) is directly importable into:

- **[Sparrow Wallet](https://sparrowwallet.com/)** — File → New Wallet → descriptor import
- **[Liana](https://wizardsardine.com/liana/)** — built on miniscript, native descriptor support
- **[Nunchuk](https://nunchuk.io/)** — collaborative multisig with descriptor import

See [`MINISCRIPT.md`](./MINISCRIPT.md) for the full architecture.

---

## Quick Start

```bash
# Install
npm install

# Compile Solidity (Shanghai EVM)
npx hardhat compile

# Run tests (47 Solidity: 14 legacy + 10 BINSTProcess + 23 BINSTProcessV2)
npx hardhat test
# Rust crates: see BINST-protocol (`cargo test --workspace`)

# Run demo (local Hardhat)
npx hardhat run scripts/demo-flow.ts

# Deploy to Citrea Testnet
cp .env.example .env   # add CITREA_PRIVATE_KEY, BTC_RPC_PASS, etc.
npx hardhat run scripts/demo-flow.ts --network citreaTestnet

# Generate inscription command for testnet4
npx ts-node scripts/inscribe-binst.ts institution "Acme Financial" <admin_x_only_pubkey>

# Generate vault descriptor (Rust — replaces taproot-vault.ts), in BINST-protocol
cargo test -p binst-decoder vault

# Bitcoin awareness (reads Citrea Light Client, no deployment needed)
npx tsx scripts/bitcoin-awareness.ts

# Monitor finality for a specific L2 block
WATCH_L2=23972426 npx tsx scripts/finality-monitor.ts
```

---

## Citrea Testnet Config

| Setting | Value |
|---------|-------|
| RPC | `https://rpc.testnet.citrea.xyz` |
| Chain ID | `5115` |
| EVM | Shanghai (no Cancun) |
| Currency | cBTC |
| Faucet | Citrea Discord `#faucet` |
| Explorer | [`explorer.testnet.citrea.xyz`](https://explorer.testnet.citrea.xyz) |

---

## Bitcoin Anchoring

BINST relies on Citrea's rollup infrastructure to anchor all L2 activity to Bitcoin:

1. Every BINST transaction lives in a Citrea L2 block
2. The sequencer inscribes **Sequencer Commitments** (Merkle roots) on Bitcoin — pins ordering
3. The batch prover inscribes **ZK proofs** (Groth16 via RISC Zero) on Bitcoin with state diffs — proves correctness
4. Anyone with a Bitcoin node can **reconstruct the entire L2 state** including all BINST data

| Finality level | What happens | How to verify |
|----------------|-------------|---------------|
| **Soft Confirmation** | Sequencer signs the L2 block | Transaction receipt |
| **Committed** | Sequencer commitment inscribed on Bitcoin | `citrea_getLastCommittedL2Height` |
| **ZK-Proven** | ZK batch proof inscribed on Bitcoin | `citrea_getLastProvenL2Height` |

The [`BINST-protocol`](https://github.com/Bitcoin-Institutions/BINST-protocol) crates can decode these inscriptions directly
from a Bitcoin full node — see [DECODING.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/DECODING.md).

### Citrea RPC mode (no Bitcoin node required)

`binst scan` (the `binst` CLI in BINST-protocol, formerly `citrea-scanner`) can also
query batch proofs directly from a Citrea full node, without needing a local Bitcoin Core:

```bash
# Scan a BTC block via Citrea RPC with auto-discovery of BINST contracts
binst scan \
  --citrea-rpc https://rpc.testnet.citrea.xyz \
  --discover \
  --deployer 0xd0abca83bd52949fcf741d6da0289c5ec7235aaf \
  --block 127848

# Manual addresses (skip discovery)
binst scan \
  --citrea-rpc https://rpc.testnet.citrea.xyz \
  --deployer 0x... --template 0x... --instance 0x... \
  --block 127848
```

The `--discover` flag queries the deployer contract on-chain to crawl the full
registry: `deployer → institutions → templates → instances`.

### Human-readable value decoding

State diff values are automatically decoded from raw hex to human-readable form:

```
ProcessTemplate.name = "KYC Verification"
ProcessInstance.creator = 0x8cf6fe5cd0905b6bfb81643b0dcda64af32fd762
ProcessInstance.stepStates[0] = Completed by 0x8cf6fe5cd0905b6bfb81643b0dcda64af32fd762
ProcessInstance.currentStepIndex = 4
ProcessInstance.completed = true
BINSTDeployer.institutions[0] = 0x3a6a07c5d2c420331f68dd407aafff92f3275a86
```

| Solidity type | Decoded form |
|---|---|
| `address` | `0x8cf6fe5c…d762` |
| `uint256` | `4`, `1774750572` |
| `bool` | `true` / `false` |
| `string` (short ≤31 bytes) | `"KYC Verification"` |
| `string` (long) | `<string, 62 bytes>` |
| `StepState` (packed struct) | `Completed by 0x8cf6…d762` |
| `bytes32` | `0x…` hex |

**Key discovery:** Citrea / Sovereign SDK stores EVM storage values in
little-endian word order — the entire 32-byte slot is byte-reversed compared
to standard Solidity ABI encoding. The decoder pads to 32 bytes and reverses
before interpreting.

---

## Documentation

| Document | Description |
|----------|-------------|
| [BITCOIN-IDENTITY.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/BITCOIN-IDENTITY.md) | Full architecture: authority model, Taproot vault, lock/unlock flows, L2 portability |
| [conceptual.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/conceptual.md) | Non-technical overview of the three-layer architecture |
| [DECODING.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/DECODING.md) | Technical reference for Citrea DA transaction decoding |
| [schema/README.md](https://github.com/Bitcoin-Institutions/BINST-protocol/blob/main/schema/README.md) | BINST metaprotocol JSON schema and examples |
| [MINISCRIPT.md](./MINISCRIPT.md) | Miniscript vault architecture |
| [DA-PROOF.md](./DA-PROOF.md) | Citrea DA proof walkthrough |

The canonical copies of the first four live in BINST-protocol. The copies in
`taproot-reader/` are historical and are not kept up to date.

---

## Tech Stack

- **Hardhat 3** with Viem (not ethers)
- **Solidity 0.8.24** targeting Shanghai EVM
- **Rust** — protocol crates in [BINST-protocol](https://github.com/Bitcoin-Institutions/BINST-protocol) (6 crates)
- **TypeScript** (ESM)
- **Citrea Testnet** (chain 5115, Bitcoin Testnet4 DA layer)
- **Bitcoin Core** testnet4 for full-node verification (optional — Citrea RPC mode available)

## Part of BINST

This pilot is part of [Bitcoin Institutions (BINST)](https://github.com/Bitcoin-Institutions/BINST) —
a protocol for creating transparent, Bitcoin-sovereign institutions where
the user's Bitcoin key controls everything and L2 smart contracts are
portable processing delegates.
